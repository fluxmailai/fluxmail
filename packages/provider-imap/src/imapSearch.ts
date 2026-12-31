import { createHash } from 'node:crypto';
import { ImapFlow, type FetchMessageObject } from 'imapflow';
import {
  EmailError,
  normalizeEmailQuery,
  type EmailQuery,
  type FolderRole,
  type Message,
  type MessageSearchPage,
  type PageOpts,
  type SearchDiagnostic,
} from '@fluxmail/core';
import { downloadSnippets, inspectStructure } from './body.js';
import { isDroppedConnection, mapImapError } from './errors.js';
import { arrivedBefore, FolderDatesReader, openedFolder } from './folderDates.js';
import { findMailboxPath, type ResolvedFolders } from './folders.js';
import { toImapSearches } from './query.js';
import type { ImapMessageLocation } from './types.js';
import { imapStep, justChecked, untilAborted, reconnectDelay } from './imapConnection.js';
import {
  ImapMessages,
  HEADER_NAMES,
  LIST_FETCH,
  unreadableFolder,
  dropIncomplete,
  fetchAnswered,
  fetchRefused,
  fetchRows,
  recoverMetadata,
  rowComplete,
  REFUSED_FETCH_MAX,
  snippetUnavailable,
  isoDate,
} from './imapMessages.js';
import {
  searchTimeout,
  SearchRefusedError,
  searchStep,
  narrowed,
  abandonedConnections,
  untilDeadline,
  searchUntil,
  searchDatesUntil,
  SEARCH_WINDOW_UIDS,
  SEARCH_WINDOW_TEXT_UIDS,
  SEARCH_WINDOW_MIN_UIDS,
  SEARCH_WINDOW_TEXT_MIN_UIDS,
  SEARCH_WINDOW_MAX_UIDS,
  SEARCH_FIRST_WINDOW_MS,
  DATE_SEARCH_MIN_MS,
  searchWindows,
  type FetchAnswers,
  type ReadDates,
  answeredByFetch,
  matchingUids,
} from './searchWindows.js';

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;

// Date and attachment filters are applied after the fetch, so a page may need
// many candidates. Fetch them in batches this size.
const FILTERED_FETCH_BATCH = 50;
const MAX_FOLDERS_WITHOUT_DEADLINE = 10;
// With a soft deadline, a page's first fetch takes at most this many candidates.
// The deadline is checked only between fetches, so later fetches are sized to
// finish by it at the pace of the ones before.
const DEADLINE_FIRST_FETCH_BATCH = 20;
// Message text requested before the soft deadline gets at least this long, so a
// server that is about to send it isn't cut off. It keeps the page well inside the
// hard deadline, which would lose the messages too.
const TEXT_MIN_MS = 5_000;
// How far past the soft deadline a page waits for the search context of its first
// message, which no later page reads again.
const FIRST_TEXT_GRACE_MS = 10_000;
// Opening and searching a folder takes at least two round trips, so a mailbox with dozens of folders on a distant
// server can come up a few seconds short at the soft deadline, and many callers never ask for the next page. A page
// with a finish deadline goes on when the pace of its latest folders says it can finish the rest by then. The first
// folders are usually the largest, such as the inbox, so they don't set the pace.
const PACE_FOLDERS = 10;
const PACE_MIN_FOLDERS = 5;
// How long a folder's search may take past the soft deadline. A large or slow folder after quick ones ends the page
// instead of using up the time meant for the others.
const LATE_FOLDER_MS = 3_000;

// Yahoo's servers, which also hold AOL's, AT&T's and Verizon's mail, take as long to search the dates of a few
// messages as of a whole folder, often longer than a page has.
const SLOW_DATE_SEARCH_HOST = /(^|\.)(yahoo|aol|att|verizon)\./i;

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
  /** Where to read dates from the messages, after an earlier page's search for them did badly: this folder or all. */
  readDates?: ReadDates;
  /** No folder opened on the pages before, so a search that opens none of the rest fails. */
  noneOpened?: true;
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
      (parsed.readDates !== undefined && parsed.readDates !== 'folder' && parsed.readDates !== 'all') ||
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

function folderUnavailable(path: string): SearchDiagnostic {
  return {
    code: 'folder_unavailable',
    severity: 'warning',
    message: `Fluxmail couldn't open the folder "${path}", so this result leaves out its mail. The mail server's reply to opening it was incomplete or invalid.`,
  };
}

function searchUnavailable(path: string): SearchDiagnostic {
  return {
    code: 'folder_unavailable',
    severity: 'warning',
    message: `The mail server refused to search the folder "${path}", so this result may leave out its mail.`,
  };
}

/** Tells a page with nothing on it yet from a search that found nothing. */
function searchIncomplete(): SearchDiagnostic {
  return {
    code: 'search_incomplete',
    severity: 'warning',
    message:
      'This page is empty because the search stopped before it had checked all the mail, so there may still be matches. Read the next page to keep searching.',
  };
}

function messagesUnavailable(path: string, count: number): SearchDiagnostic {
  return {
    code: 'message_unavailable',
    severity: 'warning',
    message:
      count === 1
        ? `Fluxmail couldn't read a message in the folder "${path}", so this result leaves it out. The mail server refused to send it or sent an invalid reply.`
        : `Fluxmail couldn't read ${count} messages in the folder "${path}", so this result leaves them out. The mail server refused to send them or sent invalid replies.`,
  };
}

/**
 * When the page stops searching its next folder: LATE_FOLDER_MS from now, if that is past the soft deadline and the
 * page is on pace to finish the folders that are left by finishDeadlineAt, and the soft deadline otherwise. started
 * has the time each folder of this page was started, in order.
 */
function folderDeadline(page: PageOpts | undefined, started: number[], left: number): number | undefined {
  const { softDeadlineAt, finishDeadlineAt } = page ?? {};
  const recent = started.slice(-PACE_FOLDERS);
  if (softDeadlineAt === undefined || finishDeadlineAt === undefined || recent.length < PACE_MIN_FOLDERS)
    return softDeadlineAt;
  const now = Date.now();
  const msPerFolder = (now - recent[0]!) / recent.length;
  if (now + left * msPerFolder > finishDeadlineAt) return softDeadlineAt;
  return Math.max(softDeadlineAt, Math.min(finishDeadlineAt, now + LATE_FOLDER_MS));
}

/** Lists and searches messages, a page at a time. */
export abstract class ImapSearch extends ImapMessages {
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
        if (!kept)
          await imapStep(
            'connect',
            () => untilAborted(client.connect(), signal),
            this.options.credentials.imap.security === 'tls',
          );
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
        // abandoned search or preview fetch is still running on its connection.
        const reusable =
          settled && client.usable && !signal.aborted && this.closes === closes && !abandonedConnections.has(client);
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
    // Folders this page couldn't open or the server refused to search, and the first one's error.
    const closes = this.closes;
    let foldersSkipped = 0;
    let skipped: EmailError | undefined;
    let firstRefusal: SearchRefusedError | undefined;
    // Messages this page's folders hold that the server gave no readable reply for.
    let unreadable = 0;
    let incompleteReason: 'scan_limit' | 'time_limit' | undefined;
    // The connection dropped while it sent message text, or is still sending text this page stopped waiting for,
    // so the page ends without using it again.
    let connectionSpent = false;
    const diagnostics: SearchDiagnostic[] = [];
    const foldersStarted: number[] = [];
    let readAllDates = cursor.readDates === 'all';
    let readDatesIn = cursor.readDates === 'folder' ? cursor.folder : undefined;
    const localFilter = query.hasAttachment !== undefined || query.after !== undefined || query.before !== undefined;

    searchFolders: for (; folderIndex < paths.length; folderIndex++, upperUid = undefined) {
      page?.signal?.throwIfAborted();
      // A full page only checks whether another message matches, which isn't worth the extra time.
      const softDeadlineAt =
        items.length < pageSize
          ? folderDeadline(page, foldersStarted, paths.length - folderIndex)
          : page?.softDeadlineAt;
      if (connectionSpent || (softDeadlineAt !== undefined && Date.now() >= softDeadlineAt)) {
        nextCursor = folderIndex === cursor.folder ? cursor : { v: 3, hash, folder: folderIndex };
        incompleteReason = 'time_limit';
        break;
      }
      // A page with a soft deadline searches folders until the deadline, so a mailbox with many
      // folders still reaches the later ones. Without a deadline, a page stops after ten folders.
      if (softDeadlineAt === undefined && foldersScanned + foldersSkipped >= MAX_FOLDERS_WITHOUT_DEADLINE) {
        nextCursor = { v: 3, hash, folder: folderIndex };
        incompleteReason = 'scan_limit';
        break;
      }
      foldersStarted.push(Date.now());
      const path = paths[folderIndex]!;
      const itemsBefore = items.length;
      const diagnosticsBefore = diagnostics.length;
      const startedLate = page?.softDeadlineAt !== undefined && Date.now() >= page.softDeadlineAt;
      let refused: SearchRefusedError | undefined;
      try {
        await this.withMailbox(
          path,
          async (client, uidValidity, selected) => {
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
            const minSpan = query.text ? SEARCH_WINDOW_TEXT_MIN_UIDS : SEARCH_WINDOW_MIN_UIDS;
            // Gmail indexes its search. Other servers may read every message, so a
            // large folder is searched in UID ranges that each finish quickly.
            const windowed =
              softDeadlineAt !== undefined &&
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
            // The server searches a query's other criteria anyway, so it may search the dates too where reading
            // them is slow: in what is left of a large folder, or in a small one that once held far more mail, for
            // which a server such as iCloud's can take seconds to send even one message's date.
            const searchDates =
              !gmailRaw &&
              !readAllDates &&
              readDatesIn !== folderIndex &&
              !SLOW_DATE_SEARCH_HOST.test(this.options.credentials.imap.host);
            // Most folders of a search get no new mail, so one whose arrival dates an earlier search read in full may
            // need nothing more. Only a connection of the search's own is sure to have opened the folder just now.
            const opened =
              byFetch === 'dates' && selected && searchClient
                ? openedFolder(
                    {
                      accountId: this.options.accountId,
                      host: this.options.credentials.imap.host,
                      user: this.options.credentials.imap.user,
                    },
                    path,
                    uidValidity,
                    mailbox,
                  )
                : undefined;
            const since = searches[0]?.since;
            if (opened && since instanceof Date && arrivedBefore(opened, since)) return;
            const dates = opened && new FolderDatesReader(opened);
            const onDate = dates && ((uid: number, arrived: number) => dates.add(uid, arrived));
            const sparse = typeof mailbox?.uidNext === 'number' && mailbox.uidNext > SEARCH_WINDOW_MAX_UIDS;
            // A slow server-side search can outlast the caller's hard deadline, and a
            // server that sends nothing while it searches can outlast the connection.
            // A search in UID ranges stops at the soft deadline. A search of a whole
            // folder does once this page has tried another folder, and returns what the
            // page has. The dedicated search connection is closed afterwards.
            const firstTried = foldersScanned + foldersSkipped === 0;
            const searchDeadlineAt = searchClient && !firstTried ? softDeadlineAt : undefined;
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
              candidateLoop: for (let index = 0; index < uids.length; index++) {
                const uid = uids[index]!;
                page?.signal?.throwIfAborted();
                // A page reads at least one candidate, so a search that used up the
                // soft deadline still moves the next page forward.
                if (
                  (index >= batchEnd || perMessageReads) &&
                  (index > 0 || items.length > 0) &&
                  softDeadlineAt !== undefined &&
                  Date.now() >= softDeadlineAt
                ) {
                  nextCursor = resumeAt(uid);
                  incompleteReason = 'time_limit';
                  break candidateLoop;
                }
                if (inspectedCandidates >= 1_000) {
                  nextCursor = resumeAt(uid);
                  incompleteReason = 'scan_limit';
                  break candidateLoop;
                }
                if (index >= batchEnd) {
                  // Without local filters every fetched message joins the page, so fetch
                  // what the page still needs plus one to tell whether more remain. Past
                  // the soft deadline, the one candidate this page must read is enough.
                  const left = softDeadlineAt === undefined ? Infinity : softDeadlineAt - Date.now();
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
                  break candidateLoop;
                }
                const messageDiagnostics: SearchDiagnostic[] = [];
                let textLate = false;
                const message = await this.toMessage(client, path, uidValidity, fetched, {
                  snippet: page?.includeSnippet === true && perMessageReads,
                  snippetDiagnostics: messageDiagnostics,
                  ...(page?.includeSearchContext && query.text
                    ? { searchContextText: query.text, searchContextDiagnostics: messageDiagnostics }
                    : {}),
                  ...(searchClient && softDeadlineAt !== undefined
                    ? {
                        textDeadlineAt: Math.max(
                          items.length > 0
                            ? softDeadlineAt
                            : (page?.softDeadlineAt ?? softDeadlineAt) + FIRST_TEXT_GRACE_MS,
                          Date.now() + TEXT_MIN_MS,
                        ),
                        onTextLate: () => {
                          textLate = true;
                        },
                      }
                    : {}),
                  signal: page?.signal,
                  ...(stored ? { existing: stored.get(uid) ?? null } : {}),
                  pendingSaves,
                });
                const lostText = perMessageReads && searchClient && (textLate || client.usable === false);
                // The next page reads this message's text again. A page's first message stays on it without its
                // text, so a message whose text never arrives can't stop the search.
                if (lostText && items.length > 0) {
                  connectionSpent = true;
                  nextCursor = resumeAt(uid);
                  incompleteReason = 'time_limit';
                  break candidateLoop;
                }
                diagnostics.push(...messageDiagnostics);
                items.push(message);
                if (lostText) {
                  connectionSpent = true;
                  const next = uids[index + 1];
                  if (next !== undefined) {
                    nextCursor = resumeAt(next);
                    incompleteReason = 'time_limit';
                  }
                  break candidateLoop;
                }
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
              const late = await this.addSnippets(client, previews, diagnostics, {
                signal: page?.signal,
                deadlineAt: softDeadlineAt,
                abandon: searchClient !== undefined,
              });
              // Reading message text survives a dropped connection, but nothing after it would.
              if (late || (searchClient && items.length > 0 && client.usable === false)) connectionSpent = true;
              if (nextCursor === undefined && connectionSpent && nextUpper !== undefined && nextUpper >= 1) {
                nextCursor = resumeAt(nextUpper);
                incompleteReason = 'time_limit';
              }
              return nextCursor !== undefined;
            };
            // Search the folder, reading each search's matches as they come in.
            const searchFolder = async (): Promise<void> => {
              if (windowed && softDeadlineAt !== undefined && typeof mailbox?.uidNext === 'number') {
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
                    minSpan,
                    maxSpan,
                    byFetch,
                    // A folder this small is one search for the server.
                    searchDates: !searchDates
                      ? 'never'
                      : sparse && mailbox.exists <= SEARCH_WINDOW_UIDS
                        ? 'first'
                        : 'later',
                    onDate,
                  },
                  {
                    deadlineAt: softDeadlineAt,
                    raceDeadline: searchClient !== undefined,
                    firstRangeMs: firstTried ? SEARCH_FIRST_WINDOW_MS : 0,
                  },
                  // A page that stops while reading starts the next one at this page's pace.
                  (matches, current, nextUpper) => {
                    span = current;
                    return readCandidates(matches, nextUpper);
                  },
                  resumed?.span === undefined ? firstSpan : Math.min(maxSpan, Math.max(minSpan, resumed.span)),
                  page?.signal,
                );
                span = windows.span;
                if (windows.readDates === 'all') readAllDates = true;
                if (windows.readDates === 'folder') readDatesIn = folderIndex;
                if (windows.abandoned) {
                  // The smallest range had as long as any page gives it, so a next page would do no better.
                  if (windows.stuck && firstTried) throw searchTimeout();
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
              // Only a page that can stop waiting for its connection may ask, in case the server never answers.
              const asksDates =
                searches.length > 1 &&
                answeredByFetch(searches[0]!, 'dates') &&
                searchDates &&
                sparse &&
                searchClient !== undefined &&
                softDeadlineAt !== undefined;
              let found: number[] | undefined;
              for (const search of searches) {
                page?.signal?.throwIfAborted();
                const asked = asksDates && found === undefined;
                const started = Date.now();
                const deadlineAt =
                  asked && firstTried ? Math.max(softDeadlineAt, started + DATE_SEARCH_MIN_MS) : searchDeadlineAt;
                const narrowedSearch = narrowed(search, found);
                const onRow = onDate && ((_seq: number, uid: number, arrived: number) => onDate(uid, arrived));
                const run = () =>
                  searchStep(async () =>
                    deadlineAt === undefined
                      ? matchingUids(client, narrowedSearch, byFetch, onRow)
                      : searchUntil(client, narrowedSearch, deadlineAt, byFetch, onRow),
                  );
                const askDates = () =>
                  searchStep(() => searchDatesUntil(client, search, deadlineAt ?? softDeadlineAt!)).catch(
                    (error: unknown) => {
                      page?.signal?.throwIfAborted();
                      readAllDates = true;
                      // The page keeps what it has, and the next one reads this folder's dates.
                      if (client.usable === false) return undefined;
                      if (!(error instanceof SearchRefusedError)) throw error;
                      return run();
                    },
                  );
                const matches = await (asked ? askDates() : run());
                if (asked && matches === undefined && firstTried) readAllDates = true;
                else if (asked && Date.now() - started >= DATE_SEARCH_MIN_MS) readDatesIn = folderIndex;
                if (matches === undefined) {
                  nextCursor = upperUid === undefined ? { v: 3, hash, folder: folderIndex } : resumeAt(upperUid);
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
            try {
              await searchFolder();
            } catch (error) {
              // A folder the caller named fails the page. Otherwise the page keeps what it read here.
              if (paths.length === 1 || !(error instanceof SearchRefusedError)) throw error;
              refused = error;
            }
            dates?.finish();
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
        // Without the extra time, the page would have ended before this folder. A server that stops answering here
        // doesn't lose what the page has, and the next page starts with this folder.
        if (
          startedLate &&
          error instanceof EmailError &&
          error.code === 'provider_unavailable' &&
          !unreadableFolder(error) &&
          !page?.signal?.aborted &&
          this.closes === closes
        ) {
          items.length = itemsBefore;
          diagnostics.length = diagnosticsBefore;
          if (searchClient) abandonedConnections.add(searchClient);
          nextCursor = { v: 3, hash, folder: folderIndex };
          incompleteReason = 'time_limit';
          break;
        }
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
      if (refused) {
        skipped ??= refused;
        firstRefusal ??= refused;
        foldersSkipped += 1;
        diagnostics.push(searchUnavailable(path));
        if (items.length === itemsBefore) continue;
      }
      foldersScanned += 1;
      if (nextCursor) break searchFolders;
    }
    // A search that tried every folder and opened none of them has nothing to show for them. One that stopped at
    // the folder limit or its deadline goes on from the next folder.
    const noneOpened = !foldersScanned && (!page?.pageToken || cursor.noneOpened === true);
    if (skipped && noneOpened && !nextCursor) throw skipped;
    // An empty page would read as no matches, though the server never searched some of the mail.
    if (firstRefusal && !items.length && !nextCursor && !page?.pageToken) throw firstRefusal;
    const anySkipped = foldersSkipped > 0 || unreadable > 0 || cursor.skipped === true;
    if (nextCursor && (readAllDates || nextCursor.folder === readDatesIn))
      nextCursor = { ...nextCursor, readDates: readAllDates ? 'all' : 'folder' };
    if (nextCursor && anySkipped) nextCursor = { ...nextCursor, skipped: true, ...(noneOpened ? { noneOpened } : {}) };

    if (nextCursor && incompleteReason && !items.length) diagnostics.push(searchIncomplete());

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
   * metadata and the remaining previews are reported unavailable. With abandon,
   * it also stops waiting for a fetch that runs on past the deadline, as on a
   * server that takes seconds to send each message's text. It then returns true,
   * and the caller must close the connection.
   */
  private async addSnippets(
    client: ImapFlow,
    previews: { message: Message; fetched: FetchMessageObject }[],
    diagnostics: SearchDiagnostic[],
    {
      signal,
      deadlineAt,
      abandon,
    }: { signal: AbortSignal | undefined; deadlineAt: number | undefined; abandon: boolean },
  ): Promise<boolean> {
    const entries = previews.flatMap(({ fetched }) =>
      fetched.bodyStructure
        ? [{ uid: fetched.uid, structure: fetched.bodyStructure, parts: inspectStructure(fetched.bodyStructure) }]
        : [],
    );
    const snippets = new Map<number, string | undefined>();
    let late = false;
    if (entries.length) {
      const reading = downloadSnippets(client, entries, deadlineAt, snippets);
      // No fetch starts after the deadline, so each one gets at least TEXT_MIN_MS.
      if (abandon && deadlineAt !== undefined)
        late = (await untilDeadline(client, reading, deadlineAt + TEXT_MIN_MS)) === undefined;
      else await reading;
    }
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
    return late;
  }

  /**
   * Fetches list metadata for several UIDs with one UID FETCH. Expunged UIDs are absent. A message the
   * fetch returned nothing for is read as recoverMetadata describes. unreadable has the UIDs the folder
   * holds that couldn't be read that way either, and withoutStructure those read without a BODYSTRUCTURE.
   * Some servers refuse a FETCH because of one message they can't read, and would refuse it on every try, so
   * that message is unreadable instead of failing the page. The page still fails when the server doesn't send
   * another message either, because then it may refuse any of them, such as while its mail store is down.
   */
  private async fetchBatch(
    client: ImapFlow,
    uids: number[],
  ): Promise<{ messages: Map<number, FetchMessageObject>; unreadable: Set<number>; withoutStructure: Set<number> }> {
    const messages = new Map<number, FetchMessageObject>();
    const complete = { messages, unreadable: new Set<number>(), withoutStructure: new Set<number>() };
    if (!uids.length) return complete;
    return imapStep('fetch', async () => {
      let refusal: EmailError | undefined;
      try {
        await fetchRows(client, uids, LIST_FETCH, messages);
      } catch (error) {
        if (!fetchRefused(client, error)) throw error;
        refusal = mapImapError(error, 'fetch');
        dropIncomplete(messages, LIST_FETCH);
      }
      // A row with neither is another client's flag change, not the server's reply for the message.
      for (const [uid, row] of messages) if (!row.envelope && !row.headers) messages.delete(uid);
      const sent = messages.keys().next().value;
      const missing = uids.filter((uid) => !messages.has(uid));
      if (!missing.length) return complete;
      if (refusal && (missing.length > REFUSED_FETCH_MAX || !(await this.sendsAnother(client, sent, missing))))
        throw refusal;
      // An expunged UID answers nothing here either, and is left out as before.
      const refused = new Map<number, unknown>();
      const held = await fetchAnswered(client, missing, { uid: true }, refused);
      const recovered = await recoverMetadata(
        client,
        missing.filter((uid) => held.has(uid) || refused.has(uid)),
        HEADER_NAMES,
        fetchAnswered,
        refused,
      );
      for (const [uid, message] of recovered.messages) messages.set(uid, message);
      const left = recovered.unreadable.find((uid) => refused.has(uid));
      // The server may have stopped sending any message while these were read again.
      if (left !== undefined && !(await this.sendsAnother(client, sent, missing)))
        throw mapImapError(refused.get(left), 'fetch');
      return {
        messages,
        unreadable: new Set(recovered.unreadable),
        withoutStructure: new Set(recovered.withoutStructure),
      };
    });
  }

  /**
   * Whether the server sends all of a message's list metadata, other than for the messages missing from a batch.
   * Asks for one the batch read, or else for the last, first and middle messages of the open folder.
   */
  private async sendsAnother(client: ImapFlow, sent: number | undefined, missing: number[]): Promise<boolean> {
    const total = client.mailbox ? client.mailbox.exists : 0;
    const sequences = total ? new Set([total, 1, Math.ceil(total / 2)]) : [];
    for (const range of sent === undefined ? sequences : [sent]) {
      try {
        for await (const row of client.fetch(String(range), { uid: true, ...LIST_FETCH }, { uid: sent !== undefined }))
          if (!missing.includes(row.uid) && rowComplete(row, LIST_FETCH)) return true;
      } catch (error) {
        if (!fetchRefused(client, error)) throw error;
      }
    }
    return false;
  }
}
