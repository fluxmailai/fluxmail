import { createHash } from 'node:crypto';
import { ImapFlow, type FetchMessageObject, type FetchQueryObject, type MessageEnvelopeObject } from 'imapflow';
import PostalMime, { type Address as PostalAddress } from 'postal-mime';
import {
  EmailError,
  type AttachmentMeta,
  type EmailAddress,
  type Message,
  type SearchDiagnostic,
  withoutTrailingLineBreaks,
} from '@fluxmail/core';
import {
  changedMidReadError,
  downloadBody,
  downloadListBody,
  inspectStructure,
  isChangedMidRead,
  isGone,
} from './body.js';
import { mapImapError } from './errors.js';
import { SearchRefusedError, searchUids, untilDeadline } from './searchWindows.js';
import type { ImapMessageLocation } from './types.js';
import { POSTAL_OPTIONS } from './limits.js';
import { imapStep, justChecked } from './imapConnection.js';
import { ImapFolders, FOLDER_LISTING, type ListingClient } from './imapFolders.js';

export const HEADER_NAMES = ['Message-ID', 'References', 'In-Reply-To'];
/** Reads of a message that changes mid-read, such as a draft another mail app keeps saving. */
const CHANGED_MID_READ_ATTEMPTS = 3;
export const LIST_FETCH = {
  envelope: true,
  flags: true,
  internalDate: true,
  bodyStructure: true,
  headers: HEADER_NAMES,
};

// postal-mime returns the Content-Disposition token as written. Like a part read from the body
// structure, anything other than inline counts as an attachment.
export function attachmentDisposition(disposition: string | null | undefined): Pick<AttachmentMeta, 'disposition'> {
  if (!disposition) return {};
  return { disposition: disposition.toLowerCase() === 'inline' ? 'inline' : 'attachment' };
}

export interface ParsedHeaders {
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  selected?: Record<string, string>;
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

export function threadId(headers: ParsedHeaders, fallback: string): string {
  const root = headers.references[0] ?? headers.inReplyTo ?? headers.messageId ?? fallback;
  return `ith_${createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 24)}`;
}

export function locationId(
  prefix: 'im' | 'draft',
  accountId: string,
  path: string,
  uidValidity: string,
  uid: number,
): string {
  const value = `${accountId}\0${path}\0${uidValidity}\0${uid}`;
  return `${prefix}_${createHash('sha256').update(value).digest('base64url').slice(0, 18)}`;
}

function addresses(values: MessageEnvelopeObject['from']): EmailAddress[] {
  return (values ?? []).flatMap((value) =>
    value.address ? [{ ...(value.name ? { name: value.name } : {}), email: value.address }] : [],
  );
}

export function postalAddresses(values: PostalAddress[] | PostalAddress | undefined): EmailAddress[] {
  return (Array.isArray(values) ? values : values ? [values] : []).flatMap((value) => {
    if ('group' in value && value.group) {
      return value.group.map((entry) => ({ ...(entry.name ? { name: entry.name } : {}), email: entry.address }));
    }
    return value.address ? [{ ...(value.name ? { name: value.name } : {}), email: value.address }] : [];
  });
}

/**
 * A folder whose SELECT reply couldn't be used, such as one without a UIDVALIDITY, even after withMailbox
 * selected it once more. Some servers answer this way for one folder every time, so a search of several
 * folders goes on without it.
 */
export function unreadableFolder(error: unknown): error is EmailError {
  return (
    error instanceof EmailError &&
    error.code === 'provider_unavailable' &&
    error.failure?.phase === 'select' &&
    error.failure.reason === 'invalid_response'
  );
}

/** Stored mail whose folder the server no longer has, such as one another mail app renamed or deleted. */
export class StoredFolderGoneError extends EmailError {
  constructor(path: string, failure: EmailError['failure']) {
    super(
      'not_found',
      `The mail server no longer has the folder "${path}", where Fluxmail last found this mail. Another mail app may have renamed or deleted it.`,
      undefined,
      failure,
    );
  }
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

/**
 * The replies to a UID FETCH, by UID. When the FETCH fails, the replies that came before are already in rows.
 */
export async function fetchRows(
  client: ImapFlow,
  uids: number[],
  query: Parameters<ImapFlow['fetch']>[1],
  rows = new Map<number, FetchMessageObject>(),
): Promise<Map<number, FetchMessageObject>> {
  // A FETCH can also carry a flag change another client made meanwhile, so rows for one UID are merged
  // instead of the last replacing the one the command asked for.
  for await (const message of client.fetch(uids.join(','), query, { uid: true })) {
    const row = rows.get(message.uid);
    rows.set(message.uid, row ? Object.assign(row, message) : message);
  }
  return rows;
}

/** Reads several messages. A fetch that reads past a refusal adds the messages the server refused to refused. */
type UidFetch = (
  client: ImapFlow,
  uids: number[],
  query: FetchQueryObject,
  refused?: Map<number, unknown>,
) => Promise<Map<number, FetchMessageObject>>;

const FETCH_ITEMS = ['envelope', 'flags', 'internalDate', 'bodyStructure', 'headers'] as const;

/** Whether a reply has every item the FETCH asked for. */
export function rowComplete(row: FetchMessageObject, query: FetchQueryObject): boolean {
  return FETCH_ITEMS.every((item) => !query[item] || row[item] !== undefined);
}

/**
 * Drops the rows a refused FETCH left without some of the items it asked for: a flag change another client made,
 * or the part of a message the server could read. Used as they are, a message would look unread, or without
 * attachments, because the server never said otherwise.
 */
export function dropIncomplete(rows: Map<number, FetchMessageObject>, query: FetchQueryObject): void {
  for (const [uid, row] of rows) if (!rowComplete(row, query)) rows.delete(uid);
}

/** The most messages a page asks for one at a time after the server refused to fetch them together. */
export const REFUSED_FETCH_MAX = 10;

/**
 * A NO to a FETCH that one of its messages may have caused, on a connection that still works. A server that asks
 * for fewer commands isn't refusing a message.
 */
export function fetchRefused(client: ImapFlow, error: unknown): boolean {
  if (!client.usable) return false;
  const { failure } = mapImapError(error, 'fetch');
  return failure?.reason === 'server_no' && failure.responseCode !== 'LIMIT' && failure.responseCode !== 'THROTTLED';
}

/**
 * The replies to a UID FETCH from a server that can refuse one of its messages. It answers NO then, or leaves the
 * message out and answers OK because it sent another. The messages without a complete reply are fetched one at a
 * time, and refused gets the UIDs the server refuses even then, with its reply. Too many of them fail the read
 * after a NO, and after an OK are left out as if they were expunged.
 */
export async function fetchAnswered(
  client: ImapFlow,
  uids: number[],
  query: FetchQueryObject,
  refused = new Map<number, unknown>(),
): Promise<Map<number, FetchMessageObject>> {
  const rows = new Map<number, FetchMessageObject>();
  const left = () => uids.filter((uid) => !rows.has(uid));
  try {
    await fetchRows(client, uids, query, rows);
  } catch (error) {
    if (!fetchRefused(client, error)) throw error;
    dropIncomplete(rows, query);
    if (left().length > REFUSED_FETCH_MAX) throw error;
    if (uids.length === 1) for (const uid of left()) refused.set(uid, error);
  }
  if (uids.length === 1 || left().length > REFUSED_FETCH_MAX) return rows;
  for (const uid of left())
    for (const [found, row] of await fetchAnswered(client, [uid], query, refused)) rows.set(found, row);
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
 * that still gave no reply with headers. A FETCH the server refuses fails the read, unless fetch is
 * fetchAnswered, which reads what it can and adds what it can't to refused.
 */
export async function recoverMetadata(
  client: ImapFlow,
  held: number[],
  headers: true | string[],
  fetch: UidFetch = (on, uids, query) => fetchRows(on, uids, query),
  refused?: Map<number, unknown>,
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
    const rows = await fetch(
      client,
      unreadable,
      {
        ...(attempt.flags ? { flags: true } : {}),
        ...(attempt.internalDate ? { internalDate: true } : {}),
        ...(attempt.bodyStructure ? { bodyStructure: true } : {}),
        headers: names,
      },
      refused,
    );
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
      withoutStructure.push(...(await addSeparateItems(client, recovered, messages, fetch, refused)));
    }
    unreadable = unreadable.filter((uid) => !messages.has(uid));
  }
  return { messages, unreadable, withoutStructure };
}

/**
 * Asks for the FLAGS, the INTERNALDATE and the BODYSTRUCTURE of messages read from their headers alone, one
 * item at a time, and keeps each item whose reply can be parsed. A message whose FLAGS still can't be parsed is
 * listed as unread and not starred, and one without an INTERNALDATE is dated from its Date header. A message
 * whose FLAGS or INTERNALDATE the server refuses is dropped from messages. Returns the UIDs whose BODYSTRUCTURE
 * still can't be read.
 */
async function addSeparateItems(
  client: ImapFlow,
  uids: number[],
  messages: Map<number, FetchMessageObject>,
  fetch: UidFetch,
  refused?: Map<number, unknown>,
): Promise<number[]> {
  const dropped = new Map<number, unknown>();
  const flags = await fetch(client, uids, { flags: true }, dropped);
  const dates = await fetch(client, uids, { internalDate: true }, dropped);
  for (const [uid, error] of dropped) {
    messages.delete(uid);
    refused?.set(uid, error);
  }
  const kept = uids.filter((uid) => messages.has(uid));
  if (!kept.length) return [];
  const structures = await fetch(client, kept, { bodyStructure: true });
  const withoutStructure: number[] = [];
  for (const uid of kept) {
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
export class UnreadableMessageError extends EmailError {
  constructor() {
    super(
      'provider_unavailable',
      "Fluxmail couldn't read this message. The mail server's reply for it was invalid.",
      undefined,
      { provider: 'imap', phase: 'fetch', reason: 'message_unreadable' },
    );
  }
}

/**
 * One message's list metadata, or nothing once the message is gone. A message whose reply couldn't be
 * parsed is read as recoverMetadata describes.
 */
export async function fetchMetadata(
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

export function snippetUnavailable(): SearchDiagnostic {
  return {
    code: 'snippet_unavailable',
    severity: 'warning',
    message: 'A message preview could not be loaded. Message metadata is still available.',
  };
}

export function isoDate(value: Date | string | undefined): string {
  const parsed = new Date(value ?? Date.now());
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

/** Opens folders, reads messages and keeps the stored location of each message current. */
export abstract class ImapMessages extends ImapFolders {
  /**
   * Opens a folder to act on stored UIDs. When the connection already had it
   * open, a NOOP first collects what other sessions changed since, such as a
   * draft another mail app deleted, because the server reports those changes
   * only between commands. A folder the server no longer has, such as one
   * another mail app renamed or deleted, fails as not_found.
   */
  protected async withCurrentMailbox<T>(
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

  protected async withMailbox<T>(
    path: string,
    /** With a connection of the caller's own, selected says whether this call opened the folder on it. */
    fn: (client: ImapFlow, uidValidity: string, selected: boolean) => Promise<T>,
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
        return await fn(client, uidValidity, client.mailbox !== opened);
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

  protected async toMessage(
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
      /**
       * Stop waiting for the preview and search context at this time and report them unavailable. onTextLate then
       * runs, and the caller must close the connection.
       */
      textDeadlineAt?: number;
      onTextLate?: () => void;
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
        const reading = downloadListBody(client, fetched.uid, parts, {
          snippet: options.snippet ?? false,
          structure: fetched.bodyStructure,
          ...(options.searchContextText ? { searchContextText: options.searchContextText } : {}),
        });
        const enrichment =
          options.textDeadlineAt === undefined
            ? await reading
            : await untilDeadline(client, reading, options.textDeadlineAt);
        if (!enrichment) {
          options.onTextLate?.();
          throw new Error('The message text ran past the deadline.');
        }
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

  /** Looks up stored locations for a batch, or returns undefined when the store can only look up one at a time. */
  protected async findStoredLocations(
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

  protected async saveLocations(locations: ImapMessageLocation[]): Promise<void> {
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
  protected async fetchCurrent<T>(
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
    let refused: SearchRefusedError | undefined;
    let uid: number | undefined;
    try {
      uid = await this.replacementUid(client, location, uidValidity, changed ? location.uid : undefined);
    } catch (error) {
      if (!(error instanceof SearchRefusedError)) throw error;
      refused = error;
    }
    if (changed && sameValidity) uid ??= location.uid;
    const fetched = uid === undefined ? undefined : await imapStep('fetch', () => fetch(uid));
    if (uid === undefined || !fetched) {
      // The message may be somewhere the server wouldn't look, so its stored location stays.
      if (refused) throw refused;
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
    const found = await imapStep('search', () => searchUids(client, { header: { 'Message-ID': messageId } }));
    if (!found.length) return undefined;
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
  protected async currentLocation(
    client: ImapFlow,
    location: ImapMessageLocation,
    uidValidity: string,
  ): Promise<ImapMessageLocation | undefined> {
    const current = await this.fetchCurrent(client, location, uidValidity, (uid) =>
      client.fetchOne(uid, { uid: true }, { uid: true }),
    );
    return current?.location;
  }

  /**
   * Stored messages as they are in the open folder now, leaving out ones that are gone. refused is set when the
   * server refused to look for one of them, which is left out too.
   */
  protected async currentLocations(
    client: ImapFlow,
    locations: ImapMessageLocation[],
    uidValidity: string,
  ): Promise<{ current: ImapMessageLocation[]; refused?: SearchRefusedError }> {
    const listed = locations.filter((location) => location.uidValidity === uidValidity);
    // A refused search lists none of them here, and each one is then looked up by its own FETCH below.
    const present = new Set(
      listed.length
        ? (await imapStep('search', () =>
            client.search({ uid: listed.map((location) => location.uid).join(',') }, { uid: true }),
          )) || []
        : [],
    );
    const current: ImapMessageLocation[] = [];
    let refused: SearchRefusedError | undefined;
    for (const location of locations) {
      if (location.uidValidity === uidValidity && present.has(location.uid)) {
        current.push(location);
        continue;
      }
      try {
        const moved = await this.currentLocation(client, location, uidValidity);
        if (moved) current.push(moved);
      } catch (error) {
        if (!(error instanceof SearchRefusedError)) throw error;
        refused ??= error;
      }
    }
    return { current, ...(refused ? { refused } : {}) };
  }

  protected async fetchLocation(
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
  protected async readCurrent<T, R>(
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
}
