import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import {
  ImapFlow,
  type FetchMessageObject,
  type ImapFlowOptions,
  type ListResponse,
  type MessageEnvelopeObject,
  type MessageStructureObject,
  type SearchObject,
} from 'imapflow';
import nodemailer, { type Transporter } from 'nodemailer';
import PostalMime, { type Address as PostalAddress } from 'postal-mime';
import {
  EmailError,
  isEmailError,
  findByFolderName,
  FolderDeleteRefusedError,
  folderHasMessages,
  folderHasSubfolders,
  FolderNameError,
  folderAlreadyThere,
  FolderMoveRefusedError,
  folderMovedIntoItself,
  movedFolderTakesRole,
  FolderNotFoundError,
  FolderRenameRefusedError,
  folderNameTaken,
  renamedFolderName,
  systemFolderNotMovable,
  systemFolderNotRenamable,
  folderPathLevels,
  isFolderRoleName,
  newFolderName,
  systemFolderNotDeletable,
  normalizeEmailQuery,
  replySubject,
  bufferStream,
  limitAttachmentStream,
  messageWithAttachment,
  readAttachmentStream,
  statedLengthStream,
  type AttachmentMeta,
  type AttachmentStream,
  type DraftAttachmentUpload,
  type GetAttachmentStreamOpts,
  type Capabilities,
  type DraftInput,
  type EmailAddress,
  type EmailProvider,
  type EmailQuery,
  type FailurePhase,
  type Folder,
  type FolderRole,
  type GetAttachmentOpts,
  type GetMessageOpts,
  type Label,
  type RenamedFolder,
  type Message,
  type ModifyAction,
  type MessageSearchPage,
  type PageOpts,
  type SearchDiagnostic,
  type SendResult,
  type Thread,
  type ThreadOpts,
  withoutTrailingLineBreaks,
} from '@fluxmail/core';
import {
  changedMidReadError,
  decodePartTransfer,
  downloadBody,
  downloadListBody,
  downloadPart,
  downloadSnippets,
  encodedLimit,
  inspectStructure,
  isChangedMidRead,
  isGone,
  misreportedPartHeader,
} from './body.js';
import { isDroppedConnection, mapImapError, watchConnectionErrors } from './errors.js';
import { findMailboxPath, newFolderRoleConflict, resolveFolders, samePath, type ResolvedFolders } from './folders.js';
import { composeMessage, deliveryStream, type ThreadingHeaders } from './mime.js';
import { toImapSearches } from './query.js';
import type { FolderWarning, ImapCredentials, ImapMessageLocation, ImapStateStore } from './types.js';

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
export const POSTAL_OPTIONS = { maxNestingDepth: 100, maxHeadersSize: 2 * 1024 * 1024 } as const;

const IMAP_LITERAL_BYTES = 256 * 1024 * 1024;
const IMAP_LINE_BYTES = 64 * 1024 * 1024;
/**
 * Size limits for each IMAP connection. imapflow buffers a whole literal, line or response before
 * the provider sees it, and defaults to 1 GiB per literal and 2 GiB per response, so a broken or
 * hostile server could make the process hold gigabytes. A literal fits a whole message well above
 * what mail servers accept, because sending a draft and reading a message without a body
 * structure fetch the full source. A line fits an unranged SEARCH reply for millions of messages.
 * imapflow counts line bytes toward the response, so the response limit exceeds both.
 */
export const IMAP_PARSER_LIMITS = {
  maxLiteralSize: IMAP_LITERAL_BYTES,
  maxLineLength: IMAP_LINE_BYTES,
  maxResponseSize: Math.max(IMAP_LITERAL_BYTES, IMAP_LINE_BYTES) + 1024 * 1024,
} as const;
const HEADER_NAMES = ['Message-ID', 'References', 'In-Reply-To'];
/** Reads of a message that changes mid-read, such as a draft another mail app keeps saving. */
const CHANGED_MID_READ_ATTEMPTS = 3;
const LIST_FETCH = { envelope: true, flags: true, internalDate: true, bodyStructure: true, headers: HEADER_NAMES };
// Date and attachment filters are applied after the fetch, so a page may need
// many candidates. Fetch them in batches this size.
const FILTERED_FETCH_BATCH = 50;
const MAX_FOLDERS_WITHOUT_DEADLINE = 10;
// With a soft deadline, a page's first fetch takes at most this many candidates.
// The deadline is checked only between fetches, so later fetches are sized to
// finish by it at the pace of the ones before.
const DEADLINE_FIRST_FETCH_BATCH = 20;
// Thread expansion searches each folder for this many message IDs at once. Each
// ID adds three header criteria, which keeps the command under common IMAP line
// limits.
const THREAD_SEARCH_BATCH = 10;

function findStructurePart(
  structure: MessageStructureObject | undefined,
  partId: string,
): MessageStructureObject | undefined {
  if (!structure) return undefined;
  const visit = (node: MessageStructureObject): MessageStructureObject | undefined => {
    const part = node.part ?? (node === structure && !node.childNodes?.length ? '1' : undefined);
    if (part === partId) return node;
    for (const child of node.childNodes ?? []) {
      const found = visit(child);
      if (found) return found;
    }
    return undefined;
  };
  return visit(structure);
}

function isDecodedBodyStructureSize(node: MessageStructureObject | undefined): boolean {
  const encoding = node?.encoding?.toLowerCase();
  return encoding === '7bit' || encoding === '8bit' || encoding === 'binary';
}

// postal-mime returns the Content-Disposition token as written. Like a part read from the body
// structure, anything other than inline counts as an attachment.
function attachmentDisposition(disposition: string | null | undefined): Pick<AttachmentMeta, 'disposition'> {
  if (!disposition) return {};
  return { disposition: disposition.toLowerCase() === 'inline' ? 'inline' : 'attachment' };
}

function assertAttachmentSize(sizeBytes: number, maxBytes: number | undefined): void {
  if (maxBytes !== undefined && sizeBytes > maxBytes) {
    throw new EmailError('invalid_request', 'Attachment is too large to return through MCP.', {
      sizeBytes,
      maxBytes,
    });
  }
}

export const IMAP_CAPABILITIES: Capabilities = {
  labels: false,
  serverThreads: false,
  serverSearch: 'basic',
  search: {
    filters: ['folder', 'text', 'from', 'to', 'subject', 'read', 'starred', 'hasAttachment', 'after', 'before'],
    folderRoles: {
      inbox: 'unknown',
      sent: 'unknown',
      drafts: 'unknown',
      archive: 'unknown',
      spam: 'unknown',
      trash: 'unknown',
      all: 'unknown',
    },
    nativeQuery: { syntax: 'gmail', availability: 'unknown' },
  },
  snippets: false,
  searchContext: true,
};

export interface ImapProviderOptions {
  accountId: string;
  email: string;
  displayName?: string;
  credentials: ImapCredentials;
  store: ImapStateStore;
  imapFactory?: (options: ImapFlowOptions) => ImapFlow;
  /**
   * How long the connection of a finished list or search stays signed in for the next one, which then skips
   * connecting, signing in and listing the folders. Unset, each list or search with a signal opens its own
   * connection and closes it. Leave it unset when imapFactory lends connections that it reuses itself.
   */
  searchConnectionIdleMs?: number;
  smtpFactory?: (credentials: ImapCredentials['smtp']) => Transporter;
  resolveSender?: (email: string) => EmailAddress | undefined;
}

interface ParsedHeaders {
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  selected?: Record<string, string>;
}

interface Cursor {
  v: 2 | 3;
  hash: string;
  folder: number;
  upperUid?: number;
  mailbox?: string;
  uidValidity?: string;
  /** How many UIDs the folder's next search range covers, from the pace of the page before. */
  span?: number;
  /**
   * Set by older versions when a page stopped at a search the server hadn't answered, before it could fetch the
   * matches of the ranges before. Pages now read each range's matches before searching the next, so a page with
   * this token searches as any other.
   */
  retry?: true;
  /**
   * An earlier page left out a folder it couldn't open or a message it couldn't read, so the search can't be
   * exhausted.
   */
  skipped?: true;
  /** No folder opened on the pages before, so a search that opens none of the rest fails. */
  noneOpened?: true;
}

function parseHeaders(raw: Buffer | undefined, includeSelected = false): ParsedHeaders {
  const unfolded = (raw?.toString('utf8') ?? '').replace(/\r?\n[ \t]+/g, ' ');
  const selected: Record<string, string> = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const separator = line.indexOf(':');
    if (separator < 1) continue;
    const name = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (includeSelected) selected[name] = value;
  }
  const get = (name: string) => {
    const match = Object.entries(selected).find(([key]) => key.toLowerCase() === name.toLowerCase());
    if (match) return match[1];
    const regex = new RegExp(`^${name}:\\s*(.*)$`, 'im');
    return unfolded.match(regex)?.[1]?.trim();
  };
  return {
    ...(get('Message-ID') ? { messageId: get('Message-ID') } : {}),
    ...(get('In-Reply-To') ? { inReplyTo: get('In-Reply-To') } : {}),
    references: get('References')?.match(/<[^>]+>/g) ?? [],
    ...(includeSelected ? { selected } : {}),
  };
}

function threadId(headers: ParsedHeaders, fallback: string): string {
  const root = headers.references[0] ?? headers.inReplyTo ?? headers.messageId ?? fallback;
  return `ith_${createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 24)}`;
}

function locationId(prefix: 'im' | 'draft', accountId: string, path: string, uidValidity: string, uid: number): string {
  const value = `${accountId}\0${path}\0${uidValidity}\0${uid}`;
  return `${prefix}_${createHash('sha256').update(value).digest('base64url').slice(0, 18)}`;
}

function addresses(values: MessageEnvelopeObject['from']): EmailAddress[] {
  return (values ?? []).flatMap((value) =>
    value.address ? [{ ...(value.name ? { name: value.name } : {}), email: value.address }] : [],
  );
}

function postalAddresses(values: PostalAddress[] | PostalAddress | undefined): EmailAddress[] {
  return (Array.isArray(values) ? values : values ? [values] : []).flatMap((value) => {
    if ('group' in value && value.group) {
      return value.group.map((entry) => ({ ...(entry.name ? { name: entry.name } : {}), email: entry.address }));
    }
    return value.address ? [{ ...(value.name ? { name: value.name } : {}), email: value.address }] : [];
  });
}

function cursorHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

/** The page token doesn't fit the query or the folders it is used with. */

function decodeCursor(value: string | undefined, hash: string): Cursor {
  if (!value) return { v: 3, hash, folder: 0 };
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Cursor;
    if (
      (parsed.v !== 2 && parsed.v !== 3) ||
      parsed.hash !== hash ||
      !Number.isInteger(parsed.folder) ||
      parsed.folder < 0 ||
      (parsed.upperUid !== undefined && (!Number.isInteger(parsed.upperUid) || parsed.upperUid < 1)) ||
      (parsed.mailbox !== undefined && typeof parsed.mailbox !== 'string') ||
      (parsed.uidValidity !== undefined && typeof parsed.uidValidity !== 'string') ||
      (parsed.span !== undefined && (!Number.isInteger(parsed.span) || parsed.span < 1)) ||
      (parsed.retry !== undefined && parsed.retry !== true) ||
      (parsed.skipped !== undefined && parsed.skipped !== true) ||
      (parsed.noneOpened !== undefined && parsed.noneOpened !== true) ||
      (parsed.v === 3 && parsed.upperUid !== undefined && (!parsed.mailbox || !parsed.uidValidity))
    ) {
      throw new Error();
    }
    return parsed;
  } catch {
    throw new EmailError('invalid_request', 'Invalid or expired IMAP page token');
  }
}

function recipients(input: DraftInput): string[] {
  return [...(input.to ?? []), ...(input.cc ?? []), ...(input.bcc ?? [])].map((value) => value.email);
}

/** Response codes for a CREATE the server can't do right now, rather than one it won't do with this name. */
const TEMPORARY_CREATE_CODES = new Set([
  'LIMIT',
  'OVERQUOTA',
  'UNAVAILABLE',
  'SERVERBUG',
  'INUSE',
  'CONTACTADMIN',
  'THROTTLED',
]);

/**
 * The error for a server's NO or BAD reply to CREATE. The message leaves out the server's text, so it can reach
 * the caller; the RFC 5530 code, when there is one, is a fixed word. A reply without a code doesn't say whether
 * the name or a server limit is the reason, so the message names both.
 */
function createRefusal(error: unknown, path: string): EmailError {
  const mapped = mapImapError(error, 'folders');
  const code = (error as { serverResponseCode?: string }).serverResponseCode;
  if (code && TEMPORARY_CREATE_CODES.has(code)) return mapped;
  if (code === 'NOPERM') {
    return new EmailError(
      'permission_denied',
      `The mail server does not allow creating the folder "${path}".`,
      undefined,
      mapped.failure,
    );
  }
  const reply = code && /^[A-Z][A-Z0-9-]{0,31}$/.test(code) ? ` (${code})` : '';
  return new FolderNameError(
    `The mail server would not create the folder "${path}"${reply}. The server may not allow the name, or may have reached a folder limit. Try a different name once; if that also fails, the limit is the likely cause.`,
    mapped.failure,
  );
}

/**
 * The error for a failed STATUS or DELETE while deleting a folder. A NO or BAD reply gets a message Fluxmail wrote,
 * without the server's text; temporary response codes, and failures without a reply, keep the usual mapping.
 */
function deleteRefusal(error: unknown, path: string): EmailError {
  // imapflow's STATUS reports a mailbox that no longer exists with its own error, not the server's reply.
  if ((error as { code?: string } | undefined)?.code === 'NotFound') return new FolderNotFoundError(path);
  const mapped = mapImapError(error, 'folders');
  if (!(error as { responseStatus?: string } | undefined)?.responseStatus) return mapped;
  const code = (error as { serverResponseCode?: string }).serverResponseCode;
  if (code && TEMPORARY_CREATE_CODES.has(code)) return mapped;
  if (code === 'NOPERM') {
    return new FolderNameError(
      `The mail server does not allow deleting the folder "${path}".`,
      mapped.failure,
      'permission_denied',
    );
  }
  if (code === 'NONEXISTENT') return new FolderNotFoundError(path);
  if (code === 'HASCHILDREN') return folderHasSubfolders(path);
  const reply = code && /^[A-Z][A-Z0-9-]{0,31}$/.test(code) ? ` (${code})` : '';
  return new FolderDeleteRefusedError(`The mail server would not delete the folder "${path}"${reply}.`, mapped.failure);
}

/**
 * The error for a server's NO or BAD reply to RENAME. The message leaves out the server's text, so it can reach
 * the caller; temporary response codes keep the usual mapping.
 */
function renameRefusal(error: unknown, path: string, target: string, move = false): EmailError {
  const Refused = move ? FolderMoveRefusedError : FolderRenameRefusedError;
  const mapped = mapImapError(error, 'folders');
  const code = (error as { serverResponseCode?: string }).serverResponseCode;
  if (code && TEMPORARY_CREATE_CODES.has(code)) return mapped;
  if (code === 'NOPERM') {
    return new FolderNameError(
      `The mail server does not allow ${move ? 'moving' : 'renaming'} the folder "${path}".`,
      mapped.failure,
      'permission_denied',
    );
  }
  if (code === 'NONEXISTENT') return new FolderNotFoundError(path);
  if (code === 'ALREADYEXISTS') return (move ? folderAlreadyThere : folderNameTaken)(target, mapped.failure);
  const reply = code && /^[A-Z][A-Z0-9-]{0,31}$/.test(code) ? ` (${code})` : '';
  return new Refused(
    move
      ? `The mail server would not move the folder "${path}" to "${target}"${reply}.`
      : `The mail server would not rename the folder "${path}" to "${target}"${reply}. The server may not allow the name.`,
    mapped.failure,
  );
}

/** Fails unless STATUS reports that the mailbox at `path` is empty. */
async function requireNoMessages(client: ImapFlow, path: string): Promise<void> {
  let status: Awaited<ReturnType<ImapFlow['status']>> | false;
  try {
    status = await client.status(path, { messages: true });
  } catch (error) {
    throw deleteRefusal(error, path);
  }
  // Without a count, the folder can't be shown to be empty, so it stays. imapflow answers false both for a
  // dropped connection and for a server that refuses STATUS, such as one that lets the user list the folder but
  // not read it.
  if (!status) {
    if (!client.usable) throw connectionClosed();
    throw new FolderDeleteRefusedError(
      `The mail server would not count the messages in "${path}", so the folder was not deleted. This account may not be allowed to read it.`,
    );
  }
  if (typeof status.messages !== 'number') {
    throw new EmailError(
      'provider_unavailable',
      `The mail server did not say how many messages "${path}" has, so the folder was not deleted.`,
      undefined,
      { provider: 'imap', phase: 'folders', reason: 'invalid_response' },
    );
  }
  if (status.messages > 0) throw folderHasMessages(path, status.messages);
}

/** imapflow sends nothing, and reports nothing, on a connection that is no longer signed in. */
function connectionClosed(): EmailError {
  return new EmailError(
    'provider_unavailable',
    'The IMAP connection closed before the folder was deleted.',
    undefined,
    {
      provider: 'imap',
      phase: 'folders',
      reason: 'connection_reset',
    },
  );
}

async function deleteMailbox(client: ImapFlow, path: string): Promise<void> {
  let result: Awaited<ReturnType<ImapFlow['mailboxDelete']>> | undefined;
  try {
    result = await client.mailboxDelete(path);
  } catch (error) {
    throw deleteRefusal(error, path);
  }
  if (!result) throw connectionClosed();
}

/** A name with the namespace prefix the server keeps folders under. INBOX in the prefix matches in any case. */
function withNamespacePrefix(name: string, prefix: string | undefined): string {
  if (!prefix || name.startsWith(prefix)) return name;
  const inbox = /^inbox/i.test(prefix) && name.slice(0, prefix.length).toUpperCase() === prefix.toUpperCase();
  return inbox ? `${prefix}${name.slice(prefix.length)}` : `${prefix}${name}`;
}

/** Whether the server lists a mailbox as one that can't have folders inside it. */
function holdsNoFolders(folders: ResolvedFolders, path: string): boolean {
  const entry = folders.listing.find((candidate) => candidate.path === path);
  return Boolean(entry && [...entry.flags].some((flag) => flag.toLowerCase() === '\\noinferiors'));
}

function noFoldersInside(path: string): FolderNameError {
  return new FolderNameError(`The mail server doesn't allow folders inside "${path}". Choose another parent folder.`);
}

/** Run one IMAP step, recording it as the failure phase if it throws. */
async function imapStep<T>(phase: FailurePhase, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw mapImapError(error, phase);
  }
}

/** The mail server didn't answer a search in time. */
function searchTimeout(): EmailError {
  return new EmailError(
    'provider_unavailable',
    'The search took too long. Try a narrower search, such as a date range or one folder.',
    { reason: 'search_timeout', exhausted: false },
    { provider: 'imap', phase: 'search', reason: 'search_timeout' },
  );
}

function searchTimedOut(error: unknown): boolean {
  return error instanceof EmailError && error.failure?.phase === 'search' && error.failure.reason === 'search_timeout';
}

/**
 * Run one search command. A connection that the client closed because the
 * server sent nothing while it searched is reported as a search timeout. A
 * network timeout has an I/O code and stays a connection timeout.
 */
async function searchStep<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const mapped = mapImapError(error, 'search');
    const failure = mapped.failure;
    const silent = failure?.phase === 'search' && failure.reason === 'connection_timeout' && !failure.ioCode;
    throw silent ? Object.assign(searchTimeout(), { cause: mapped }) : mapped;
  }
}

/**
 * A search for the next word of a text query, or for a query's other criteria
 * after its dates. It covers only the messages that matched the searches before
 * it when their UID set is short enough to list, so a server that reads every
 * message for a search reads each one once.
 */
function narrowed(search: SearchObject, matched: number[] | undefined): SearchObject {
  if (!matched?.length) return search;
  const ranges = uidRanges(matched);
  return ranges.length <= SEARCH_NARROW_RANGES ? { ...search, uid: ranges.join(',') } : search;
}

/** UIDs as the parts of an IMAP UID set, with runs of consecutive UIDs as ranges such as `5:9`. */
function uidRanges(uids: number[]): string[] {
  const sorted = [...new Set(uids)].sort((a, b) => a - b);
  const ranges: string[] = [];
  for (let start = 0; start < sorted.length;) {
    let end = start;
    while (end + 1 < sorted.length && sorted[end + 1] === sorted[end]! + 1) end += 1;
    ranges.push(end === start ? `${sorted[start]}` : `${sorted[start]}:${sorted[end]}`);
    start = end + 1;
  }
  return ranges;
}

/** Connections with a search still running that its caller stopped waiting for. They can't be used again. */
const abandonedSearches = new WeakSet<ImapFlow>();

/**
 * How long a kept search connection gets to answer before the search that would reuse it connects again
 * instead. A connection whose network went away, such as after a change of Wi-Fi, still looks open and
 * would answer nothing until the search's own deadline.
 */
const KEPT_CONNECTION_CHECK_MS = 2_000;

/** Kept connections that have just answered a check, which also told them of mail that arrived or left. */
const justChecked = new WeakSet<ImapFlow>();

/** Whether the connection answers a NOOP in time. imapflow resolves a NOOP on a connection that dropped. */
async function answers(client: ImapFlow, signal: AbortSignal): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const answered = await untilAborted(
      Promise.race([
        client.noop().then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), KEPT_CONNECTION_CHECK_MS);
        }),
      ]),
      signal,
    );
    return answered && client.usable;
  } catch {
    signal.throwIfAborted();
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run a server-side search, resolving undefined if it is still running at the
 * deadline. The caller must close the connection after an abandoned search.
 */
async function searchUntil(
  client: ImapFlow,
  search: SearchObject,
  deadlineAt: number,
  byFetch: FetchAnswers = 'none',
): Promise<number[] | undefined> {
  const pending = matchingUids(client, search, byFetch);
  pending.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  try {
    const answer = await Promise.race([
      pending,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), Math.max(0, deadlineAt - Date.now()));
      }),
    ]);
    if (answer === undefined) abandonedSearches.add(client);
    return answer;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Settle with the promise, or reject with the signal's reason once it aborts.
 * Closing a connecting ImapFlow client doesn't settle its connect().
 */
function untilAborted<T>(value: Promise<T>, signal: AbortSignal): Promise<T> {
  const promise = Promise.resolve(value);
  promise.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** UIDs in a folder's first search range, and the limits on later ranges. */
const SEARCH_WINDOW_UIDS = 2_000;
/** A text search's first range. A server without a text index reads every message in it. */
const SEARCH_WINDOW_TEXT_UIDS = 500;
const SEARCH_WINDOW_MIN_UIDS = 250;
const SEARCH_WINDOW_MAX_UIDS = 32_000;
/**
 * A range grows fourfold after an answer faster than a quarter of this, and
 * halves after one slower than this.
 */
const SEARCH_WINDOW_TARGET_MS = 2_000;
/**
 * A page's first range gets at least this long, however much of the deadline
 * connecting used. The smallest range is only given up on after this long.
 */
const SEARCH_FIRST_WINDOW_MS = 10_000;
/** The share of the time left that the next range may be expected to take. */
const SEARCH_WINDOW_TIME_SHARE = 0.75;
/**
 * The most UIDs and UID ranges a later search lists instead of searching the
 * range again. Matches of a date range are mostly consecutive, so few ranges.
 */
const SEARCH_NARROW_RANGES = 200;
/**
 * How long to wait before connecting again after the server closed a new
 * connection. A server at its connection limit often accepts one once another
 * command finishes.
 */
const RECONNECT_DELAY_MS = 1_000;

const reconnectDelay = () => new Promise((resolve) => setTimeout(resolve, RECONNECT_DELAY_MS));

const UNREAD_COUNTS_LIMITED = Symbol('fluxmail.unreadCountsLimited');
type CommandRunner = {
  run?: (command: string, ...args: unknown[]) => Promise<unknown>;
  [UNREAD_COUNTS_LIMITED]?: true;
};

/** The unread count limit of the folder listing a command belongs to. It starts at the listing's first STATUS. */
const unreadCountLimit = new AsyncLocalStorage<{ until?: number }>();

/**
 * Makes the STATUS commands a folder listing sends fail at once after UNREAD_COUNTS_MS. A server with
 * LIST-STATUS returns unread counts with the listing. For any other, imapflow sends one STATUS per folder,
 * in the order the server listed them, so the folders it doesn't reach in time have no count. The inbox,
 * which imapflow may list last, still gets one. A STATUS already sent may finish after the limit. Other
 * commands, and a STATUS another operation sends on the same connection, pass through.
 */
function limitUnreadCounts(client: ImapFlow) {
  // A marker on the client rather than a set of clients, so a wrapper around a reused client finds it too.
  // A changed imapflow without run lists every count, as before.
  const runner = client as unknown as CommandRunner;
  const run = runner.run;
  if (runner[UNREAD_COUNTS_LIMITED] || typeof run !== 'function') return;
  runner[UNREAD_COUNTS_LIMITED] = true;
  runner.run = function (this: unknown, command, ...args) {
    const limit = command === 'STATUS' ? unreadCountLimit.getStore() : undefined;
    if (limit) {
      limit.until ??= Date.now() + UNREAD_COUNTS_MS;
      const inbox = typeof args[0] === 'string' && args[0].toUpperCase() === 'INBOX';
      if (Date.now() >= limit.until && !inbox) return Promise.reject(new Error('Unread count limit'));
    }
    return run.call(this, command, ...args);
  };
}

/**
 * How long a connection's folder listing serves its later searches and flag
 * changes. Listing folders takes the server two commands, and a search only
 * needs it to turn a folder name or role into a path.
 */
const FOLDER_LISTING_MS = 60_000;

/**
 * How long listFolders keeps asking a server without LIST-STATUS for unread
 * counts. It sends one STATUS per folder, which a mailbox with hundreds of
 * folders on a slow server can't finish before the caller gives up. Folders it
 * doesn't reach in time are listed without a count. A listing that connects
 * again after a dropped connection keeps the same limit.
 */
const UNREAD_COUNTS_MS = 20_000;
const FOLDER_LISTING = Symbol('fluxmail.folderListing');
type ListingClient = ImapFlow & { [FOLDER_LISTING]?: { listing: ListResponse[]; at: number } };
/**
 * When each account last created or deleted a folder here, so its other
 * connections list their folders again instead of using an older listing.
 */
const folderChanges = new Map<string, number>();

function noteFolderChange(accountId: string): void {
  const now = Date.now();
  for (const [id, at] of folderChanges) if (now - at >= FOLDER_LISTING_MS) folderChanges.delete(id);
  folderChanges.set(accountId, now);
}

/**
 * The errors a reused folder listing can cause that a new one may cure: the
 * folder has gone or is refused, or the server dropped the connection, which
 * listing the folders would have found and replaced.
 */
function staleListing(error: unknown): boolean {
  if (!(error instanceof EmailError)) return false;
  return (
    error.code === 'not_found' ||
    (error.failure?.phase === 'select' && error.failure.reason === 'server_no') ||
    isDroppedConnection(error)
  );
}

/**
 * A folder whose SELECT reply couldn't be used, such as one without a UIDVALIDITY, even after withMailbox
 * selected it once more. Some servers answer this way for one folder every time, so a search of several
 * folders goes on without it.
 */
function unreadableFolder(error: unknown): error is EmailError {
  return (
    error instanceof EmailError &&
    error.code === 'provider_unavailable' &&
    error.failure?.phase === 'select' &&
    error.failure.reason === 'invalid_response'
  );
}

/** Stored mail whose folder the server no longer has, such as one another mail app renamed or deleted. */
class StoredFolderGoneError extends EmailError {
  constructor(path: string, failure: EmailError['failure']) {
    super(
      'not_found',
      `The mail server no longer has the folder "${path}", where Fluxmail last found this mail. Another mail app may have renamed or deleted it.`,
      undefined,
      failure,
    );
  }
}

function folderUnavailable(path: string): SearchDiagnostic {
  return {
    code: 'folder_unavailable',
    severity: 'warning',
    message: `Fluxmail couldn't open the folder "${path}", so this result leaves out its mail. The mail server's reply to opening it was incomplete or invalid.`,
  };
}

/** Response codes for a SELECT the server can't do right now. */
const TEMPORARY_SELECT_CODES = new Set(['UNAVAILABLE', 'SERVERBUG', 'INUSE', 'LIMIT', 'THROTTLED']);

/**
 * A NO to SELECT that another SELECT may get past. Some servers, such as AOL's,
 * sometimes take seconds to open a folder that has been idle and then refuse it
 * with no response code or a temporary one. The next SELECT opens it.
 */
function temporarySelectRefusal(error: EmailError): boolean {
  const failure = error.failure;
  if (failure?.phase !== 'select' || failure.reason !== 'server_no') return false;
  return !failure.responseCode || TEMPORARY_SELECT_CODES.has(failure.responseCode);
}

/** close() ended this connection while it was opening. */
class ClosedDuringSetupError extends EmailError {}

interface SearchWindows {
  /** UIDs the next range should cover. */
  span: number;
  /** The highest UID left to search. An abandoned search of the folder's top leaves it undefined. */
  upperUid?: number;
  timedOut?: boolean;
  /** A range was still running at the deadline. Nothing can be fetched on this connection. */
  abandoned?: boolean;
  /** The abandoned range was the first, at the smallest size. */
  stuck?: boolean;
}

/**
 * Search a folder newest first, one UID range at a time, until the reader has
 * what it needs, the deadline passes or the folder is done. A server that
 * reads every message for a search then still answers within the deadline.
 * Each range's matches go to the reader, newest first, with the size of the
 * next range and the UID it starts at, before that range is searched, so a later range that outlasts
 * the page can't take them with it. Each range after the first is sized to
 * finish by the deadline at the pace of the one before, and grows no larger
 * than maxSpan UIDs. A server can answer for recent mail far faster than for
 * older mail, so that pace is only a guess. With raceDeadline, a range still
 * running at the deadline is abandoned, and the caller must close the
 * connection; the next page searches from the abandoned range in smaller
 * ranges. With openTop, topUid is the folder's highest UID as of when the
 * connection opened it, and the first range also covers mail delivered since.
 */
async function searchWindows(
  client: ImapFlow,
  searches: SearchObject[],
  folder: { topUid: number; openTop: boolean; maxSpan: number; byFetch: FetchAnswers },
  time: { deadlineAt: number; raceDeadline: boolean; firstRangeMs: number },
  read: (uids: number[], span: number, nextUpper: number) => Promise<boolean>,
  firstSpan: number,
  signal?: AbortSignal,
): Promise<SearchWindows> {
  let span = firstSpan;
  let upper = folder.topUid;
  let open = folder.openTop;
  let finished = 0;
  while (upper >= 1) {
    signal?.throwIfAborted();
    const lower = Math.max(1, upper - span + 1);
    const started = Date.now();
    const raceUntil = finished ? time.deadlineAt : Math.max(time.deadlineAt, started + time.firstRangeMs);
    let matches: number[] | undefined;
    // The range matched no dates, so the server never searched its other criteria and its time says
    // nothing about how long those take.
    let criteriaSkipped = false;
    for (const [index, search] of searches.entries()) {
      const ranged = narrowed({ ...search, uid: `${lower}:${open ? '*' : upper}` }, matches);
      const answer = await searchStep(async () =>
        time.raceDeadline
          ? searchUntil(client, ranged, raceUntil, folder.byFetch)
          : matchingUids(client, ranged, folder.byFetch),
      );
      if (answer === undefined) {
        // A range cut off as it started says nothing about the server's pace.
        const slow = Date.now() - started >= SEARCH_WINDOW_TARGET_MS;
        return {
          span: slow ? Math.max(SEARCH_WINDOW_MIN_UIDS, Math.floor(span / 4)) : span,
          ...(open ? {} : { upperUid: upper }),
          abandoned: true,
          stuck: !finished && span <= SEARCH_WINDOW_MIN_UIDS && Date.now() - started >= time.firstRangeMs,
        };
      }
      // A range ending in * always includes the folder's last message, even one below the range.
      const range = open ? answer.filter((uid) => uid >= lower) : answer;
      const inRange = new Set(range);
      matches = matches === undefined ? range : matches.filter((uid) => inRange.has(uid));
      if (!matches.length) {
        criteriaSkipped = searches.slice(index + 1).some((later) => !answeredByFetch(later, folder.byFetch));
        break;
      }
    }
    finished += 1;
    // The search's own time, before the reader's, sets the pace.
    const elapsed = Date.now() - started;
    const msPerUid = elapsed / span;
    if (criteriaSkipped) {
      // Keep the span, so the first range that matches the dates doesn't search more than the server has
      // been seen to answer in time.
    } else if (elapsed < SEARCH_WINDOW_TARGET_MS / 4) span = Math.min(folder.maxSpan, span * 4);
    else if (elapsed > SEARCH_WINDOW_TARGET_MS) span = Math.max(SEARCH_WINDOW_MIN_UIDS, Math.floor(span / 2));
    upper = lower - 1;
    open = false;
    const done = matches?.length
      ? await read(
          matches.sort((a, b) => b - a),
          span,
          upper,
        )
      : false;
    if (done) return { span };
    if (upper < 1) break;
    const now = Date.now();
    if (now >= time.deadlineAt) return { span, upperUid: upper, timedOut: true };
    if (msPerUid > 0) {
      const fits = Math.floor(((time.deadlineAt - now) * SEARCH_WINDOW_TIME_SHARE) / msPerUid);
      if (fits < SEARCH_WINDOW_MIN_UIDS) return { span, upperUid: upper, timedOut: true };
      span = Math.min(span, fits);
    }
  }
  return { span };
}

/**
 * Which searches read the folder's messages instead of asking the server: none, those with no criteria but a
 * UID range, or also those with dates, which each message's arrival date answers.
 */
type FetchAnswers = 'none' | 'unfiltered' | 'dates';

function answeredByFetch(search: SearchObject, byFetch: FetchAnswers): boolean {
  if (byFetch === 'none') return false;
  return Object.entries(search).every(
    ([key, value]) =>
      (key === 'all' && value === true) ||
      key === 'uid' ||
      (byFetch === 'dates' && (key === 'since' || key === 'before') && value instanceof Date),
  );
}

/**
 * The UIDs a search matches. With byFetch, a search with no criteria, or none but dates, reads the UIDs and arrival
 * dates of the folder's messages instead of asking the server to search. Some servers, such as iCloud's,
 * answer a search from an index that can leave out messages the folder holds, or still list ones it no longer
 * does. Others, such as Yahoo's and AOL's, take as long to search a few hundred messages of a large folder as
 * the whole folder, while reading arrival dates takes a fraction of a second.
 */
async function matchingUids(client: ImapFlow, search: SearchObject, byFetch: FetchAnswers): Promise<number[]> {
  if (!answeredByFetch(search, byFetch)) return (await client.search(search, { uid: true })) || [];
  // Some servers refuse a message-number range in an empty folder. The caller refreshed the count.
  if (typeof search.uid !== 'string' && client.mailbox && client.mailbox.exists === 0) return [];
  const inSet = typeof search.uid === 'string' ? uidSetMatcher(search.uid) : () => true;
  const since = search.since instanceof Date ? search.since.getTime() : undefined;
  const before = search.before instanceof Date ? search.before.getTime() : undefined;
  const dated = since !== undefined || before !== undefined;
  const query = { uid: true, ...(dated ? { internalDate: true } : {}) };
  const messages =
    typeof search.uid === 'string' ? client.fetch(search.uid, query, { uid: true }) : client.fetch('1:*', query);
  // A FETCH can also carry flag changes another client made meanwhile, which may
  // repeat a message, fall outside the range or have no UID.
  const uids = new Set<number>();
  for await (const message of messages) {
    if (!Number.isSafeInteger(message.uid) || message.uid <= 0 || !inSet(message.uid)) continue;
    // The dates are a day wider than the query's, and each listed message is checked against its exact
    // range. A response without the arrival date asked for is another client's flag change.
    if (dated) {
      const arrived = message.internalDate === undefined ? NaN : new Date(message.internalDate).getTime();
      if (Number.isNaN(arrived)) continue;
      if (since !== undefined && arrived < since) continue;
      if (before !== undefined && arrived >= before) continue;
    }
    uids.add(message.uid);
  }
  return [...uids];
}

/** Whether a UID falls in an IMAP UID set such as `5,9:12,20:*`. */
function uidSetMatcher(set: string): (uid: number) => boolean {
  const ranges = set.split(',').map((part) => {
    const [from = '', to = from] = part.split(':');
    const bounds = [from, to].map((bound) => (bound === '*' ? Infinity : Number(bound)));
    return [Math.min(bounds[0]!, bounds[1]!), Math.max(bounds[0]!, bounds[1]!)] as const;
  });
  return (uid) => ranges.some(([lower, upper]) => uid >= lower && uid <= upper);
}

/** The headers an ENVELOPE's fields come from. */
const ENVELOPE_HEADER_NAMES = ['Date', 'Subject', 'From', 'Sender', 'Reply-To', 'To', 'Cc', 'Bcc'];

/** A parsed header's addresses as an ENVELOPE lists them. A group gives its members. */
function envelopeAddresses(values: PostalAddress[] | PostalAddress | undefined): MessageEnvelopeObject['from'] {
  const list = postalAddresses(values).map(({ name, email }) => ({ ...(name ? { name } : {}), address: email }));
  return list.length ? list : undefined;
}

/** The fields of an ENVELOPE, read from the message's own headers. Headers that can't be parsed give none. */
async function envelopeFromHeaders(raw: Buffer): Promise<MessageEnvelopeObject> {
  const parsed = await PostalMime.parse(raw, POSTAL_OPTIONS).catch(() => undefined);
  if (!parsed) return {};
  const date = parsed.date ? new Date(parsed.date) : undefined;
  const fields: MessageEnvelopeObject = {
    date: date && !Number.isNaN(date.getTime()) ? date : undefined,
    subject: parsed.subject,
    messageId: parsed.messageId,
    inReplyTo: parsed.inReplyTo,
    from: envelopeAddresses(parsed.from),
    sender: envelopeAddresses(parsed.sender),
    replyTo: envelopeAddresses(parsed.replyTo),
    to: envelopeAddresses(parsed.to),
    cc: envelopeAddresses(parsed.cc),
    bcc: envelopeAddresses(parsed.bcc),
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

/** The replies to a UID FETCH, by UID. */
async function fetchRows(
  client: ImapFlow,
  uids: number[],
  query: Parameters<ImapFlow['fetch']>[1],
): Promise<Map<number, FetchMessageObject>> {
  const rows = new Map<number, FetchMessageObject>();
  // A FETCH can also carry a flag change another client made meanwhile, so rows for one UID are merged
  // instead of the last replacing the one the command asked for.
  for await (const message of client.fetch(uids.join(','), query, { uid: true })) {
    const row = rows.get(message.uid);
    rows.set(message.uid, row ? Object.assign(row, message) : message);
  }
  return rows;
}

/**
 * Reads again messages the folder holds that a fetch of list metadata returned nothing for. A server's
 * reply for a message can break IMAP's syntax, as iCloud's does when an ENVELOPE holds a quote it didn't
 * escape. The reply can't be parsed, so the message looks deleted. Here it is fetched without an ENVELOPE,
 * and its fields come from its headers instead, which arrive as a literal whatever they hold. A message
 * whose BODYSTRUCTURE can't be parsed either is read without it, and lists no attachments: withoutStructure
 * has its UID. One whose FLAGS or INTERNALDATE can't be parsed is read from its headers alone, and then
 * asked for each of those on its own, so one broken item doesn't lose the other. unreadable has the UIDs
 * that still gave no reply with headers.
 */
async function recoverMetadata(
  client: ImapFlow,
  held: number[],
  headers: true | string[],
): Promise<{ messages: Map<number, FetchMessageObject>; unreadable: number[]; withoutStructure: number[] }> {
  const messages = new Map<number, FetchMessageObject>();
  const withoutStructure: number[] = [];
  let unreadable = held;
  const names = headers === true ? true : [...ENVELOPE_HEADER_NAMES, ...headers];
  const attempts = [
    { flags: true, internalDate: true, bodyStructure: true },
    { flags: true, internalDate: true, bodyStructure: false },
    { flags: false, internalDate: false, bodyStructure: false },
  ];
  for (const attempt of attempts) {
    if (!unreadable.length) break;
    const rows = await fetchRows(client, unreadable, {
      ...(attempt.flags ? { flags: true } : {}),
      ...(attempt.internalDate ? { internalDate: true } : {}),
      ...(attempt.bodyStructure ? { bodyStructure: true } : {}),
      headers: names,
    });
    const recovered: number[] = [];
    for (const uid of unreadable) {
      const row = rows.get(uid);
      if (!row?.headers) continue;
      row.envelope = await envelopeFromHeaders(row.headers);
      messages.set(uid, row);
      recovered.push(uid);
      if (attempt.flags && !attempt.bodyStructure) withoutStructure.push(uid);
    }
    if (!attempt.flags && recovered.length) {
      withoutStructure.push(...(await addSeparateItems(client, recovered, messages)));
    }
    unreadable = unreadable.filter((uid) => !messages.has(uid));
  }
  return { messages, unreadable, withoutStructure };
}

/**
 * Asks for the FLAGS, the INTERNALDATE and the BODYSTRUCTURE of messages read from their headers alone, one
 * item at a time, and keeps each item whose reply can be parsed. A message whose FLAGS still can't be read is
 * listed as unread and not starred, and one without an INTERNALDATE is dated from its Date header. Returns the
 * UIDs whose BODYSTRUCTURE still can't be read.
 */
async function addSeparateItems(
  client: ImapFlow,
  uids: number[],
  messages: Map<number, FetchMessageObject>,
): Promise<number[]> {
  const flags = await fetchRows(client, uids, { flags: true });
  const dates = await fetchRows(client, uids, { internalDate: true });
  const structures = await fetchRows(client, uids, { bodyStructure: true });
  const withoutStructure: number[] = [];
  for (const uid of uids) {
    const message = messages.get(uid)!;
    const flagged = flags.get(uid)?.flags;
    if (flagged) message.flags = flagged;
    const internalDate = dates.get(uid)?.internalDate;
    if (internalDate !== undefined) message.internalDate = internalDate;
    const bodyStructure = structures.get(uid)?.bodyStructure;
    if (bodyStructure) message.bodyStructure = bodyStructure;
    else withoutStructure.push(uid);
  }
  return withoutStructure;
}

/** The folder holds the message, but none of the mail server's replies for it could be parsed. */
class UnreadableMessageError extends EmailError {
  constructor() {
    super(
      'provider_unavailable',
      "Fluxmail couldn't read this message. The mail server's reply for it was invalid.",
      undefined,
      { provider: 'imap', phase: 'fetch', reason: 'message_unreadable' },
    );
  }
}

/** A draft the server saved, whose copy Fluxmail can't read back because the server's reply for it is invalid. */
class UnreadableSavedDraftError extends EmailError {
  constructor(draftId: string | undefined) {
    super(
      'provider_unavailable',
      "The draft was saved, but Fluxmail couldn't read it back. The mail server's reply for it was invalid.",
      { draftSaved: true, ...(draftId ? { draftId } : {}) },
      { provider: 'imap', phase: 'fetch', reason: 'message_unreadable' },
    );
  }
}

/**
 * One message's list metadata, or nothing once the message is gone. A message whose reply couldn't be
 * parsed is read as recoverMetadata describes.
 */
async function fetchMetadata(
  client: ImapFlow,
  uid: number,
  headers: true | string[],
): Promise<FetchMessageObject | undefined> {
  const fetched = await client.fetchOne(uid, { ...LIST_FETCH, headers }, { uid: true });
  if (fetched) return fetched;
  if (!(await client.fetchOne(uid, { uid: true }, { uid: true }))) return undefined;
  const { messages, unreadable } = await recoverMetadata(client, [uid], headers);
  if (unreadable.length) throw new UnreadableMessageError();
  return messages.get(uid);
}

/**
 * A message's BODYSTRUCTURE for reading an attachment. A message whose BODYSTRUCTURE can't be parsed
 * comes back without one, so its attachments are read from the whole message instead of it looking deleted.
 */
async function fetchStructure(client: ImapFlow, uid: number): Promise<FetchMessageObject | false> {
  return (
    (await client.fetchOne(uid, { bodyStructure: true }, { uid: true })) ||
    (await client.fetchOne(uid, { uid: true }, { uid: true }))
  );
}

function snippetUnavailable(): SearchDiagnostic {
  return {
    code: 'snippet_unavailable',
    severity: 'warning',
    message: 'A message preview could not be loaded. Message metadata is still available.',
  };
}

function messagesUnavailable(path: string, count: number): SearchDiagnostic {
  return {
    code: 'message_unavailable',
    severity: 'warning',
    message:
      count === 1
        ? `Fluxmail couldn't read a message in the folder "${path}", so this result leaves it out. The mail server's reply for it was invalid.`
        : `Fluxmail couldn't read ${count} messages in the folder "${path}", so this result leaves them out. The mail server's replies for them were invalid.`,
  };
}

function isoDate(value: Date | string | undefined): string {
  const parsed = new Date(value ?? Date.now());
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

export function smtpTransportOptions(config: ImapCredentials['smtp']) {
  return {
    host: config.host,
    port: config.port,
    secure: config.security === 'tls',
    requireTLS: config.security === 'starttls',
    auth: { user: config.user, pass: config.password },
    // Nodemailer waits 30 seconds for a greeting by default, as long as the
    // whole setup check. Fail sooner so a security mode mismatch is reported.
    greetingTimeout: 10_000,
  };
}

export class ImapProvider implements EmailProvider {
  private imap?: ImapFlow;
  private connectingImap?: ImapFlow;
  private imapConnection?: Promise<ImapFlow>;
  /** The connection of the last list or search, kept signed in for the next one. */
  private idleSearch?: { client: ImapFlow; timer: NodeJS.Timeout };
  private smtp?: Transporter;
  private resolved?: ResolvedFolders;
  /** Counts close() calls, so a reconnect that waited doesn't reopen a closed provider. */
  private closes = 0;

  constructor(private readonly options: ImapProviderOptions) {}

  get capabilities(): Capabilities {
    const folders = this.resolved;
    const gmailRaw = this.imap?.capabilities.has('X-GM-EXT-1');
    return {
      ...IMAP_CAPABILITIES,
      search: {
        ...IMAP_CAPABILITIES.search,
        folderRoles: {
          inbox: folders ? (folders.paths.inbox ? 'available' : 'unavailable') : 'unknown',
          sent: folders ? (folders.paths.sent ? 'available' : 'unavailable') : 'unknown',
          drafts: folders ? (folders.paths.drafts ? 'available' : 'unavailable') : 'unknown',
          archive: folders ? (folders.paths.archive ? 'available' : 'unavailable') : 'unknown',
          spam: folders ? (folders.paths.spam ? 'available' : 'unavailable') : 'unknown',
          trash: folders ? (folders.paths.trash ? 'available' : 'unavailable') : 'unknown',
          all: folders ? (this.allMailPaths(folders).length ? 'available' : 'unavailable') : 'unknown',
        },
        nativeQuery: {
          syntax: 'gmail',
          availability: gmailRaw === undefined ? 'unknown' : gmailRaw ? 'available' : 'unavailable',
          ...(!gmailRaw && gmailRaw !== undefined
            ? { unavailableReason: 'The IMAP server does not advertise X-GM-EXT-1.' }
            : {}),
        },
      },
    };
  }

  async close(): Promise<void> {
    const imap = this.imap;
    const connecting = this.connectingImap;
    this.imap = undefined;
    this.connectingImap = undefined;
    this.imapConnection = undefined;
    this.resolved = undefined;
    this.closes += 1;
    this.closeIdleSearch();
    if (connecting && connecting !== imap) connecting.close();
    if (imap && imap !== connecting) imap.close();
    this.smtp?.close();
    this.smtp = undefined;
  }

  private imapOptions(): ImapFlowOptions {
    const config = this.options.credentials.imap;
    return {
      host: config.host,
      port: config.port,
      secure: config.security === 'tls',
      ...(config.security === 'starttls' ? { doSTARTTLS: true } : {}),
      auth: { user: config.user, pass: config.password },
      logger: false,
      clientInfo: { name: 'Fluxmail' },
      ...IMAP_PARSER_LIMITS,
    };
  }

  private buildSmtp(): Transporter {
    if (this.options.smtpFactory) return this.options.smtpFactory(this.options.credentials.smtp);
    return nodemailer.createTransport(smtpTransportOptions(this.options.credentials.smtp));
  }

  private async client(): Promise<ImapFlow> {
    if (this.imap?.usable) return this.imap;
    this.imapConnection ??= (async () => {
      const closes = this.closes;
      try {
        for (let attempt = 0; ; attempt++) {
          try {
            return await this.connect();
          } catch (error) {
            // The kept search connection may hold the place on the server that this one needs, which a
            // server can refuse in more ways than dropping the connection.
            const freed = this.closeIdleSearch();
            if (attempt > 0 || error instanceof ClosedDuringSetupError || !(freed || isDroppedConnection(error)))
              throw error;
            await reconnectDelay();
            if (this.closes !== closes) throw error;
          }
        }
      } finally {
        this.imapConnection = undefined;
      }
    })();
    return this.imapConnection;
  }

  /** The kept search connection, if it still answers. The caller then owns it. */
  private async takeIdleSearch(signal: AbortSignal): Promise<ImapFlow | undefined> {
    const idle = this.idleSearch;
    if (!idle) return undefined;
    this.idleSearch = undefined;
    clearTimeout(idle.timer);
    const client = idle.client;
    let alive = false;
    try {
      alive = client.usable && (await answers(client, signal));
    } finally {
      // Also when the caller gave up during the check.
      if (!alive) client.close();
    }
    if (!alive) return undefined;
    justChecked.add(client);
    return client;
  }

  /**
   * Keep a finished search's connection for the next list or search. One is kept, so searches that ran at the
   * same time don't hold more of the server's connection limit than the one that finished first.
   */
  private keepIdleSearch(client: ImapFlow, idleMs: number): void {
    if (this.idleSearch) {
      client.close();
      return;
    }
    const timer = setTimeout(() => {
      if (this.idleSearch?.client === client) this.closeIdleSearch();
    }, idleMs);
    timer.unref();
    this.idleSearch = { client, timer };
  }

  /** Closes the kept search connection. Returns whether there was one. */
  private closeIdleSearch(): boolean {
    const idle = this.idleSearch;
    if (!idle) return false;
    this.idleSearch = undefined;
    clearTimeout(idle.timer);
    idle.client.close();
    return true;
  }

  private newClient(): ImapFlow {
    const client = this.options.imapFactory?.(this.imapOptions()) ?? new ImapFlow(this.imapOptions());
    watchConnectionErrors(client);
    return client;
  }

  private async connect(): Promise<ImapFlow> {
    const client = this.newClient();
    this.connectingImap = client;
    try {
      await client.connect();
      if (this.connectingImap !== client) {
        client.close();
        throw new ClosedDuringSetupError(
          'provider_unavailable',
          'The IMAP connection was closed during setup.',
          undefined,
          { reason: 'connection_reset' },
        );
      }
      this.imap = client;
      return client;
    } catch (error) {
      client.close();
      throw mapImapError(error, 'connect');
    } finally {
      if (this.connectingImap === client) this.connectingImap = undefined;
    }
  }

  /**
   * Resolve folder roles. Unread counts are only requested by listFolders: a
   * server without LIST-STATUS answers them with one STATUS command per folder,
   * which would spend the search deadline before the search starts.
   */
  private async refreshFolders(clientOverride?: ImapFlow, unreadCounts = false): Promise<ResolvedFolders> {
    const closes = this.closes;
    const limit = {};
    for (let attempt = 0; ; attempt++) {
      let client: ImapFlow | undefined;
      try {
        client = clientOverride ?? (await this.client());
        // Timed from before the request, so a folder change made while the server answered counts as newer.
        const at = Date.now();
        let listing: ListResponse[];
        if (unreadCounts) {
          limitUnreadCounts(client);
          const counting = client;
          listing = await unreadCountLimit.run(limit, () => counting.list({ statusQuery: { unseen: true } }));
        } else listing = await client.list({});
        (client as ListingClient)[FOLDER_LISTING] = { listing, at };
        this.resolved = resolveFolders(listing, this.options.credentials.folderOverrides);
        return this.resolved;
      } catch (error) {
        const mapped = mapImapError(error, 'folders');
        // LIST changes nothing, so a connection the server dropped is replaced once.
        // Callers supplying a client own its lifetime.
        if (client && !clientOverride && attempt === 0 && this.closes === closes && isDroppedConnection(mapped)) {
          if (this.imap === client) this.imap = undefined;
          client.close();
          continue;
        }
        throw mapped;
      }
    }
  }

  /**
   * Folder roles from the listing the connection took in the last minute, when
   * it has one and it places the folder a search names. A search of every
   * folder lists them again, so it never misses one another mail app made.
   * Only for calls that can run again: with reused, the caller lists the
   * folders again after staleListing errors.
   */
  private async recentFolders(
    clientOverride?: ImapFlow,
    folder?: string,
  ): Promise<{ folders: ResolvedFolders; reused: boolean }> {
    const client: ListingClient = clientOverride ?? (await this.client());
    const kept = client[FOLDER_LISTING];
    const changed = folderChanges.get(this.options.accountId) ?? 0;
    if (kept && kept.at > changed && Date.now() - kept.at < FOLDER_LISTING_MS) {
      const folders = resolveFolders(kept.listing, this.options.credentials.folderOverrides);
      const placed =
        folder === undefined ||
        this.rolePath(folder as FolderRole, folders) !== undefined ||
        findMailboxPath(folders.selectablePaths, folder) !== undefined;
      if (placed) {
        this.resolved = folders;
        return { folders, reused: true };
      }
    }
    return { folders: await this.refreshFolders(clientOverride), reused: false };
  }

  async getFolderWarnings(): Promise<FolderWarning[]> {
    return (await this.refreshFolders()).warnings;
  }

  async testConnection(): Promise<void> {
    await this.refreshFolders();
    try {
      this.smtp ??= this.buildSmtp();
      await this.smtp.verify();
    } catch (error) {
      throw mapImapError(error, 'smtp');
    }
  }

  async listFolders(): Promise<Folder[]> {
    return (await this.refreshFolders(undefined, true)).folders;
  }

  /**
   * Creates a mailbox and any missing parents. Levels of the name are split at the server's own hierarchy
   * separator, as folder names list them, and a server that keeps folders under a namespace prefix such as
   * "INBOX." gets that prefix added when the name lacks it. An existing folder is returned unchanged.
   */
  async createFolder(name: string): Promise<Folder> {
    try {
      return await this.createListedFolder(name);
    } finally {
      noteFolderChange(this.options.accountId);
    }
  }

  private async createListedFolder(name: string): Promise<Folder> {
    const requested = newFolderName(name);
    let folders = await this.refreshFolders();
    const existing = this.existingFolder(folders, requested);
    if (existing) return existing;
    if (/[%*]/.test(requested)) {
      throw new FolderNameError('IMAP folder names cannot contain % or *.');
    }
    const client = await this.client();
    const delimiter = folders.delimiter ?? client.namespace?.delimiter ?? undefined;
    folderPathLevels(requested, delimiter);
    // imapflow adds the namespace prefix the same way to every path it sends.
    const prefix = client.namespace?.prefix;
    const levels = folderPathLevels(withNamespacePrefix(requested, prefix), delimiter);
    const target = levels.join(delimiter ?? '');
    if (target !== requested) {
      const listed = this.existingFolder(folders, target);
      if (listed) return listed;
    }
    // Every level that doesn't exist yet is created, parents first. A level under an existing parent uses the
    // parent's listed spelling, so a name typed in another Unicode form doesn't create a second parent.
    const missing: string[] = [];
    let path = '';
    for (let depth = 1; depth <= levels.length; depth++) {
      path = depth === 1 ? levels[0]! : `${path}${delimiter}${levels[depth - 1]}`;
      if (depth < levels.length) {
        // The namespace prefix is where folders live, not a folder to create; imapflow would prefix it again.
        if (prefix && delimiter && prefix.startsWith(`${path}${delimiter}`)) continue;
        const listed = this.listedMailbox(folders, path, true);
        if (listed) {
          if (holdsNoFolders(folders, listed)) throw noFoldersInside(listed);
          path = listed;
          continue;
        }
        if (isFolderRoleName(path)) throw new FolderNameError(`"${path}" is a system folder. Choose another name.`);
      }
      missing.push(path);
    }
    const conflict = newFolderRoleConflict(folders, missing, this.options.credentials.folderOverrides);
    if (conflict) throw new FolderNameError(conflict);
    let created = target;
    for (let index = 0; index < missing.length; index++) {
      const wanted = missing[index]!;
      let actual: string;
      try {
        // A refused level re-lists the folders, which can replace a dropped connection.
        const result = await (await this.client()).mailboxCreate(wanted);
        // imapflow sends nothing, and reports nothing, on a connection that is no longer signed in.
        if (!result) {
          throw new EmailError(
            'provider_unavailable',
            'The IMAP connection closed before the folder was created.',
            undefined,
            { provider: 'imap', phase: 'folders', reason: 'connection_reset' },
          );
        }
        actual = result.path ?? wanted;
      } catch (error) {
        if (error instanceof EmailError) throw error;
        // Only a NO or BAD reply refuses the name; anything else, such as a dropped connection, is mapped as usual.
        if (!(error as { responseStatus?: string } | undefined)?.responseStatus) throw mapImapError(error, 'folders');
        folders = await this.refreshFolders();
        // Many servers refuse an existing name with a plain NO rather than ALREADYEXISTS, and ones that ignore
        // case refuse a name that differs only in case. A reply with another code is about something else.
        const code = (error as { serverResponseCode?: string }).serverResponseCode;
        const listed = this.listedMailbox(folders, wanted, Boolean(code) && code !== 'ALREADYEXISTS');
        if (!listed) {
          const parent = delimiter ? wanted.slice(0, Math.max(wanted.lastIndexOf(delimiter), 0)) : '';
          throw parent && holdsNoFolders(folders, parent) ? noFoldersInside(parent) : createRefusal(error, wanted);
        }
        actual = listed;
      }
      // Later levels go under the spelling the server lists.
      if (actual !== wanted) {
        for (let later = index + 1; later < missing.length; later++) {
          missing[later] = `${actual}${missing[later]!.slice(wanted.length)}`;
        }
      }
      created = actual;
    }
    folders = await this.refreshFolders();
    const listed = this.listedMailbox(folders, created);
    // A folder that a configured override names now holds its role, and is still the folder that was asked for.
    const folder = folders.folders.find((candidate) => candidate.id === listed);
    if (folder) return folder;
    throw new EmailError(
      'provider_unavailable',
      `The mail server accepted the folder "${created}" but does not list it.`,
      undefined,
      { provider: 'imap', phase: 'folders', reason: 'invalid_response' },
    );
  }

  /**
   * The folder a name already refers to. A mailbox that can't hold messages is rejected, and so is a role folder,
   * unless a configured override gave it the role: that folder is an ordinary one the user chose by name.
   */
  private existingFolder(folders: ResolvedFolders, name: string): Folder | undefined {
    const path = findMailboxPath(folders.selectablePaths, name);
    if (path) {
      const folder = folders.folders.find((candidate) => candidate.id === path)!;
      if (folder.role && folder.roleSource !== 'user') {
        throw new FolderNameError(`"${path}" is the ${folder.role} folder. Choose another name.`);
      }
      return folder;
    }
    const listed = findMailboxPath(folders.listedPaths, name);
    if (listed) throw new FolderNameError(`A folder named "${listed}" exists but can't hold messages.`);
    return undefined;
  }

  /**
   * The listed path for a mailbox, ignoring case only when no exact spelling exists. With `exact`, only the
   * spelling counts, except for INBOX, whose name never depends on case.
   */
  private listedMailbox(folders: ResolvedFolders, path: string, exact = false): string | undefined {
    const listed = findMailboxPath(folders.listedPaths, path);
    if (listed || (exact && path.toUpperCase() !== 'INBOX')) return listed;
    return findByFolderName(folders.listedPaths, path, (item) => item, true);
  }

  /**
   * Deletes an empty mailbox. IMAP DELETE also destroys the messages in a mailbox, so the folders are listed
   * again, the mailbox's messages are counted with STATUS, and DELETE follows. IMAP has no command that deletes
   * a mailbox only if it is empty, so a message another mail app or a server filter files there between STATUS
   * and DELETE is lost with the mailbox.
   */
  async deleteFolder(folder: string): Promise<Folder> {
    try {
      return await this.deleteListedFolder(folder);
    } finally {
      noteFolderChange(this.options.accountId);
    }
  }

  private async deleteListedFolder(folder: string): Promise<Folder> {
    const requested = folder.trim();
    if (!requested) throw new FolderNameError('The folder name is empty.');
    const folders = await this.refreshFolders();
    const client = await this.client();
    const prefix = client.namespace?.prefix;
    // A folder is named by its path, which is also its ID, or, like move_emails, by a role word. A \Noselect
    // parent is listed too, and a name without the namespace prefix finds the folder create_folder made for it.
    // A listed path wins over a role word, so a leftover "Spam" folder beside a flagged Junk folder can be named.
    const listedPath = (name: string) =>
      findMailboxPath(folders.selectablePaths, name) ?? findMailboxPath(folders.listedPaths, name);
    const path =
      listedPath(requested) ??
      listedPath(withNamespacePrefix(requested, prefix)) ??
      (isFolderRoleName(requested) ? this.rolePath(requested.toLowerCase() as FolderRole, folders) : undefined);
    if (path === undefined && isFolderRoleName(requested)) throw systemFolderNotDeletable(requested);
    const entry = path === undefined ? undefined : folders.listing.find((candidate) => candidate.path === path);
    if (path === undefined || !entry) throw new FolderNotFoundError(requested);
    const listed = folders.folders.find((candidate) => candidate.id === path);
    // resolveFolders applies an override only when it matches a selectable folder, so the setting is read too.
    const overrides = this.options.credentials.folderOverrides ?? {};
    const overrideRole =
      (Object.keys(overrides) as Array<keyof typeof overrides>).find((role) => {
        const target = overrides[role];
        return target !== undefined && samePath(target, path);
      }) ?? (listed?.roleSource === 'user' ? listed.role : undefined);
    if (overrideRole) {
      throw new FolderDeleteRefusedError(
        `"${path}" is set as this account's ${overrideRole} folder, so deleting it would break that setting. Choose another ${overrideRole} folder for the account first.`,
      );
    }
    // A special-use flag, reported or guessed from a localized name, marks a folder mail apps use for a role.
    if (/^inbox$/i.test(path) || listed?.role || entry.specialUse) throw systemFolderNotDeletable(path);
    const delimiter = entry.delimiter || folders.delimiter;
    const hasChildren =
      [...entry.flags].some((flag) => flag.toLowerCase() === '\\haschildren') ||
      (Boolean(delimiter) &&
        folders.listedPaths.some((candidate) => candidate !== path && candidate.startsWith(`${path}${delimiter}`)));
    if (hasChildren) throw folderHasSubfolders(path);
    // imapflow adds the namespace prefix to every path it sends, so a folder outside the personal namespace, such
    // as a shared one, would be counted and deleted under another name.
    if (prefix && !path.startsWith(prefix)) {
      throw new FolderDeleteRefusedError(
        `"${path}" is outside this account's own folders, so Fluxmail can't delete it.`,
      );
    }

    // A \Noselect mailbox holds no messages, and servers refuse STATUS on one.
    if (!entry.flags.has('\\Noselect')) await requireNoMessages(client, path);
    try {
      await deleteMailbox(client, path);
    } finally {
      // The listing no longer matches the server whether or not the delete went through. Listing again keeps
      // folder roles available to reads running at the same time.
      try {
        await this.refreshFolders();
      } catch {
        this.resolved = undefined;
      }
    }
    // imapflow subscribes to the mailboxes it creates, and DELETE leaves the subscription, which some mail apps
    // show as a folder that can't be opened. The folder is already gone, so a refusal here changes nothing.
    try {
      await client.mailboxUnsubscribe(path);
    } catch {
      // Ignored: the subscription only decides which folders mail apps show.
    }
    return listed ?? { id: path, name: path };
  }

  /**
   * Renames a mailbox in place with RENAME, which carries its subfolders and messages along. A folder's ID is
   * its path, so the folder and its subfolders are listed under new IDs afterwards. Their messages keep their
   * IDs when the store can move its locations.
   */
  async renameFolder(folder: string, name: string): Promise<RenamedFolder> {
    const found = await this.mailboxToChange(folder, false);
    const { path, delimiter } = found;
    const leaf = renamedFolderName(name, delimiter || undefined);
    if (/[%*]/.test(leaf)) throw new FolderNameError('IMAP folder names cannot contain % or *.');
    const cut = delimiter ? path.lastIndexOf(delimiter) : -1;
    const target = cut >= 0 ? `${path.slice(0, cut + delimiter!.length)}${leaf}` : leaf;
    return this.renameMailboxTo(found, target, false);
  }

  /**
   * Moves a mailbox under another one, or to the top level, with RENAME, which carries its subfolders and
   * messages along. The folder keeps its own name.
   */
  async moveFolder(folder: string, parent: string | null): Promise<RenamedFolder> {
    const destination = parent?.trim();
    if (parent !== null && !destination) throw new FolderNameError('The destination folder name is empty.');
    const found = await this.mailboxToChange(folder, true);
    const { folders, prefix, path, delimiter } = found;
    if (!delimiter) {
      throw new FolderMoveRefusedError("This mail server doesn't keep folders inside other folders.");
    }
    const leaf = path.slice(path.lastIndexOf(delimiter) + delimiter.length);
    const within = (candidate: string, root: string | undefined) =>
      root !== undefined && (candidate === root || candidate.startsWith(`${root}${delimiter}`));
    const trash = this.rolePath('trash', folders);
    if (trash !== undefined && within(path, trash)) {
      throw new FolderMoveRefusedError(`"${path}" is in the trash, so it can't be moved.`);
    }
    let target: string;
    if (!destination) {
      // The top level of a server that keeps folders under a prefix such as "INBOX." is that prefix.
      target = `${prefix ?? ''}${leaf}`;
    } else {
      const listedPath = (value: string) =>
        findMailboxPath(folders.selectablePaths, value) ?? findMailboxPath(folders.listedPaths, value);
      const parentPath =
        listedPath(destination) ??
        listedPath(withNamespacePrefix(destination, prefix)) ??
        (isFolderRoleName(destination) ? this.rolePath(destination.toLowerCase() as FolderRole, folders) : undefined);
      if (parentPath === undefined) throw new FolderNotFoundError(destination);
      if (within(parentPath, path)) throw folderMovedIntoItself(path, parentPath);
      if (within(parentPath, trash)) {
        throw new FolderMoveRefusedError(
          parentPath === trash
            ? `"${parentPath}" is the trash folder, so a folder can't be moved into it.`
            : `"${parentPath}" is in the trash, so a folder can't be moved into it.`,
        );
      }
      if (holdsNoFolders(folders, parentPath)) throw noFoldersInside(parentPath);
      // imapflow adds the personal prefix to every path but INBOX, so INBOX only holds folders when the prefix
      // starts with it. Folders other users or the organization share live under their own prefixes.
      const inboxParent = parentPath.toUpperCase() === 'INBOX' && /^inbox/i.test(prefix ?? '');
      if ((prefix && !parentPath.startsWith(prefix) && !inboxParent) || found.inForeignNamespace(parentPath)) {
        throw new FolderMoveRefusedError(
          `"${parentPath}" is outside this account's own folders, so Fluxmail can't move a folder into it.`,
        );
      }
      target = `${parentPath}${delimiter}${leaf}`;
    }
    return this.renameMailboxTo(found, target, true);
  }

  /**
   * The mailbox a rename or move names, by its path, which is also its ID, or by a role word, after the checks
   * both share: it exists, no account setting relies on it or on a folder inside it, it isn't a system folder,
   * and it is one of the account's own folders.
   */
  private async mailboxToChange(folder: string, move: boolean) {
    const Refused = move ? FolderMoveRefusedError : FolderRenameRefusedError;
    const systemFolder = move ? systemFolderNotMovable : systemFolderNotRenamable;
    const verb = move ? 'move' : 'rename';
    const requested = folder.trim();
    if (!requested) throw new FolderNameError('The folder name is empty.');
    const folders = await this.refreshFolders();
    const client = await this.client();
    const prefix = client.namespace?.prefix;
    // The folder is named the way delete_folder names one: by path, which is also its ID, or by a role word.
    const listedPath = (value: string) =>
      findMailboxPath(folders.selectablePaths, value) ?? findMailboxPath(folders.listedPaths, value);
    const path =
      listedPath(requested) ??
      listedPath(withNamespacePrefix(requested, prefix)) ??
      (isFolderRoleName(requested) ? this.rolePath(requested.toLowerCase() as FolderRole, folders) : undefined);
    if (path === undefined && isFolderRoleName(requested)) throw systemFolder(requested);
    const entry = path === undefined ? undefined : folders.listing.find((candidate) => candidate.path === path);
    if (path === undefined || !entry) throw new FolderNotFoundError(requested);
    const listed = folders.folders.find((candidate) => candidate.id === path);
    const previous: Folder = listed ?? { id: path, name: path };
    const delimiter = entry.delimiter || folders.delimiter;
    const inside = (candidate: string) => Boolean(delimiter) && candidate.startsWith(`${path}${delimiter}`);
    // A renamed folder takes its subfolders' paths with it, so a setting that names one of them breaks too.
    const overrides = this.options.credentials.folderOverrides ?? {};
    const roles = Object.keys(overrides) as Array<keyof typeof overrides>;
    const overrideOf = (matches: (target: string) => boolean) =>
      roles.find((role) => overrides[role] !== undefined && matches(overrides[role]));
    const ownRole =
      overrideOf((target) => samePath(target, path)) ?? (listed?.roleSource === 'user' ? listed.role : undefined);
    // Overrides match folder names without regard to case, as samePath does.
    const root = `${path}${delimiter ?? ''}`;
    const heldRole =
      ownRole ??
      overrideOf(
        (target) => Boolean(delimiter) && target.length > root.length && samePath(target.slice(0, root.length), root),
      );
    if (heldRole) {
      throw new Refused(
        `"${path}" ${ownRole ? 'is set as' : 'holds'} this account's ${heldRole} folder, so ${move ? 'moving' : 'renaming'} it would break that setting. Choose another ${heldRole} folder for the account first.`,
      );
    }
    // A special-use flag, reported or guessed from a localized name, marks a folder mail apps use for a role.
    if (/^inbox$/i.test(path) || listed?.role || entry.specialUse) throw systemFolder(path);
    // imapflow adds the namespace prefix to every path it sends, so a folder outside the personal namespace, such
    // as a shared one, would be renamed under another name.
    // A server with no personal prefix still keeps other users' and shared folders under prefixes of their own.
    const foreign = [...(client.namespaces?.other || []), ...(client.namespaces?.shared || [])]
      .map((namespace) => namespace.prefix)
      .filter((value): value is string => Boolean(value));
    const inForeignNamespace = (candidate: string) => foreign.some((value) => candidate.startsWith(value));
    if ((prefix && !path.startsWith(prefix)) || inForeignNamespace(path)) {
      throw new Refused(`"${path}" is outside this account's own folders, so Fluxmail can't ${verb} it.`);
    }
    return { folders, client, prefix, path, previous, delimiter: delimiter || undefined, inside, inForeignNamespace };
  }

  /** Sends RENAME for a mailbox mailboxToChange found, and brings the folder list, locations and subscriptions along. */
  private async renameMailboxTo(
    found: Awaited<ReturnType<ImapProvider['mailboxToChange']>>,
    target: string,
    move: boolean,
  ): Promise<RenamedFolder> {
    if (target === found.path) return { folder: found.previous, previous: found.previous };
    try {
      return await this.renameListedMailbox(found, target, move);
    } finally {
      noteFolderChange(this.options.accountId);
    }
  }

  private async renameListedMailbox(
    found: Awaited<ReturnType<ImapProvider['mailboxToChange']>>,
    target: string,
    move: boolean,
  ): Promise<RenamedFolder> {
    const { folders, client, path, previous, delimiter, inside } = found;
    if (isFolderRoleName(target)) {
      throw move
        ? movedFolderTakesRole(target)
        : new FolderNameError(`"${target}" is a system folder. Choose another name.`);
    }
    // A name that the next listing would read as a role folder, such as a localized trash name, is refused too.
    const conflict = newFolderRoleConflict(folders, [target], this.options.credentials.folderOverrides);
    if (conflict) throw new FolderNameError(conflict);
    // A name that differs from this folder's only in case is this folder, not another one.
    const taken = this.listedMailbox(folders, target);
    if (taken && taken !== path) throw (move ? folderAlreadyThere : folderNameTaken)(taken);

    const moved = folders.listing.filter((candidate) => candidate.path === path || inside(candidate.path));
    let renamedTo = target;
    let failure: EmailError | undefined;
    try {
      const result = await client.mailboxRename(path, target);
      // imapflow sends nothing, and reports nothing, on a connection that is no longer signed in.
      if (result) renamedTo = result.newPath ?? target;
      else failure = connectionClosed();
    } catch (error) {
      // Only a NO or BAD reply refuses the rename; anything else, such as a dropped connection, is mapped as usual.
      failure =
        error instanceof EmailError
          ? error
          : (error as { responseStatus?: string } | undefined)?.responseStatus
            ? renameRefusal(error, path, target, move)
            : mapImapError(error, 'folders');
    }
    // The listing no longer matches the server whether or not the rename went through. Listing again keeps
    // folder roles available to reads running at the same time.
    let relisted: ResolvedFolders | undefined;
    try {
      relisted = await this.refreshFolders();
    } catch {
      this.resolved = undefined;
    }
    if (failure) {
      // A connection can drop after the server renamed the folder and before its reply arrived. A folder that is
      // gone from its old path and listed at the new one was renamed.
      const applied =
        relisted !== undefined && !relisted.listedPaths.includes(path) && relisted.listedPaths.includes(target);
      if (!applied) throw failure;
    }
    // A server can answer OK and put the folder somewhere else, or nowhere. Without the folder at its new path,
    // nothing else follows it there.
    if (relisted && this.listedMailbox(relisted, renamedTo) === undefined) {
      // Not a refusal: the mailbox may have changed. The message is Fluxmail's own, so it reaches the caller.
      throw new FolderNameError(
        `The mail server answered that it ${move ? 'moved' : 'renamed'} "${path}", but lists no folder at "${renamedTo}". The folder may now be somewhere else${move ? ', since some servers only rename a folder within its parent' : ''}. List the folders to find it, and list its messages again for their IDs.`,
      );
    }
    // The stored message locations follow the folder, so message IDs from before the rename keep working. A
    // failure here only means those messages are listed under new IDs.
    try {
      await this.options.store.renameMailbox?.(path, renamedTo, delimiter || undefined);
    } catch {
      // Ignored: the rename is done, and stale locations are dropped when their folder is next opened.
    }
    // Many servers leave subscriptions on the old names, which some mail apps show as folders that can't be opened
    // while hiding the renamed ones. The rename is already done, so a refusal here changes nothing.
    for (const item of moved) {
      if (!item.subscribed) continue;
      try {
        // A dropped connection was replaced when the folders were listed again.
        const current = await this.client();
        await current.mailboxUnsubscribe(item.path);
        await current.mailboxSubscribe(`${renamedTo}${item.path.slice(path.length)}`);
      } catch {
        // Ignored: subscriptions only decide which folders mail apps show.
      }
    }
    // The rename is done. If the folders can't be listed again, the new path still names the folder.
    let after = relisted;
    if (!after) {
      try {
        after = await this.refreshFolders();
      } catch {
        return { folder: { id: renamedTo, name: renamedTo }, previous };
      }
    }
    const listedNow = this.listedMailbox(after, renamedTo) ?? renamedTo;
    const renamed = after.folders.find((candidate) => candidate.id === listedNow) ?? { id: listedNow, name: listedNow };
    return { folder: renamed, previous };
  }

  async listLabels(): Promise<Label[]> {
    throw new EmailError('unsupported_capability', 'IMAP accounts do not support labels');
  }

  private rolePath(role: FolderRole, folders: ResolvedFolders): string | undefined {
    // A requested name such as "constructor" must not read an inherited property as a role path.
    return Object.hasOwn(folders.paths, role) ? folders.paths[role] : undefined;
  }

  private allMailPaths(folders: ResolvedFolders): string[] {
    if (folders.paths.all) return [folders.paths.all];
    return folders.allMailPaths;
  }

  private requireRole(role: 'drafts' | 'sent' | 'trash' | 'archive'): string {
    const path = this.resolved?.paths[role];
    if (path) return path;
    throw new EmailError(
      'unsupported_capability',
      `This account has no resolved ${role} folder. Run "fluxmail accounts configure ${this.options.accountId} --${role}-folder <path>".`,
    );
  }

  /**
   * Opens a folder to act on stored UIDs. When the connection already had it
   * open, a NOOP first collects what other sessions changed since, such as a
   * draft another mail app deleted, because the server reports those changes
   * only between commands. A folder the server no longer has, such as one
   * another mail app renamed or deleted, fails as not_found.
   */
  private async withCurrentMailbox<T>(
    path: string,
    fn: (client: ImapFlow, uidValidity: string) => Promise<T>,
  ): Promise<T> {
    const closes = this.closes;
    try {
      return await this.withMailbox(path, fn, undefined, true);
    } catch (error) {
      if (error instanceof EmailError && this.closes === closes && (await this.folderGone(error, path)))
        throw new StoredFolderGoneError(path, error.failure);
      throw error;
    }
  }

  /**
   * Whether the server refused to open path because it no longer has the folder. Servers that don't say so
   * with NONEXISTENT get a STATUS: imapflow then lists the folder and reports NotFound when nothing is listed.
   */
  private async folderGone(error: EmailError, path: string): Promise<boolean> {
    const failure = error.failure;
    if (failure?.phase !== 'select' || failure.reason !== 'server_no') return false;
    if (failure.responseCode === 'NONEXISTENT') return true;
    try {
      await (await this.client()).status(path, { messages: true });
      return false;
    } catch (probe) {
      return (probe as { code?: string } | undefined)?.code === 'NotFound';
    }
  }

  private async withMailbox<T>(
    path: string,
    fn: (client: ImapFlow, uidValidity: string) => Promise<T>,
    clientOverride?: ImapFlow,
    refresh = false,
    /** Whether a refused SELECT gets another try here. A caller that lists the folders and tries again passes false. */
    reselect = true,
  ): Promise<T> {
    const closes = this.closes;
    let selectAgain = false;
    for (let attempt = 0; ; attempt++) {
      const client = clientOverride ?? (await this.client());
      let lock;
      let selected = false;
      try {
        const opened = client.mailbox;
        lock = await imapStep('select', () => client.getMailboxLock(path));
        // imapflow keeps a folder open after a SELECT without UIDVALIDITY, so the lock doesn't select it again.
        if (selectAgain && client.mailbox && !client.mailbox.uidValidity)
          await imapStep('select', () => client.mailboxOpen(path));
        // imapflow skips SELECT for the folder that is already open.
        // A kept connection that was just checked has heard of them already.
        if (refresh && opened && client.mailbox === opened && !justChecked.delete(client))
          await imapStep('select', () => client.noop());
        const uidValidity = client.mailbox && client.mailbox.uidValidity?.toString();
        if (!uidValidity) {
          throw new EmailError('provider_unavailable', `Mailbox ${path} has no UIDVALIDITY`, undefined, {
            phase: 'select',
            reason: 'invalid_response',
          });
        }
        selected = true;
        await this.options.store.invalidateMailbox(path, uidValidity);
        return await fn(client, uidValidity);
      } catch (error) {
        const mapped = mapImapError(error);
        // Retry only before any mailbox work runs, and only once.
        // close() discarded this provider, so it must not open a connection.
        const retry = !selected && attempt === 0 && this.closes === closes && mapped.code === 'provider_unavailable';
        // Reconnect after a malformed reply or a dropped connection. Callers
        // supplying a client own its lifetime and may still need it after this lock.
        if (
          retry &&
          !clientOverride &&
          mapped.failure?.phase === 'select' &&
          (mapped.failure.reason === 'invalid_response' || mapped.failure.reason === 'connection_reset')
        ) {
          if (this.imap === client) this.imap = undefined;
          client.close();
          continue;
        }
        // A caller's own connection that is still usable selects the folder once more instead.
        if (
          retry &&
          clientOverride &&
          client.usable &&
          mapped.failure?.phase === 'select' &&
          mapped.failure.reason === 'invalid_response'
        ) {
          selectAgain = true;
          continue;
        }
        // The connection stays usable after a refused SELECT, so it selects again.
        // A caller's own connection may have been closed when the folder was refused.
        if (retry && reselect && client.usable && temporarySelectRefusal(mapped)) continue;
        // The failure may come from a folder that changed since the connection listed them.
        delete (client as ListingClient)[FOLDER_LISTING];
        throw mapped;
      } finally {
        lock?.release();
      }
    }
  }

  private async toMessage(
    client: ImapFlow,
    path: string,
    uidValidity: string,
    fetched: FetchMessageObject,
    options: {
      body?: boolean;
      snippet?: boolean;
      snippetDiagnostics?: SearchDiagnostic[];
      searchContextText?: string;
      searchContextDiagnostics?: SearchDiagnostic[];
      signal?: AbortSignal;
      includeHeaders?: boolean;
      draftId?: string;
      threadId?: string;
      /** The stored location, already looked up. null means none is stored. */
      existing?: ImapMessageLocation | null;
      /** Collects the location for a later batched save instead of saving it now. */
      pendingSaves?: ImapMessageLocation[];
    } = {},
  ): Promise<Message> {
    const envelope = fetched.envelope ?? {};
    const parsed = parseHeaders(fetched.headers, options.includeHeaders);
    const existing =
      options.existing === undefined
        ? await this.options.store.findByLocation(path, uidValidity, fetched.uid)
        : (options.existing ?? undefined);
    const role = this.resolved?.folders.find((folder) => folder.id === path)?.role;
    const resolvedDraftId =
      options.draftId ??
      existing?.draftId ??
      (role === 'drafts' ? locationId('draft', this.options.accountId, path, uidValidity, fetched.uid) : undefined);
    const fallback = `${path}:${uidValidity}:${fetched.uid}`;
    const location: ImapMessageLocation = {
      id: existing?.id ?? locationId('im', this.options.accountId, path, uidValidity, fetched.uid),
      accountId: this.options.accountId,
      mailboxPath: path,
      uidValidity,
      uid: fetched.uid,
      ...((parsed.messageId ?? envelope.messageId) ? { messageId: parsed.messageId ?? envelope.messageId } : {}),
      ...((parsed.inReplyTo ?? envelope.inReplyTo) ? { inReplyTo: parsed.inReplyTo ?? envelope.inReplyTo } : {}),
      ...(parsed.references.length ? { references: parsed.references } : {}),
      threadId: options.threadId ?? threadId(parsed, fallback),
      ...(resolvedDraftId ? { draftId: resolvedDraftId } : {}),
      subject: envelope.subject ?? '',
      date: isoDate(envelope.date ?? fetched.internalDate),
    };
    if (options.pendingSaves) options.pendingSaves.push(location);
    else await this.options.store.save(location);
    const flags = fetched.flags ?? new Set<string>();
    const parts = inspectStructure(fetched.bodyStructure);
    const message: Message = {
      id: location.id,
      threadId: location.threadId,
      accountId: this.options.accountId,
      ...(location.draftId ? { draftId: location.draftId } : {}),
      folder: { id: path, name: path, ...(role ? { role } : {}) },
      ...(addresses(envelope.from)[0] ? { from: addresses(envelope.from)[0] } : {}),
      to: addresses(envelope.to),
      ...(addresses(envelope.cc).length ? { cc: addresses(envelope.cc) } : {}),
      ...(addresses(envelope.bcc).length ? { bcc: addresses(envelope.bcc) } : {}),
      ...(addresses(envelope.replyTo).length ? { replyTo: addresses(envelope.replyTo) } : {}),
      subject: envelope.subject ?? '',
      date: location.date ?? new Date().toISOString(),
      flags: { read: flags.has('\\Seen'), starred: flags.has('\\Flagged'), draft: flags.has('\\Draft') },
      ...(fetched.bodyStructure ? { attachments: parts.attachments } : {}),
      ...(options.includeHeaders && parsed.selected ? { headers: parsed.selected } : {}),
    };
    if ((options.snippet || options.searchContextText) && fetched.bodyStructure) {
      try {
        const enrichment = await downloadListBody(client, fetched.uid, parts, {
          snippet: options.snippet ?? false,
          structure: fetched.bodyStructure,
          ...(options.searchContextText ? { searchContextText: options.searchContextText } : {}),
        });
        if (enrichment.snippet !== undefined) message.snippet = enrichment.snippet;
        if (enrichment.searchContext !== undefined) message.searchContext = enrichment.searchContext;
      } catch {
        options.signal?.throwIfAborted();
        if (options.snippet) options.snippetDiagnostics?.push(snippetUnavailable());
        if (options.searchContextText) {
          message.searchContext = { status: 'unavailable' };
          options.searchContextDiagnostics?.push({
            code: 'search_context_unavailable',
            severity: 'warning',
            message: 'Search context could not be loaded for a message. Message metadata is still available.',
          });
        }
      }
    }
    // A message read without its BODYSTRUCTURE has no part to take a preview from.
    if (options.snippet && !fetched.bodyStructure) options.snippetDiagnostics?.push(snippetUnavailable());
    if (options.searchContextText && !fetched.bodyStructure) {
      message.searchContext = { status: 'unavailable' };
    }
    if (options.body) {
      if (fetched.bodyStructure) {
        message.body = await downloadBody(client, fetched.uid, parts, fetched.bodyStructure);
      } else if (fetched.source) {
        const parsedSource = await PostalMime.parse(fetched.source, POSTAL_OPTIONS);
        message.body = {
          ...(parsedSource.text !== undefined ? { text: withoutTrailingLineBreaks(parsedSource.text) } : {}),
          ...(parsedSource.html !== undefined ? { html: parsedSource.html } : {}),
        };
        message.attachments = parsedSource.attachments.map((attachment, index) => ({
          id: `raw-${index}`,
          filename: attachment.filename ?? 'attachment',
          mimeType: attachment.mimeType,
          sizeBytes:
            typeof attachment.content === 'string'
              ? Buffer.byteLength(attachment.content)
              : attachment.content.byteLength,
          ...(attachment.contentId ? { contentId: attachment.contentId.replace(/^<|>$/g, '') } : {}),
          ...attachmentDisposition(attachment.disposition),
        }));
      } else {
        message.body = {};
      }
    }
    return message;
  }

  async listMessages(query: EmailQuery, page?: PageOpts): Promise<MessageSearchPage> {
    if (!page?.signal) return this.listMessagesWithClient(query, page);
    const signal = page.signal;
    const idleMs = this.options.searchConnectionIdleMs;
    for (let attempt = 0; ; attempt++) {
      const closes = this.closes;
      // The connection the last search left, on the first try only.
      const kept = attempt === 0 && idleMs !== undefined ? await this.takeIdleSearch(signal) : undefined;
      const client = kept ?? this.newClient();
      const close = () => client.close();
      signal.addEventListener('abort', close, { once: true });
      // A kept connection has answered a check, so it counts as open.
      let connected = kept !== undefined;
      // Whether the connection answered everything the call sent it.
      let settled = false;
      try {
        signal.throwIfAborted();
        if (!kept) await imapStep('connect', () => untilAborted(client.connect(), signal));
        connected = true;
        signal.throwIfAborted();
        const result = await this.listMessagesWithClient(query, page, client);
        settled = true;
        return result;
      } catch (error) {
        // A connection kept since this one started may hold the place on the server that it needs.
        const freed = !connected && this.closeIdleSearch();
        signal.throwIfAborted();
        const mapped = mapImapError(error);
        // A call the server answered with a refusal of its own, such as a folder that doesn't exist, leaves
        // the connection as good as before.
        settled = mapped.code === 'not_found' || mapped.code === 'invalid_request';
        // The search runs on its own connection. When the server drops it
        // while it opens, such as at its connection limit, connect once more.
        if (attempt > 0 || connected || !(freed || isDroppedConnection(mapped))) throw mapped;
      } finally {
        signal.removeEventListener('abort', close);
        justChecked.delete(client);
        // Only a connection that answered everything it was sent is kept. An
        // abandoned search is still running on its connection.
        const reusable =
          settled && client.usable && !signal.aborted && this.closes === closes && !abandonedSearches.has(client);
        if (reusable && idleMs !== undefined) this.keepIdleSearch(client, idleMs);
        else client.close();
      }
      await untilAborted(reconnectDelay(), signal);
    }
  }

  private async listMessagesWithClient(
    query: EmailQuery,
    page?: PageOpts,
    searchClient?: ImapFlow,
  ): Promise<MessageSearchPage> {
    const normalized = normalizeEmailQuery(query);
    if (!normalized.success) {
      throw new EmailError('invalid_request', normalized.diagnostics.map((item) => item.message).join(' '), {
        diagnostics: normalized.diagnostics,
      });
    }
    query = normalized.query;
    if (page?.includeSearchContext && !query.text) {
      throw new EmailError('invalid_request', 'includeSearchContext requires a portable text query.');
    }
    if (!query.folder) return this.listMessagesIn(await this.refreshFolders(searchClient), query, page, searchClient);
    const closes = this.closes;
    const recent = await this.recentFolders(searchClient, query.folder);
    try {
      return await this.listMessagesIn(recent.folders, query, page, searchClient);
    } catch (error) {
      // A search changes nothing, so it can run again with the folders as they are now. A caller's own
      // connection that the failure closed can't list them, so its error stands.
      // close() discarded this provider, so it must not open a connection.
      const closed = this.closes !== closes || (searchClient && !searchClient.usable);
      if (!recent.reused || !staleListing(error) || closed) throw error;
      // A folder refused on the first try was already selected twice, so this try selects it once.
      return this.listMessagesIn(await this.refreshFolders(searchClient), query, page, searchClient, false);
    }
  }

  private async listMessagesIn(
    folders: ResolvedFolders,
    query: EmailQuery,
    page: PageOpts | undefined,
    searchClient: ImapFlow | undefined,
    reselect = true,
  ): Promise<MessageSearchPage> {
    const explicit = query.folder;
    let paths: string[];
    if (explicit) {
      const rolePath = this.rolePath(explicit as FolderRole, folders);
      const listedPath = findMailboxPath(folders.selectablePaths, explicit);
      if (!rolePath && !listedPath && (explicit === 'starred' || explicit === 'all'))
        paths = this.allMailPaths(folders);
      else if (!rolePath && !listedPath) throw new EmailError('not_found', `No folder named "${explicit}"`);
      else paths = [rolePath ?? listedPath!];
    } else {
      paths = this.allMailPaths(folders);
    }
    const normalizedQuery = { ...query, ...(explicit === 'starred' ? { starred: true } : {}), folder: undefined };
    // Hash the resolved paths rather than the folder as typed, so either Unicode spelling of a name
    // continues the same pages.
    const hash = cursorHash({ query: normalizedQuery, paths });
    // A listing with no criteria but dates may read the folder's messages, so a connection that already
    // had the folder open asks the server about mail that arrived or left since.
    const refresh = toImapSearches(normalizedQuery, true, { datesFirst: true }).some((search) =>
      answeredByFetch(search, 'dates'),
    );
    const cursor = decodeCursor(page?.pageToken, hash);
    const pageSize = Math.min(Math.max(page?.pageSize ?? DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE);
    const items: Message[] = [];
    let folderIndex = cursor.folder;
    let upperUid = cursor.upperUid;
    let nextCursor: Cursor | undefined;
    let inspectedCandidates = 0;
    let foldersScanned = 0;
    // Folders this page couldn't open, and the first one's error.
    const closes = this.closes;
    let foldersSkipped = 0;
    let skipped: EmailError | undefined;
    // Messages this page's folders hold that the server gave no readable reply for.
    let unreadable = 0;
    let incompleteReason: 'scan_limit' | 'time_limit' | undefined;
    const diagnostics: SearchDiagnostic[] = [];
    const localFilter = query.hasAttachment !== undefined || query.after !== undefined || query.before !== undefined;

    searchFolders: for (; folderIndex < paths.length; folderIndex++, upperUid = undefined) {
      page?.signal?.throwIfAborted();
      if (page?.softDeadlineAt !== undefined && Date.now() >= page.softDeadlineAt) {
        nextCursor = folderIndex === cursor.folder ? cursor : { v: 3, hash, folder: folderIndex };
        incompleteReason = 'time_limit';
        break;
      }
      // A page with a soft deadline searches folders until the deadline, so a mailbox with many
      // folders still reaches the later ones. Without a deadline, a page stops after ten folders.
      if (page?.softDeadlineAt === undefined && foldersScanned + foldersSkipped >= MAX_FOLDERS_WITHOUT_DEADLINE) {
        nextCursor = { v: 3, hash, folder: folderIndex };
        incompleteReason = 'scan_limit';
        break;
      }
      const path = paths[folderIndex]!;
      try {
        await this.withMailbox(
          path,
          async (client, uidValidity) => {
            if (
              folderIndex === cursor.folder &&
              ((cursor.mailbox && cursor.mailbox !== path) ||
                (cursor.uidValidity && cursor.uidValidity !== uidValidity))
            ) {
              throw new EmailError('invalid_request', 'The mailbox changed after this IMAP page token was issued.');
            }
            // Set when the folder is searched in UID ranges, so its next page starts at this page's pace.
            let span: number | undefined;
            let unreadableHere = 0;
            const resumeAt = (uid: number): Cursor => ({
              v: 3,
              hash,
              folder: folderIndex,
              upperUid: uid,
              mailbox: path,
              uidValidity,
              ...(span !== undefined ? { span } : {}),
            });
            const gmailRaw = client.capabilities.has('X-GM-EXT-1');
            const mailbox = client.mailbox || undefined;
            const firstSpan = query.text ? SEARCH_WINDOW_TEXT_UIDS : SEARCH_WINDOW_UIDS;
            // Gmail indexes its search. Other servers may read every message, so a
            // large folder is searched in UID ranges that each finish quickly.
            const windowed =
              page?.softDeadlineAt !== undefined &&
              !gmailRaw &&
              typeof mailbox?.uidNext === 'number' &&
              mailbox.exists > firstSpan;
            // Gmail's search is indexed and complete. Elsewhere a listing with no criteria reads the folder's
            // messages instead of searching, since a server's search can disagree with what the folder holds. One
            // searched in ranges, or in a small folder, also reads their arrival dates, since some servers take as
            // long to search a few messages as the whole folder. The server then searches any other criteria only
            // in the messages from those dates.
            const byFetch: FetchAnswers = gmailRaw
              ? 'none'
              : windowed || (mailbox?.exists ?? Infinity) <= SEARCH_WINDOW_UIDS
                ? 'dates'
                : 'unfiltered';
            const searches = toImapSearches(normalizedQuery, gmailRaw, { datesFirst: byFetch === 'dates' });
            // A slow server-side search can outlast the caller's hard deadline, and a
            // server that sends nothing while it searches can outlast the connection.
            // A search in UID ranges stops at the soft deadline. A search of a whole
            // folder does once this page has finished a folder, and returns what the
            // page has. The dedicated search connection is closed afterwards.
            const searchDeadlineAt = searchClient && foldersScanned > 0 ? page?.softDeadlineAt : undefined;
            // Fetch candidates in batches with one UID FETCH each, and look up and save
            // their stored locations once per batch, instead of a round trip per message.
            let msPerCandidate: number | undefined;
            const pendingSaves: ImapMessageLocation[] = [];
            // Search context reads each message, so check the deadline per message for it.
            // Otherwise only a new batch costs a round trip. Previews are read once the
            // candidates given are.
            const perMessageReads = Boolean(page?.includeSearchContext && query.text);
            /**
             * Read candidates, newest first, into the page. Returns true once the page has set
             * where the next one starts: it is full, out of time or at the scan limit. nextUpper is
             * where the next page starts if the page reaches the scan limit at the last candidate.
             */
            const readCandidates = async (candidates: number[], nextUpper?: number): Promise<boolean> => {
              const uids = candidates.filter((uid) => upperUid === undefined || uid <= upperUid);
              let batch = new Map<number, FetchMessageObject>();
              let batchUnreadable = new Set<number>();
              let batchWithoutStructure = new Set<number>();
              let stored: Map<number, ImapMessageLocation | null> | undefined;
              let batchEnd = 0;
              const previews: { message: Message; fetched: FetchMessageObject }[] = [];
              candidates: for (let index = 0; index < uids.length; index++) {
                const uid = uids[index]!;
                page?.signal?.throwIfAborted();
                // A page reads at least one candidate, so a search that used up the
                // soft deadline still moves the next page forward.
                if (
                  (index >= batchEnd || perMessageReads) &&
                  (index > 0 || items.length > 0) &&
                  page?.softDeadlineAt !== undefined &&
                  Date.now() >= page.softDeadlineAt
                ) {
                  nextCursor = resumeAt(uid);
                  incompleteReason = 'time_limit';
                  break candidates;
                }
                if (inspectedCandidates >= 1_000) {
                  nextCursor = resumeAt(uid);
                  incompleteReason = 'scan_limit';
                  break candidates;
                }
                if (index >= batchEnd) {
                  // Without local filters every fetched message joins the page, so fetch
                  // what the page still needs plus one to tell whether more remain. Past
                  // the soft deadline, the one candidate this page must read is enough.
                  const left = page?.softDeadlineAt === undefined ? Infinity : page.softDeadlineAt - Date.now();
                  const fitsInTime =
                    left === Infinity
                      ? Infinity
                      : msPerCandidate === undefined
                        ? DEADLINE_FIRST_FETCH_BATCH
                        : Math.max(1, Math.floor(left / msPerCandidate));
                  const needed = localFilter ? FILTERED_FETCH_BATCH : pageSize - items.length + 1;
                  const wanted = left <= 0 ? 1 : Math.min(needed, fitsInTime);
                  batchEnd = index + Math.min(wanted, 1_000 - inspectedCandidates, uids.length - index);
                  const batchUids = uids.slice(index, batchEnd);
                  const fetchStarted = Date.now();
                  const fetchedBatch = await this.fetchBatch(client, batchUids);
                  batch = fetchedBatch.messages;
                  batchUnreadable = fetchedBatch.unreadable;
                  batchWithoutStructure = fetchedBatch.withoutStructure;
                  msPerCandidate = Math.max(0, Date.now() - fetchStarted) / batchUids.length;
                  stored = await this.findStoredLocations(path, uidValidity, [...batch.keys()]);
                }
                inspectedCandidates += 1;
                const fetched = batch.get(uid);
                if (!fetched) {
                  // Counted as the page reaches it, so a page that stops earlier leaves it to the next one.
                  if (batchUnreadable.has(uid)) unreadableHere += 1;
                  continue;
                }
                const receivedAt = isoDate(fetched.internalDate ?? fetched.envelope?.date);
                if (query.after && receivedAt < `${query.after}T00:00:00.000Z`) continue;
                if (query.before && receivedAt >= `${query.before}T00:00:00.000Z`) continue;
                if (query.hasAttachment !== undefined) {
                  // Without its BODYSTRUCTURE, nothing says whether the message has an attachment.
                  if (batchWithoutStructure.has(uid)) {
                    unreadableHere += 1;
                    continue;
                  }
                  const hasAttachment = inspectStructure(fetched.bodyStructure).attachments.some(
                    (attachment) => attachment.disposition !== 'inline',
                  );
                  if (hasAttachment !== query.hasAttachment) continue;
                }
                if (items.length === pageSize) {
                  nextCursor = resumeAt(uid);
                  break candidates;
                }
                const message = await this.toMessage(client, path, uidValidity, fetched, {
                  snippet: page?.includeSnippet === true && perMessageReads,
                  snippetDiagnostics: diagnostics,
                  ...(page?.includeSearchContext && query.text
                    ? { searchContextText: query.text, searchContextDiagnostics: diagnostics }
                    : {}),
                  signal: page?.signal,
                  ...(stored ? { existing: stored.get(uid) ?? null } : {}),
                  pendingSaves,
                });
                items.push(message);
                if (page?.includeSnippet === true && !perMessageReads) previews.push({ message, fetched });
              }
              // A page that read its last candidate at the scan limit starts the next one below them.
              if (
                nextCursor === undefined &&
                inspectedCandidates >= 1_000 &&
                nextUpper !== undefined &&
                nextUpper >= 1
              ) {
                nextCursor = resumeAt(nextUpper);
                incompleteReason = 'scan_limit';
              }
              await this.addSnippets(client, previews, diagnostics, page?.signal, page?.softDeadlineAt);
              return nextCursor !== undefined;
            };
            // Search the folder, reading each search's matches as they come in.
            const searchFolder = async (): Promise<void> => {
              if (windowed && page?.softDeadlineAt !== undefined && typeof mailbox?.uidNext === 'number') {
                const resumed = folderIndex === cursor.folder ? cursor : undefined;
                // A folder this small was one search before, so its ranges may grow to cover all of
                // it. Deleted mail can leave its few messages spread over many UIDs.
                const maxSpan = mailbox.exists > SEARCH_WINDOW_UIDS ? SEARCH_WINDOW_MAX_UIDS : Infinity;
                const windows = await searchWindows(
                  client,
                  searches,
                  {
                    topUid: upperUid ?? mailbox.uidNext - 1,
                    // An open connection learns of new mail but not of its UIDs.
                    openTop: upperUid === undefined,
                    maxSpan,
                    byFetch,
                  },
                  {
                    deadlineAt: page.softDeadlineAt,
                    raceDeadline: searchClient !== undefined,
                    firstRangeMs: foldersScanned === 0 ? SEARCH_FIRST_WINDOW_MS : 0,
                  },
                  // A page that stops while reading starts the next one at this page's pace.
                  (matches, current, nextUpper) => {
                    span = current;
                    return readCandidates(matches, nextUpper);
                  },
                  resumed?.span === undefined
                    ? firstSpan
                    : Math.min(maxSpan, Math.max(SEARCH_WINDOW_MIN_UIDS, resumed.span)),
                  page.signal,
                );
                span = windows.span;
                if (windows.abandoned) {
                  // The smallest range had as long as any page gives it, so a next page would do no better.
                  if (windows.stuck && foldersScanned === 0) throw searchTimeout();
                  // The matches of the ranges before are already on the page.
                  nextCursor =
                    windows.upperUid === undefined
                      ? { v: 3, hash, folder: folderIndex, span }
                      : resumeAt(windows.upperUid);
                  incompleteReason = 'time_limit';
                } else if (windows.timedOut && windows.upperUid !== undefined) {
                  nextCursor = resumeAt(windows.upperUid);
                  incompleteReason = 'time_limit';
                }
                return;
              }
              let found: number[] | undefined;
              for (const search of searches) {
                page?.signal?.throwIfAborted();
                const narrowedSearch = narrowed(search, found);
                const matches = await searchStep(async () =>
                  searchDeadlineAt === undefined
                    ? matchingUids(client, narrowedSearch, byFetch)
                    : searchUntil(client, narrowedSearch, searchDeadlineAt, byFetch),
                );
                if (matches === undefined) {
                  nextCursor = { v: 3, hash, folder: folderIndex };
                  incompleteReason = 'time_limit';
                  return;
                }
                if (found === undefined) {
                  found = matches;
                } else {
                  const matched = new Set(matches);
                  found = found.filter((uid) => matched.has(uid));
                }
                if (!found.length) break;
              }
              await readCandidates((found ?? []).sort((a, b) => b - a));
            };
            await searchFolder();
            if (unreadableHere) {
              unreadable += unreadableHere;
              diagnostics.push(messagesUnavailable(path, unreadableHere));
            }
            await this.saveLocations(pendingSaves);
          },
          searchClient,
          refresh,
          reselect,
        );
      } catch (error) {
        // A folder the caller named fails the page. close() discarded this provider, so it must not open a
        // connection for the next folder.
        if (paths.length === 1 || !unreadableFolder(error) || this.closes !== closes) throw error;
        skipped ??= error;
        foldersSkipped += 1;
        diagnostics.push(folderUnavailable(path));
        // A search connection the failure closed ends the page, and the next page goes on from the next
        // folder on a new connection.
        if (searchClient && !searchClient.usable) {
          if (folderIndex + 1 < paths.length) {
            nextCursor = { v: 3, hash, folder: folderIndex + 1 };
            incompleteReason = 'scan_limit';
          }
          break searchFolders;
        }
        continue;
      }
      foldersScanned += 1;
      if (nextCursor) break searchFolders;
    }
    // A search that tried every folder and opened none of them has nothing to show for them. One that stopped at
    // the folder limit or its deadline goes on from the next folder.
    const noneOpened = !foldersScanned && (!page?.pageToken || cursor.noneOpened === true);
    if (skipped && noneOpened && !nextCursor) throw skipped;
    const anySkipped = foldersSkipped > 0 || unreadable > 0 || cursor.skipped === true;
    if (nextCursor && anySkipped) nextCursor = { ...nextCursor, skipped: true, ...(noneOpened ? { noneOpened } : {}) };

    const out: MessageSearchPage = {
      items,
      exhausted: !nextCursor && folderIndex >= paths.length && !anySkipped,
      ...(diagnostics.length ? { diagnostics } : {}),
      ...(localFilter ? { inspectedCandidates } : {}),
    };
    if (nextCursor) out.nextPageToken = encodeCursor(nextCursor);
    if (nextCursor && incompleteReason) {
      out.incomplete = true;
      out.incompleteReason = incompleteReason;
    }
    return out;
  }

  /**
   * Adds previews to a page's messages with one fetch per text part and encoding.
   * Past the soft deadline it stops between fetches, so the page keeps its
   * metadata and the remaining previews are reported unavailable.
   */
  private async addSnippets(
    client: ImapFlow,
    previews: { message: Message; fetched: FetchMessageObject }[],
    diagnostics: SearchDiagnostic[],
    signal: AbortSignal | undefined,
    deadlineAt: number | undefined,
  ): Promise<void> {
    const entries = previews.flatMap(({ fetched }) =>
      fetched.bodyStructure
        ? [{ uid: fetched.uid, structure: fetched.bodyStructure, parts: inspectStructure(fetched.bodyStructure) }]
        : [],
    );
    const snippets = entries.length
      ? await downloadSnippets(client, entries, deadlineAt)
      : new Map<number, string | undefined>();
    signal?.throwIfAborted();
    for (const { message, fetched } of previews) {
      // A message read without its BODYSTRUCTURE has no part to take a preview from.
      if (!fetched.bodyStructure || !snippets.has(fetched.uid)) {
        diagnostics.push(snippetUnavailable());
        continue;
      }
      const snippet = snippets.get(fetched.uid);
      if (snippet !== undefined) message.snippet = snippet;
    }
  }

  /**
   * Fetches list metadata for several UIDs with one UID FETCH. Expunged UIDs are absent. A message the
   * fetch returned nothing for is read as recoverMetadata describes. unreadable has the UIDs the folder
   * holds that couldn't be read that way either, and withoutStructure those read without a BODYSTRUCTURE.
   */
  private async fetchBatch(
    client: ImapFlow,
    uids: number[],
  ): Promise<{ messages: Map<number, FetchMessageObject>; unreadable: Set<number>; withoutStructure: Set<number> }> {
    const messages = new Map<number, FetchMessageObject>();
    const complete = { messages, unreadable: new Set<number>(), withoutStructure: new Set<number>() };
    if (!uids.length) return complete;
    return imapStep('fetch', async () => {
      for await (const message of client.fetch(uids.join(','), LIST_FETCH, { uid: true })) {
        messages.set(message.uid, message);
      }
      const missing = uids.filter((uid) => !messages.has(uid));
      if (!missing.length) return complete;
      // An expunged UID answers nothing here either, and is left out as before.
      const held = await fetchRows(client, missing, { uid: true });
      const recovered = await recoverMetadata(
        client,
        missing.filter((uid) => held.has(uid)),
        HEADER_NAMES,
      );
      for (const [uid, message] of recovered.messages) messages.set(uid, message);
      return {
        messages,
        unreadable: new Set(recovered.unreadable),
        withoutStructure: new Set(recovered.withoutStructure),
      };
    });
  }

  /** Looks up stored locations for a batch, or returns undefined when the store can only look up one at a time. */
  private async findStoredLocations(
    path: string,
    uidValidity: string,
    uids: number[],
  ): Promise<Map<number, ImapMessageLocation | null> | undefined> {
    if (!this.options.store.findByLocations) return undefined;
    const stored = new Map<number, ImapMessageLocation | null>(uids.map((uid) => [uid, null]));
    if (!uids.length) return stored;
    for (const location of await this.options.store.findByLocations(path, uidValidity, uids)) {
      if (stored.has(location.uid)) stored.set(location.uid, location);
    }
    return stored;
  }

  private async saveLocations(locations: ImapMessageLocation[]): Promise<void> {
    if (!locations.length) return;
    if (this.options.store.saveMany) {
      await this.options.store.saveMany(locations);
      return;
    }
    for (const location of locations) await this.options.store.save(location);
  }

  /**
   * Fetches a stored message in a folder opened with withCurrentMailbox.
   * Another mail app may have replaced it under a new UID, as Apple Mail does
   * when it autosaves a draft, or the folder's UIDVALIDITY may have changed.
   * The copy with the same Message-ID then keeps the stored ID and draft ID,
   * which the caller saves unless it saves the location itself. A message that
   * is gone loses its stored location, and the result is undefined. Every ID
   * whose location this removes is added to removed. With changed, the stored
   * UID just failed a read, and a copy at another UID is preferred: a copy
   * marked \Deleted may still answer a FETCH until it is expunged.
   */
  private async fetchCurrent<T>(
    client: ImapFlow,
    location: ImapMessageLocation,
    uidValidity: string,
    fetch: (uid: number) => Promise<T | false | undefined>,
    { save = true, removed, changed = false }: { save?: boolean; removed?: Set<string>; changed?: boolean } = {},
  ): Promise<{ location: ImapMessageLocation; fetched: T } | undefined> {
    const sameValidity = uidValidity === location.uidValidity;
    if (sameValidity && !changed) {
      const fetched = await imapStep('fetch', () => fetch(location.uid));
      if (fetched) return { location, fetched };
    }
    const uid =
      (await this.replacementUid(client, location, uidValidity, changed ? location.uid : undefined)) ??
      (changed && sameValidity ? location.uid : undefined);
    const fetched = uid === undefined ? undefined : await imapStep('fetch', () => fetch(uid));
    if (uid === undefined || !fetched) {
      await this.options.store.remove(location.id);
      removed?.add(location.id);
      return undefined;
    }
    const occupant = await this.options.store.findByLocation(location.mailboxPath, uidValidity, uid);
    if (occupant && occupant.id !== location.id) {
      await this.options.store.remove(occupant.id);
      removed?.add(occupant.id);
    }
    const current = { ...location, uidValidity, uid };
    if (save) await this.options.store.save(current);
    return { location: current, fetched };
  }

  /**
   * The UID of the copy with the stored message's Message-ID, preferring one
   * no other stored location names. Only a draft takes over a copy stored
   * under another ID: a draft another mail app saved again may already have
   * been listed, while elsewhere that copy is more likely a second, separate
   * copy of the message. A copy at avoid is used only when no other copy is free.
   */
  private async replacementUid(
    client: ImapFlow,
    location: ImapMessageLocation,
    uidValidity: string,
    avoid?: number,
  ): Promise<number | undefined> {
    const messageId = location.messageId;
    if (!messageId) return undefined;
    const found = await imapStep('search', () => client.search({ header: { 'Message-ID': messageId } }, { uid: true }));
    if (!found || !found.length) return undefined;
    const newest = [...found].sort((a, b) => b - a);
    const stored = this.options.store.findByLocations
      ? await this.options.store.findByLocations(location.mailboxPath, uidValidity, newest)
      : (
          await Promise.all(
            newest.map((uid) => this.options.store.findByLocation(location.mailboxPath, uidValidity, uid)),
          )
        ).filter((row): row is ImapMessageLocation => row !== undefined);
    const taken = new Set(stored.filter((row) => row.id !== location.id).map((row) => row.uid));
    const free = newest.filter((uid) => !taken.has(uid));
    return free.find((uid) => uid !== avoid) ?? free[0] ?? (location.draftId ? newest[0] : undefined);
  }

  /** Where a stored message is in the open folder now, or undefined once it is gone. */
  private async currentLocation(
    client: ImapFlow,
    location: ImapMessageLocation,
    uidValidity: string,
  ): Promise<ImapMessageLocation | undefined> {
    const current = await this.fetchCurrent(client, location, uidValidity, (uid) =>
      client.fetchOne(uid, { uid: true }, { uid: true }),
    );
    return current?.location;
  }

  /** Stored messages as they are in the open folder now, leaving out ones that are gone. */
  private async currentLocations(
    client: ImapFlow,
    locations: ImapMessageLocation[],
    uidValidity: string,
  ): Promise<ImapMessageLocation[]> {
    const listed = locations.filter((location) => location.uidValidity === uidValidity);
    const present = new Set(
      listed.length
        ? (await imapStep('search', () =>
            client.search({ uid: listed.map((location) => location.uid).join(',') }, { uid: true }),
          )) || []
        : [],
    );
    const current: ImapMessageLocation[] = [];
    for (const location of locations) {
      if (location.uidValidity === uidValidity && present.has(location.uid)) {
        current.push(location);
        continue;
      }
      const moved = await this.currentLocation(client, location, uidValidity);
      if (moved) current.push(moved);
    }
    return current;
  }

  private async fetchLocation(
    location: ImapMessageLocation,
    body: boolean,
    includeHeaders = false,
    removed?: Set<string>,
  ): Promise<Message> {
    return this.withCurrentMailbox(location.mailboxPath, async (client, uidValidity) => {
      const message = await this.readCurrent(
        client,
        location,
        uidValidity,
        (uid) => fetchMetadata(client, uid, includeHeaders ? true : HEADER_NAMES),
        async ({ location: current, fetched }) => {
          // A reply with only flags, as for a message being expunged, is not the message.
          if (!fetched.envelope) throw changedMidReadError();
          if (body && !fetched.bodyStructure) {
            const source = await client.fetchOne(current.uid, { source: true }, { uid: true });
            if (source && source.source) fetched.source = source.source;
            else if (await isGone(client, current.uid)) throw changedMidReadError();
          }
          return this.toMessage(client, current.mailboxPath, uidValidity, fetched, {
            body,
            includeHeaders,
            existing: current,
            threadId: current.threadId,
            ...(current.draftId ? { draftId: current.draftId } : {}),
          });
        },
        // toMessage saves the location.
        { save: false, removed },
      );
      if (!message) throw new EmailError('not_found', `No message with id "${location.id}"`);
      return message;
    });
  }

  /**
   * Fetches a stored message with fetchCurrent, then reads it with read.
   * Another mail app may replace the message after it was fetched, as Apple
   * Mail does when it autosaves an open draft, and the read then fails with
   * changedMidReadError. Each retry reads the copy that replaced it. The result
   * is undefined once the message is gone.
   */
  private async readCurrent<T, R>(
    client: ImapFlow,
    location: ImapMessageLocation,
    uidValidity: string,
    fetch: (uid: number) => Promise<T | false | undefined>,
    read: (current: { location: ImapMessageLocation; fetched: T }) => Promise<R>,
    options?: { save?: boolean; removed?: Set<string> },
  ): Promise<R | undefined> {
    let stored = location;
    for (let attempt = 1; ; attempt++) {
      const current = await this.fetchCurrent(client, stored, uidValidity, fetch, {
        ...options,
        changed: attempt > 1,
      });
      if (!current) return undefined;
      try {
        return await read(current);
      } catch (error) {
        if (!isChangedMidRead(error) || attempt >= CHANGED_MID_READ_ATTEMPTS) throw error;
        stored = current.location;
      }
    }
  }

  async getMessage(id: string, options?: GetMessageOpts): Promise<Message> {
    return this.fetchMessage(id, true, options?.includeHeaders ?? false);
  }

  private async fetchMessage(id: string, body: boolean, includeHeaders: boolean): Promise<Message> {
    const location = await this.options.store.findById(id);
    if (!location) throw new EmailError('not_found', `No message with id "${id}"`);
    return this.fetchLocation(location, body, includeHeaders);
  }

  async getThread(id: string, opts?: ThreadOpts): Promise<Thread> {
    const stored = await this.options.store.listByThreadId(id);
    if (!stored.length) throw new EmailError('not_found', `No thread with id "${id}"`);
    const byId = new Map<string, Message>();
    // A draft another mail app saved again takes over the location of its new
    // copy if Drafts was listed first, which removes that copy's stored ID.
    const removed = new Set<string>();
    const closes = this.closes;
    // Folders that couldn't be opened, whose messages the thread leaves out, and the first one's error. A later
    // page fails instead unless the first page was incomplete, so its offsets count the same messages.
    const skipUnreadable = !opts?.storedOnly || opts.skipUnreadable === true;
    const unreadablePaths = new Set<string>();
    let unreadable: EmailError | undefined;
    const leaveOut = (path: string, error: EmailError) => {
      unreadable ??= error;
      unreadablePaths.add(path);
    };
    // A message the server gave no readable reply for, which the thread leaves out as it does those folders.
    let unreadableMessage: EmailError | undefined;
    // One at a time, as the mailbox lock would run them anyway.
    const fetchAll = async (locations: ImapMessageLocation[]) => {
      for (const location of locations) {
        if (byId.has(location.id) || removed.has(location.id) || unreadablePaths.has(location.mailboxPath)) continue;
        try {
          const message = await this.fetchLocation(location, true, false, removed);
          byId.set(message.id, message);
        } catch (error) {
          // A folder another mail app removed is left out like one that can't be opened, so the thread says it's
          // incomplete and its other messages there aren't tried again.
          if (
            skipUnreadable &&
            (unreadableFolder(error) || error instanceof StoredFolderGoneError) &&
            this.closes === closes
          ) {
            leaveOut(location.mailboxPath, error);
            continue;
          }
          if (skipUnreadable && error instanceof UnreadableMessageError) {
            unreadableMessage ??= error;
            continue;
          }
          // A message another mail app deleted is left out. A removed folder fails a page that can't leave it out.
          if (!(error instanceof EmailError) || error.code !== 'not_found' || error instanceof StoredFolderGoneError)
            throw error;
        }
      }
    };
    // Fetching the stored messages first moves one another mail app saved
    // again to its new UID, so the search below finds it stored instead of
    // storing it again under a new ID.
    await fetchAll(stored);
    let locations = await this.options.store.listByThreadId(id);
    let incomplete = false;
    let searchStalled = false;
    let joined = new Map<string, string | undefined>();
    if (!opts?.storedOnly) {
      ({
        incomplete,
        stalled: searchStalled,
        joined,
      } = await this.searchThreadFolders(id, locations, opts?.searchDeadlineAt, unreadablePaths, leaveOut));
      locations = await this.options.store.listByThreadId(id);
    }
    try {
      await fetchAll(locations);
    } catch (error) {
      // Replies the search found are read on a new connection, which a server still working on the search it
      // didn't answer may not serve either. The thread then has the messages read so far, and the ones it couldn't
      // read leave it again, so later pages, which read the stored thread, count the same messages.
      if (
        !searchStalled ||
        !(error instanceof EmailError) ||
        error.code !== 'provider_unavailable' ||
        this.closes !== closes
      )
        throw error;
      incomplete = true;
      for (const [messageId, previousThreadId] of joined) {
        if (byId.has(messageId)) continue;
        if (previousThreadId === undefined) {
          await this.options.store.remove(messageId);
          continue;
        }
        const row = await this.options.store.findById(messageId);
        if (row) await this.options.store.save({ ...row, threadId: previousThreadId });
      }
    }
    const messages = [...byId.values()].filter((message) => !removed.has(message.id));
    if (!messages.length)
      throw unreadable ?? unreadableMessage ?? new EmailError('not_found', `No thread with id "${id}"`);
    messages.sort((a, b) => a.date.localeCompare(b.date));
    if (unreadablePaths.size || unreadableMessage) incomplete = true;
    return { id, subject: messages[0]?.subject ?? '', messages, ...(incomplete ? { incomplete: true as const } : {}) };
  }

  /**
   * Searches the account's folders for messages that refer to the thread's messages, and stores them in the
   * thread, until no new identifiers turn up. It is incomplete when the deadline or a search the server didn't
   * answer in time stopped it first, or a folder couldn't be opened or a message couldn't be read. It stalled when
   * a search got no answer in time. `joined` maps each message it added to the thread to the thread it was in
   * before, or to undefined when the search stored it first.
   */
  private async searchThreadFolders(
    id: string,
    stored: ImapMessageLocation[],
    deadlineAt: number | undefined,
    /** Folders that couldn't be opened, which the search leaves out. */
    unreadable: ReadonlySet<string>,
    /** Called for a folder the search can't open. */
    leaveOut: (path: string, error: EmailError) => void,
  ): Promise<{ incomplete: boolean; stalled: boolean; joined: Map<string, string | undefined> }> {
    let locations = stored;
    const joined = new Map<string, string | undefined>();
    const folders = await this.refreshFolders();
    const searched = new Set<string>();
    const closes = this.closes;
    let incomplete = false;
    let stalled = false;
    let messageLeftOut = false;
    const pastDeadline = () => {
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) incomplete = true;
      return incomplete;
    };
    // Folders that already hold the thread's messages, then the inbox, sent and archive folders, are
    // searched first, so a search that reaches its deadline has most likely found the replies.
    const likely = new Set([
      ...locations.map((location) => location.mailboxPath),
      folders.paths.inbox,
      folders.paths.sent,
      folders.paths.archive,
    ]);
    const threadPaths = folders.selectablePaths.filter((value) => value !== folders.paths.all);
    const searchPaths = [
      ...threadPaths.filter((path) => likely.has(path)),
      ...threadPaths.filter((path) => !likely.has(path)),
    ];
    search: while (true) {
      const identifiers = new Set(
        locations
          .flatMap((location) => [location.messageId, location.inReplyTo, ...(location.references ?? [])])
          .filter(Boolean) as string[],
      );
      const pending = [...identifiers].filter((identifier) => !searched.has(identifier));
      if (!pending.length) break;
      pending.forEach((identifier) => searched.add(identifier));
      for (const path of searchPaths) {
        if (pastDeadline()) break search;
        if (unreadable.has(path)) continue;
        // The deadline is also checked between searches and fetches in a folder, though one search of a large
        // folder can still run past it.
        try {
          await this.withMailbox(path, async (client, uidValidity) => {
            const uids = new Set<number>();
            for (let start = 0; start < pending.length; start += THREAD_SEARCH_BATCH) {
              if (start > 0 && pastDeadline()) break;
              const found = await searchStep(() =>
                client.search(
                  {
                    or: pending
                      .slice(start, start + THREAD_SEARCH_BATCH)
                      .flatMap((identifier) => HEADER_NAMES.map((name) => ({ header: { [name]: identifier } }))),
                  },
                  { uid: true },
                ),
              );
              for (const uid of found || []) uids.add(uid);
            }
            for (const uid of uids) {
              if (pastDeadline()) return;
              const existing = await this.options.store.findByLocation(path, uidValidity, uid);
              if (existing) {
                if (existing.threadId !== id) {
                  if (!joined.has(existing.id)) joined.set(existing.id, existing.threadId);
                  await this.options.store.save({ ...existing, threadId: id });
                }
                continue;
              }
              // A message that can't be read stays out of the thread, which is then incomplete.
              const fetched = await fetchMetadata(client, uid, HEADER_NAMES).catch((error: unknown) => {
                if (!(error instanceof UnreadableMessageError)) throw error;
                messageLeftOut = true;
                return undefined;
              });
              if (!fetched) continue;
              const message = await this.toMessage(client, path, uidValidity, fetched, { threadId: id });
              if (!joined.has(message.id)) joined.set(message.id, undefined);
            }
          });
        } catch (error) {
          if (this.closes !== closes) throw error;
          // A server that didn't answer a search in time may still be working on it, and may not answer another
          // search or another connection until it finishes, so the search ends here as it does at the deadline.
          if (searchTimedOut(error)) {
            incomplete = true;
            stalled = true;
            break search;
          }
          if (!unreadableFolder(error)) throw error;
          leaveOut(path, error);
        }
        if (incomplete) break search;
      }
      // The search can replace stale locations as well as add new ones, so
      // the next pass starts from what is stored now.
      locations = await this.options.store.listByThreadId(id);
    }
    return { incomplete: incomplete || messageLeftOut || unreadable.size > 0, stalled, joined };
  }

  private async threadingFor(input: DraftInput): Promise<{ input: DraftInput; headers?: ThreadingHeaders }> {
    if (!input.replyToMessageId) return { input };
    const original = await this.fetchMessage(input.replyToMessageId, false, true);
    const header = (name: string) =>
      Object.entries(original.headers ?? {}).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
    const messageId = header('Message-ID');
    const oldReferences = header('References');
    const references = [oldReferences, messageId].filter(Boolean).join(' ');
    return {
      input: { ...input, subject: input.subject ?? replySubject(original.subject), replyToMessageId: undefined },
      headers: {
        ...(messageId ? { inReplyTo: messageId } : {}),
        ...(references ? { references } : {}),
      },
    };
  }

  private async compose(input: DraftInput, existingThreading?: ThreadingHeaders): Promise<Buffer> {
    const resolved = input.replyToMessageId ? await this.threadingFor(input) : { input, headers: existingThreading };
    return composeMessage(resolved.input, this.sender(resolved.input.from), resolved.headers);
  }

  /** The From address and name a message from this sender carries. */
  private sender(from?: string): EmailAddress {
    return from
      ? (this.options.resolveSender?.(from) ?? { email: from })
      : { ...(this.options.displayName ? { name: this.options.displayName } : {}), email: this.options.email };
  }

  async senderName(from?: string): Promise<string | undefined> {
    return this.sender(from).name;
  }

  private async appendedLocation(
    path: string,
    result: false | { uid?: number; uidValidity?: bigint },
    messageId: string | undefined,
    kind: string,
  ): Promise<{ uid: number; uidValidity: string }> {
    if (result && result.uid && result.uidValidity) {
      return { uid: result.uid, uidValidity: result.uidValidity.toString() };
    }
    if (messageId) {
      const found = await this.withMailbox(path, async (client, uidValidity) => {
        const matches = await client.search({ header: { 'Message-ID': messageId } }, { uid: true });
        const uid = Math.max(...(matches || []));
        return Number.isFinite(uid) ? { uid, uidValidity } : undefined;
      });
      if (found) return found;
    }
    throw new EmailError('provider_unavailable', `The IMAP server did not return or expose an ID for the ${kind}`);
  }

  /** Saves a draft to the Drafts folder and stores its location. */
  private async appendDraft(raw: Buffer, draftId: string, existingId?: string): Promise<ImapMessageLocation> {
    await this.refreshFolders();
    const path = this.requireRole('drafts');
    const parsed = await PostalMime.parse(raw, POSTAL_OPTIONS);
    const client = await this.client();
    let result: Awaited<ReturnType<ImapFlow['append']>>;
    try {
      result = await client.append(path, raw, ['\\Draft']);
    } catch (error) {
      throw mapImapError(error);
    }
    const appended = await this.appendedLocation(path, result, parsed.messageId, 'saved draft');
    const location: ImapMessageLocation = {
      id: existingId ?? locationId('im', this.options.accountId, path, appended.uidValidity, appended.uid),
      accountId: this.options.accountId,
      mailboxPath: path,
      uidValidity: appended.uidValidity,
      uid: appended.uid,
      ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
      ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo } : {}),
      ...(parsed.references ? { references: parsed.references.match(/<[^>]+>/g) ?? [] } : {}),
      threadId: threadId(
        {
          messageId: parsed.messageId,
          inReplyTo: parsed.inReplyTo,
          references: parsed.references?.match(/<[^>]+>/g) ?? [],
        },
        draftId,
      ),
      draftId,
      subject: parsed.subject ?? '',
      date: parsed.date ?? new Date().toISOString(),
    };
    await this.options.store.save(location);
    return location;
  }

  async createDraft(input: DraftInput): Promise<Message> {
    const location = await this.appendDraft(await this.compose(input), `draft_${randomBytes(9).toString('base64url')}`);
    return this.readSavedDraft(location);
  }

  /**
   * Read back a draft the server has saved, so a failed read doesn't look like a failed save. The error names the
   * saved draft, so a caller that needs only its ID, such as a scheduled send, can use it instead of saving it again.
   */
  private async readSavedDraft(location: ImapMessageLocation): Promise<Message> {
    try {
      return await this.fetchLocation(location, true);
    } catch (error) {
      if (!isEmailError(error)) throw error;
      if (error.failure?.reason === 'message_unreadable') throw new UnreadableSavedDraftError(location.draftId);
      const saved = new EmailError(
        error.code,
        error.message,
        { ...error.data, draftSaved: true, ...(location.draftId ? { draftId: location.draftId } : {}) },
        error.failure,
      );
      saved.cause = error;
      throw saved;
    }
  }

  async getDraft(draftId: string): Promise<Message> {
    const location = await this.options.store.findByDraftId(draftId);
    if (!location) throw new EmailError('not_found', `No draft with id "${draftId}"`);
    return this.fetchLocation(location, true);
  }

  async updateDraft(draftId: string, input: DraftInput): Promise<Message> {
    const location = await this.options.store.findByDraftId(draftId);
    if (!location) throw new EmailError('not_found', `No draft with id "${draftId}"`);
    const current = input.from === undefined ? await this.fetchLocation(location, true) : undefined;
    // Delete the copy that is there now, which another mail app may have replaced.
    const currentUid = current
      ? (await this.options.store.findById(location.id))?.uid
      : await this.withCurrentMailbox(
          location.mailboxPath,
          async (client, uidValidity) => (await this.currentLocation(client, location, uidValidity))?.uid,
        );
    if (currentUid === undefined) throw new EmailError('not_found', `No draft with id "${draftId}"`);
    const replacementInput =
      input.from === undefined && current?.from?.email ? { ...input, from: current.from.email } : input;
    const raw = await this.compose(replacementInput, {
      ...(location.inReplyTo ? { inReplyTo: location.inReplyTo } : {}),
      ...(location.references?.length ? { references: location.references.join(' ') } : {}),
    });
    return this.replaceDraftCopy(location, currentUid, raw);
  }

  /** Saves a new copy of a draft under the same draft ID and deletes the copy it replaces. */
  private async replaceDraftCopy(location: ImapMessageLocation, currentUid: number, raw: Buffer): Promise<Message> {
    const replacement = await this.appendDraft(raw, location.draftId!, location.id);
    // Delete the old copy before reading the new one, so a failed read leaves
    // one draft. Another mail app may have saved the old copy again since it
    // was read, and those copies share its Message-ID.
    const messageId = location.messageId;
    await this.withMailbox(location.mailboxPath, async (client) => {
      const stale = new Set([currentUid]);
      if (messageId) {
        const copies = await imapStep('search', () =>
          client.search({ header: { 'Message-ID': messageId } }, { uid: true }),
        );
        for (const uid of copies || []) stale.add(uid);
      }
      stale.delete(replacement.uid);
      await client.messageDelete([...stale].join(','), { uid: true });
    });
    return this.readSavedDraft(replacement);
  }

  /**
   * Adds a file to a saved draft. IMAP can't change a stored message, so the draft is saved again with one more
   * MIME part and the old copy is deleted. The draft keeps its ID, headers and other parts.
   */
  async addDraftAttachment(draftId: string, attachment: DraftAttachmentUpload): Promise<Message> {
    // APPEND sends the message's size first, so the new copy is built in full anyway. The file is read before the
    // folder is locked, so a stream from this provider's own connection, which holds its folder until it is read,
    // can't wait on that lock.
    const file = await readAttachmentStream(statedLengthStream(attachment.content, attachment.byteLength));
    const stored = await this.options.store.findByDraftId(draftId);
    if (!stored) throw new EmailError('not_found', `No draft with id "${draftId}"`);
    const current = await this.withCurrentMailbox(stored.mailboxPath, (client, uidValidity) =>
      this.fetchCurrent(client, stored, uidValidity, (uid) => client.fetchOne(uid, { source: true }, { uid: true })),
    );
    if (!current?.fetched.source) throw new EmailError('not_found', `No draft with id "${draftId}"`);
    const chunks: Uint8Array[] = [];
    for await (const chunk of messageWithAttachment(current.fetched.source, {
      ...attachment,
      content: bufferStream(file),
    }))
      chunks.push(chunk);
    return this.replaceDraftCopy(current.location, current.location.uid, Buffer.concat(chunks));
  }

  async deleteDraft(draftId: string): Promise<void> {
    const location = await this.options.store.findByDraftId(draftId);
    if (!location) throw new EmailError('not_found', `No draft with id "${draftId}"`);
    const deleted = await this.withCurrentMailbox(location.mailboxPath, async (client, uidValidity) => {
      const current = await this.currentLocation(client, location, uidValidity);
      // Nothing is left to delete when another mail app already deleted it,
      // and fetchCurrent has already forgotten it.
      if (current) await client.messageDelete(current.uid, { uid: true });
      return current !== undefined;
    });
    if (deleted) await this.options.store.remove(location.id);
  }

  private async deliver(raw: Buffer, envelopeRecipients: string[], envelopeFrom: string): Promise<string> {
    if (!envelopeRecipients.length) throw new EmailError('invalid_request', 'Cannot send a message with no recipients');
    try {
      this.smtp ??= this.buildSmtp();
      const info = await this.smtp.sendMail({
        envelope: { from: envelopeFrom, to: envelopeRecipients },
        raw: deliveryStream(raw),
      });
      return info.messageId || `smtp_${randomBytes(9).toString('base64url')}`;
    } catch (error) {
      throw mapImapError(error, 'smtp');
    }
  }

  private async appendSent(raw: Buffer): Promise<ImapMessageLocation | undefined> {
    if (!this.options.credentials.saveSent) return undefined;
    await this.refreshFolders();
    const path = this.resolved?.paths.sent;
    if (!path) return undefined;
    const parsed = await PostalMime.parse(raw, POSTAL_OPTIONS);
    const result = await (await this.client()).append(path, raw, ['\\Seen']);
    const appended = await this.appendedLocation(path, result, parsed.messageId, 'Sent copy');
    const headers: ParsedHeaders = {
      ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
      ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo } : {}),
      references: parsed.references?.match(/<[^>]+>/g) ?? [],
    };
    const location: ImapMessageLocation = {
      id: locationId('im', this.options.accountId, path, appended.uidValidity, appended.uid),
      accountId: this.options.accountId,
      mailboxPath: path,
      uidValidity: appended.uidValidity,
      uid: appended.uid,
      ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
      ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo } : {}),
      ...(headers.references.length ? { references: headers.references } : {}),
      threadId: threadId(headers, parsed.messageId ?? String(appended.uid)),
      subject: parsed.subject ?? '',
      date: parsed.date ?? new Date().toISOString(),
    };
    await this.options.store.save(location);
    return location;
  }

  private async moveDraftToSent(location: ImapMessageLocation): Promise<ImapMessageLocation | undefined> {
    await this.refreshFolders();
    const destination = this.resolved?.paths.sent;
    if (!destination) return undefined;
    const moved = await this.withMailbox(location.mailboxPath, (client) =>
      client.messageMove(location.uid, destination, { uid: true }),
    );
    const mappedUid = moved && moved.uidMap?.get(location.uid);
    const target =
      moved && mappedUid && moved.uidValidity
        ? { uid: mappedUid, uidValidity: moved.uidValidity.toString() }
        : await this.appendedLocation(destination, false, location.messageId, 'moved Sent copy');
    await this.withMailbox(destination, async (client, uidValidity) => {
      if (uidValidity !== target.uidValidity) {
        throw new EmailError('provider_unavailable', 'The Sent folder changed while the draft was being moved');
      }
      await client.messageFlagsRemove(target.uid, ['\\Draft'], { uid: true });
      await client.messageFlagsAdd(target.uid, ['\\Seen'], { uid: true });
    });
    const { draftId: _draftId, ...withoutDraft } = location;
    const sent = {
      ...withoutDraft,
      mailboxPath: destination,
      uidValidity: target.uidValidity,
      uid: target.uid,
    };
    await this.options.store.save(sent);
    return sent;
  }

  async send(input: DraftInput | { draftId: string }): Promise<SendResult> {
    let raw: Buffer;
    let draftLocation: ImapMessageLocation | undefined;
    let envelopeRecipients: string[];
    let envelopeFrom: string;
    if ('draftId' in input) {
      const stored = await this.options.store.findByDraftId(input.draftId);
      if (!stored) throw new EmailError('not_found', `No draft with id "${input.draftId}"`);
      const current = await this.withCurrentMailbox(stored.mailboxPath, (client, uidValidity) =>
        this.fetchCurrent(client, stored, uidValidity, (uid) => client.fetchOne(uid, { source: true }, { uid: true })),
      );
      if (!current?.fetched.source) throw new EmailError('not_found', `No draft with id "${input.draftId}"`);
      draftLocation = current.location;
      raw = current.fetched.source;
      const parsed = await PostalMime.parse(raw, POSTAL_OPTIONS);
      envelopeRecipients = [
        ...postalAddresses(parsed.to),
        ...postalAddresses(parsed.cc),
        ...postalAddresses(parsed.bcc),
      ].map((value) => value.email);
      envelopeFrom = postalAddresses(parsed.from)[0]?.email ?? this.options.email;
    } else {
      raw = await this.compose(input);
      envelopeRecipients = recipients(input);
      envelopeFrom = input.from ?? this.options.email;
    }

    const deliveryId = await this.deliver(raw, envelopeRecipients, envelopeFrom);
    const warnings: string[] = [];
    let sent: ImapMessageLocation | undefined;
    if (draftLocation && this.options.credentials.saveSent) {
      try {
        sent = await this.moveDraftToSent(draftLocation);
        if (!sent) {
          warnings.push('Message delivered, but no Sent folder is configured, so Fluxmail could not save a copy.');
          await this.withMailbox(draftLocation.mailboxPath, async (client) => {
            await client.messageDelete(draftLocation!.uid, { uid: true });
          });
          await this.options.store.remove(draftLocation.id);
        }
      } catch (error) {
        warnings.push(
          `Message delivered, but Fluxmail could not move the draft to Sent: ${mapImapError(error).message}`,
        );
      }
    } else {
      try {
        sent = await this.appendSent(raw);
        if (this.options.credentials.saveSent && !sent) {
          warnings.push('Message delivered, but no Sent folder is configured, so Fluxmail could not save a copy.');
        }
      } catch (error) {
        warnings.push(`Message delivered, but Fluxmail could not save the Sent copy: ${mapImapError(error).message}`);
      }
      if (draftLocation) {
        try {
          await this.withMailbox(draftLocation.mailboxPath, async (client) => {
            await client.messageDelete(draftLocation!.uid, { uid: true });
          });
          await this.options.store.remove(draftLocation.id);
        } catch (error) {
          warnings.push(`Message delivered, but Fluxmail could not remove the draft: ${mapImapError(error).message}`);
        }
      }
    }
    return {
      id: sent?.id ?? deliveryId,
      threadId: sent?.threadId ?? `ith_${createHash('sha256').update(deliveryId).digest('hex').slice(0, 24)}`,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  async findRepliedMessage(draftId: string): Promise<string | undefined> {
    const draft = await this.options.store.findByDraftId(draftId);
    if (!draft?.inReplyTo) return undefined;
    await this.refreshFolders();
    const own = new Set([this.resolved?.paths.sent, this.resolved?.paths.drafts]);
    // The original is stored under the thread its own headers start, which is usually the draft's too.
    for (const threadId of new Set([draft.threadId, draft.references?.[0], draft.inReplyTo])) {
      if (!threadId) continue;
      const copies = (await this.options.store.listByThreadId(threadId)).filter(
        (location) => !location.draftId && location.messageId === draft.inReplyTo,
      );
      // A message the user sent to themselves has a Sent copy too; the received copy is the one replied to.
      const original = copies.find((location) => !own.has(location.mailboxPath)) ?? copies[0];
      if (original) return original.id;
    }
    return undefined;
  }

  async markReplied(messageId: string, action: 'reply' | 'forward'): Promise<void> {
    const location = await this.options.store.findById(messageId);
    if (!location) return;
    await this.withCurrentMailbox(location.mailboxPath, async (client, uidValidity) => {
      const current = await this.currentLocation(client, location, uidValidity);
      if (current)
        await client.messageFlagsAdd(current.uid, [action === 'reply' ? '\\Answered' : '$Forwarded'], { uid: true });
    });
  }

  async modify(ids: string[], action: ModifyAction): Promise<void> {
    if (typeof action === 'object' && ('addLabels' in action || 'removeLabels' in action)) {
      throw new EmailError('unsupported_capability', 'IMAP accounts do not support labels');
    }
    const locations = await Promise.all(ids.map((id) => this.options.store.findById(id)));
    if (locations.some((location) => !location))
      throw new EmailError('not_found', 'One or more messages no longer exist');
    const flagChange = ['markRead', 'markUnread', 'star', 'unstar'].includes(action as string);
    // A flag change names no folder, so the connection's recent listing will do.
    // A move, archive or trash acts on the listing, so it is taken now.
    const closes = this.closes;
    const reused = flagChange ? (await this.recentFolders()).reused : (await this.refreshFolders(), false);
    const groups = new Map<string, ImapMessageLocation[]>();
    for (const location of locations as ImapMessageLocation[]) {
      const group = groups.get(location.mailboxPath) ?? [];
      group.push(location);
      groups.set(location.mailboxPath, group);
    }
    const trashPath = this.resolved?.paths.trash;
    if (action === 'untrash') {
      if (!trashPath) this.requireRole('trash');
      if ([...groups.keys()].some((path) => path !== trashPath)) {
        throw new EmailError('invalid_request', 'The untrash action only accepts messages that are in Trash');
      }
    }
    if (action === 'archive' && trashPath && groups.has(trashPath)) {
      throw new EmailError('invalid_request', 'Use the untrash action before archiving a message from Trash');
    }
    let requestedMoveDestination: string | undefined;
    if (typeof action === 'object' && 'move' in action) {
      const roleDestination = this.resolved ? this.rolePath(action.move as FolderRole, this.resolved) : undefined;
      requestedMoveDestination = roleDestination ?? findMailboxPath(this.resolved?.selectablePaths ?? [], action.move);
      if (!requestedMoveDestination) throw new EmailError('not_found', `No folder named "${action.move}"`);
      const sourceIsTrash = trashPath !== undefined && groups.has(trashPath);
      const destinationIsProtected =
        requestedMoveDestination === this.resolved?.paths.archive || requestedMoveDestination === trashPath;
      if (sourceIsTrash || destinationIsProtected) {
        throw new EmailError(
          'invalid_request',
          'Use the archive, trash, or untrash action when moving messages through a protected folder',
        );
      }
    }
    // Resolve the destination before opening any folder, so a missing one fails without changes.
    let destination: string | undefined;
    if (action === 'archive') destination = this.requireRole('archive');
    else if (action === 'trash') destination = this.requireRole('trash');
    else if (action === 'untrash') {
      this.requireRole('trash');
      destination = this.resolved?.paths.inbox ?? 'INBOX';
    } else if (typeof action === 'object' && 'move' in action) destination = requestedMoveDestination!;
    else if (!flagChange && action !== 'delete')
      throw new EmailError('invalid_request', `Unsupported IMAP modify action: ${String(action)}`);
    try {
      await this.modifyGroups(groups, action, destination);
    } catch (error) {
      // Listing the folders would have found a connection the server dropped and replaced it. Setting a
      // flag twice changes nothing more, so the flag change runs again on a new connection.
      // close() discarded this provider, so it must not open a connection.
      if (!reused || this.closes !== closes || !isDroppedConnection(error)) throw error;
      await this.refreshFolders();
      await this.modifyGroups(groups, action, destination);
    }
  }

  private async modifyGroups(
    groups: Map<string, ImapMessageLocation[]>,
    action: ModifyAction,
    destination: string | undefined,
  ): Promise<void> {
    let moved = false;
    for (const [path, stored] of groups) {
      try {
        if ((await this.changeGroup(path, stored, action, destination)) && destination !== undefined) moved = true;
      } catch (error) {
        // The caller tries each message again after a not_found, which only holds before any mail moved: a
        // move without UIDPLUS forgets where the moved messages went, so they would come back not found.
        if (moved && error instanceof EmailError && error.code === 'not_found')
          throw new EmailError('provider_unavailable', error.message, undefined, error.failure);
        throw error;
      }
    }
  }

  private async changeGroup(
    path: string,
    stored: ImapMessageLocation[],
    action: ModifyAction,
    destination: string | undefined,
  ): Promise<boolean> {
    return this.withCurrentMailbox(path, async (client, uidValidity) => {
      const group = await this.currentLocations(client, stored, uidValidity);
      // Nothing is left to change for messages another mail app deleted.
      if (!group.length) return false;
      const uids = group.map((location) => location.uid);
      if (action === 'markRead') await client.messageFlagsAdd(uids, ['\\Seen'], { uid: true });
      else if (action === 'markUnread') await client.messageFlagsRemove(uids, ['\\Seen'], { uid: true });
      else if (action === 'star') await client.messageFlagsAdd(uids, ['\\Flagged'], { uid: true });
      else if (action === 'unstar') await client.messageFlagsRemove(uids, ['\\Flagged'], { uid: true });
      else if (action === 'delete') {
        await client.messageDelete(uids, { uid: true });
        await Promise.all(group.map((location) => this.options.store.remove(location.id)));
      } else if (destination !== undefined) {
        if (destination === path) return false;
        const moved = await client.messageMove(uids, destination, { uid: true });
        if (moved && moved.uidMap && moved.uidValidity) {
          const uidValidity = moved.uidValidity.toString();
          await this.saveLocations(
            group.flatMap((location) => {
              const uid = moved.uidMap!.get(location.uid);
              return uid ? [{ ...location, mailboxPath: destination, uidValidity, uid }] : [];
            }),
          );
        } else {
          await Promise.all(group.map((location) => this.options.store.remove(location.id)));
        }
      }
      return true;
    });
  }

  async getAttachment(
    messageId: string,
    attachmentId: string,
    opts: GetAttachmentOpts = {},
  ): Promise<{ meta: AttachmentMeta; content: Buffer }> {
    const location = await this.options.store.findById(messageId);
    if (!location) throw new EmailError('not_found', `No message with id "${messageId}"`);
    return this.withCurrentMailbox(location.mailboxPath, async (client, uidValidity) => {
      const result = await this.readCurrent(
        client,
        location,
        uidValidity,
        (uid) => fetchStructure(client, uid),
        (current) => this.readAttachment(client, current.location.uid, current.fetched, attachmentId, opts),
      );
      if (!result) throw new EmailError('not_found', `No message with id "${messageId}"`);
      return result;
    });
  }

  async getAttachmentStream(
    messageId: string,
    attachmentId: string,
    opts: GetAttachmentStreamOpts = {},
  ): Promise<AttachmentStream> {
    opts.signal?.throwIfAborted();
    const location = await this.options.store.findById(messageId);
    if (!location) throw new EmailError('not_found', `No message with id "${messageId}"`);
    let started = false;
    let resolveOpened!: (value: AttachmentStream) => void;
    let rejectOpened!: (error: unknown) => void;
    const opened = new Promise<AttachmentStream>((resolve, reject) => {
      resolveOpened = resolve;
      rejectOpened = reject;
    });
    // The folder stays locked, and its connection busy, until the caller finishes or cancels the stream.
    const held = this.withCurrentMailbox(location.mailboxPath, async (client, uidValidity) => {
      const result = await this.readCurrent(
        client,
        location,
        uidValidity,
        (uid) => fetchStructure(client, uid),
        (current) => this.openAttachment(client, current.location.uid, current.fetched, attachmentId, opts),
      );
      if (!result) throw new EmailError('not_found', `No message with id "${messageId}"`);
      started = true;
      resolveOpened(result.stream);
      await result.finished;
    });
    held.catch((error: unknown) => {
      if (!started) rejectOpened(error);
    });
    return opened;
  }

  /**
   * Starts one attachment's download. A part the server returns as stored streams as it arrives; one Fluxmail
   * must decode itself, and a raw- part parsed from the whole message, are read first.
   */
  private async openAttachment(
    client: ImapFlow,
    uid: number,
    fetched: FetchMessageObject,
    attachmentId: string,
    opts: GetAttachmentStreamOpts,
  ): Promise<{ stream: AttachmentStream; finished: Promise<void> }> {
    const canonicalAttachmentId = attachmentId.startsWith('part:') ? attachmentId : `part:${attachmentId}`;
    const mimePart = canonicalAttachmentId.slice('part:'.length);
    const meta = inspectStructure(fetched.bodyStructure).attachments.find((item) => item.id === canonicalAttachmentId);
    const structurePart = findStructurePart(fetched.bodyStructure, mimePart);
    if (meta && isDecodedBodyStructureSize(structurePart)) assertAttachmentSize(meta.sizeBytes, opts.maxBytes);
    const buffered = async () => {
      const read = await this.readAttachment(client, uid, fetched, attachmentId, opts);
      return {
        stream: { meta: read.meta, byteLength: read.content.length, content: bufferStream(read.content) },
        finished: Promise.resolve(),
      };
    };
    // A caller that stopped while it waited for the folder doesn't start a download.
    opts.signal?.throwIfAborted();
    if (!meta) return buffered();
    const downloaded = await downloadPart(client, uid, mimePart, { uid: true }, structurePart);
    if (structurePart && misreportedPartHeader(downloaded.meta, structurePart)) {
      downloaded.content.destroy();
      return buffered();
    }
    const source = downloaded.content;
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => (finish = resolve));
    const iterator = source[Symbol.asyncIterator]();
    const done = () => {
      opts.signal?.removeEventListener('abort', done);
      source.destroy();
      finish();
    };
    opts.signal?.addEventListener('abort', done, { once: true });
    if (opts.signal?.aborted) {
      done();
      throw opts.signal.reason;
    }
    const content = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await iterator.next();
          if (next.done) {
            done();
            controller.close();
            return;
          }
          const chunk = next.value as Buffer | Uint8Array;
          controller.enqueue(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        } catch (error) {
          done();
          controller.error(mapImapError(error));
        }
      },
      cancel() {
        done();
      },
    });
    // The structure gives the encoded size, so the decoded length is known only after the download.
    return { stream: { meta, content: limitAttachmentStream(content, opts.maxBytes) }, finished };
  }

  private async readAttachment(
    client: ImapFlow,
    uid: number,
    fetched: FetchMessageObject,
    attachmentId: string,
    opts: GetAttachmentOpts,
  ): Promise<{ meta: AttachmentMeta; content: Buffer }> {
    const canonicalAttachmentId = attachmentId.startsWith('part:') ? attachmentId : `part:${attachmentId}`;
    const mimePart = canonicalAttachmentId.slice('part:'.length);
    const meta = inspectStructure(fetched.bodyStructure).attachments.find((item) => item.id === canonicalAttachmentId);
    const structurePart = findStructurePart(fetched.bodyStructure, mimePart);
    if (meta && isDecodedBodyStructureSize(structurePart)) {
      assertAttachmentSize(meta.sizeBytes, opts.maxBytes);
    }
    if (!meta && attachmentId.startsWith('raw-')) {
      const index = Number(attachmentId.slice(4));
      const raw = await client.fetchOne(uid, { source: true }, { uid: true });
      if (!raw || !raw.source) throw new EmailError('not_found', `No attachment with id "${attachmentId}"`);
      const parsed = await PostalMime.parse(raw.source, POSTAL_OPTIONS);
      const attachment = parsed.attachments[index];
      if (!attachment) throw new EmailError('not_found', `No attachment with id "${attachmentId}"`);
      const content =
        typeof attachment.content === 'string'
          ? Buffer.from(attachment.content, attachment.encoding === 'base64' ? 'base64' : 'utf8')
          : attachment.content instanceof ArrayBuffer
            ? Buffer.from(attachment.content)
            : Buffer.from(attachment.content.buffer, attachment.content.byteOffset, attachment.content.byteLength);
      assertAttachmentSize(content.length, opts.maxBytes);
      return {
        meta: {
          id: attachmentId,
          filename: attachment.filename ?? 'attachment',
          mimeType: attachment.mimeType,
          sizeBytes: content.length,
          ...(attachment.contentId ? { contentId: attachment.contentId.replace(/^<|>$/g, '') } : {}),
          ...attachmentDisposition(attachment.disposition),
        },
        content,
      };
    }
    if (!meta) throw new EmailError('not_found', `No attachment with id "${attachmentId}"`);
    const downloaded = await downloadPart(client, uid, mimePart, { uid: true }, structurePart);
    // Fluxmail decodes the part itself when the server returned the wrong MIME
    // header for it, so the limit then applies to the decoded bytes.
    const encoded = structurePart && misreportedPartHeader(downloaded.meta, structurePart) ? structurePart : undefined;
    const limit = opts.maxBytes;
    const maxBytes = limit !== undefined && encoded ? encodedLimit(encoded.encoding?.toLowerCase(), limit) : limit;
    const decode = (raw: Buffer, complete: boolean) => (encoded ? decodePartTransfer(raw, encoded, complete) : raw);
    const chunks: Buffer[] = [];
    let sizeBytes = 0;
    for await (const chunk of downloaded.content) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      sizeBytes += bytes.length;
      chunks.push(bytes);
      if (limit !== undefined && maxBytes !== undefined && sizeBytes > maxBytes) {
        downloaded.content.destroy();
        // Past the encoded limit the decoded part is over the limit too. Report
        // the decoded bytes read so far.
        const decoded = decode(Buffer.concat(chunks, sizeBytes), false).length;
        assertAttachmentSize(Math.max(decoded, limit + 1), limit);
      }
    }
    const content = decode(Buffer.concat(chunks, sizeBytes), true);
    assertAttachmentSize(content.length, limit);
    return { meta, content };
  }
}
