import { ImapFlow, type SearchObject } from 'imapflow';
import { EmailError } from '@fluxmail/core';
import { connectionGone, mapImapError } from './errors.js';

/** The mail server didn't answer a search in time. */
export function searchTimeout(): EmailError {
  return new EmailError(
    'provider_unavailable',
    'The search took too long. Try a narrower search, such as a date range or one folder.',
    { reason: 'search_timeout', exhausted: false },
    { provider: 'imap', phase: 'search', reason: 'search_timeout' },
  );
}

export function searchTimedOut(error: unknown): boolean {
  return error instanceof EmailError && error.failure?.phase === 'search' && error.failure.reason === 'search_timeout';
}

/**
 * Run one search command. A connection that the client closed because the
 * server sent nothing while it searched is reported as a search timeout. A
 * network timeout has an I/O code and stays a connection timeout.
 */
export async function searchStep<T>(fn: () => Promise<T>): Promise<T> {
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
 * The server answered a SEARCH with NO or BAD, so nothing says what the folder holds. A throttled search is a
 * different error, because the server asks for no more commands for now.
 */
export class SearchRefusedError extends EmailError {}

/** Whether all that a strict search found wrong with the server's reply is that it ended without a result. */
function repliedWithoutResult(error: unknown): boolean {
  const problems = (error as { details?: { problems?: unknown } } | null)?.details?.problems;
  return Array.isArray(problems) && problems.length === 1 && problems[0] === 'no answer';
}

/**
 * The UIDs a SEARCH matches in the open folder. ImapFlow resolves false when the server answers NO or BAD, which
 * must not read as no matches, and gives the reply's status and code only in its 'response' event. With strict, a
 * reply that can't be read in full counts as a refusal too. ImapFlow leaves out what it can't read otherwise.
 */
export async function searchUids(client: ImapFlow, search: SearchObject, strict = false): Promise<number[]> {
  let status = 'NO';
  let code: string | undefined;
  const onResponse = (reply: { response: string; code?: string }) => {
    status = reply.response.toUpperCase();
    code = reply.code?.toUpperCase();
  };
  client.on('response', onResponse);
  let found: number[] | false | undefined;
  try {
    found = await client.search(search, { uid: true, ...(strict ? { strict } : {}) });
  } catch (error) {
    if (!strict || (error as { code?: unknown } | null)?.code !== 'InvalidSearchResponse') throw error;
    throw Object.assign(
      new SearchRefusedError('provider_unavailable', 'The mail server sent an invalid reply to the search', undefined, {
        provider: 'imap',
        phase: 'search',
        reason: 'invalid_response',
      }),
      { cause: error },
    );
  } finally {
    // A connection may be lent again and run many more searches.
    client.off('response', onResponse);
  }
  // On a closed connection ImapFlow answers without searching.
  if (found === undefined || client.mailbox === false) throw connectionGone(client);
  if (found) return found;
  // Some servers refuse to search an empty folder.
  if (client.mailbox.exists === 0) return [];
  const reply = new Error(`The mail server refused the search (${code ? `${status} ${code}` : status})`);
  const mapped = mapImapError(Object.assign(reply, { responseStatus: status, serverResponseCode: code }), 'search');
  throw new SearchRefusedError(mapped.code, mapped.message, undefined, mapped.failure);
}

/**
 * A search for the next word of a text query, or for a query's other criteria
 * after its dates. It covers only the messages that matched the searches before
 * it when their UID set is short enough to list, so a server that reads every
 * message for a search reads each one once.
 */
export function narrowed(search: SearchObject, matched: number[] | undefined): SearchObject {
  if (!matched?.length) return search;
  const ranges = uidRanges(matched);
  return ranges.length <= SEARCH_NARROW_RANGES ? { ...search, uid: ranges.join(',') } : search;
}

/**
 * The newest of the messages with matching dates, given newest first, that one range of a search covers: no
 * more than span of them, in few enough UID ranges to list, or those in the newest span UIDs when that is more,
 * as in a folder where most mail has been deleted or moved. Either way the server searches at most span messages.
 */
function datedRange(uids: number[], span: number): number[] {
  const top = uids[0]!;
  const inSpan = uids.filter((uid) => uid > top - span);
  let ranges = 1;
  let listed = 1;
  while (listed < Math.min(uids.length, span)) {
    if (uids[listed] !== uids[listed - 1]! - 1 && ++ranges > SEARCH_NARROW_RANGES) break;
    listed += 1;
  }
  return listed > inSpan.length ? uids.slice(0, listed) : inSpan;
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

/** Connections with a command still running that its caller stopped waiting for. They can't be used again. */
export const abandonedConnections = new WeakSet<ImapFlow>();

/**
 * Wait for work on a connection, resolving undefined if it is still running at
 * the deadline. The caller must close the connection after abandoning work.
 */
export async function untilDeadline<T>(
  client: ImapFlow,
  pending: Promise<T>,
  deadlineAt: number,
): Promise<T | undefined> {
  pending.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(
          () => {
            abandonedConnections.add(client);
            resolve(undefined);
          },
          Math.max(0, deadlineAt - Date.now()),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Told of each message that matchingUids reads, matching or not, with its arrival date if it asked for dates. */
export type OnRow = (seq: number, uid: number, arrived: number) => void;

/**
 * Run a server-side search, resolving undefined if it is still running at the
 * deadline. The caller must close the connection after an abandoned search.
 */
export async function searchUntil(
  client: ImapFlow,
  search: SearchObject,
  deadlineAt: number,
  byFetch: FetchAnswers = 'none',
  onRow?: OnRow,
): Promise<number[] | undefined> {
  return untilDeadline(client, matchingUids(client, search, byFetch, onRow), deadlineAt);
}

/**
 * The UIDs that a search of nothing but dates matches, asked of the server, or undefined when it is still running at
 * the deadline. Its answer can settle a whole folder, so one that can't be read in full counts as refused.
 */
export async function searchDatesUntil(
  client: ImapFlow,
  search: SearchObject,
  deadlineAt: number,
): Promise<number[] | undefined> {
  return untilDeadline(client, searchDates(client, search), deadlineAt);
}

/**
 * Some servers, such as iCloud's, end a search that matches nothing without a result, where the standard asks for an
 * empty one. To tell that from a reply that went missing, the server searches for the dates outside these too. Mail
 * there shows that it can search the folder's dates.
 */
async function searchDates(client: ImapFlow, search: SearchObject): Promise<number[]> {
  try {
    return await searchUids(client, search, true);
  } catch (error) {
    if (!(error instanceof SearchRefusedError) || !repliedWithoutResult(error.cause)) throw error;
    if (client.mailbox && client.mailbox.exists === 0) return [];
    const { since, before, ...rest } = search;
    const outside = [...(since ? [{ before: since }] : []), ...(before ? [{ since: before }] : [])];
    if (outside.length && (await searchUids(client, { ...rest, or: outside }, true)).length) return [];
    throw error;
  }
}

/** UIDs in a folder's first search range, and the limits on later ranges. */
export const SEARCH_WINDOW_UIDS = 2_000;
/** A text search's first range. A server without a text index reads every message in it. */
export const SEARCH_WINDOW_TEXT_UIDS = 500;
export const SEARCH_WINDOW_MIN_UIDS = 250;
/**
 * The smallest range of a text search. A server without a text index can take
 * longer than a page has to read 250 messages' bodies, such as older mail with
 * large attachments. A text search goes below SEARCH_WINDOW_MIN_UIDS only after
 * a first range of that size never answered, where the search used to stop.
 */
export const SEARCH_WINDOW_TEXT_MIN_UIDS = 50;
export const SEARCH_WINDOW_MAX_UIDS = 32_000;
/**
 * How long a page reads a folder's arrival dates before it may ask the server to search the rest of them, and the
 * least time that search has to be given. A server that doesn't answer in SEARCH_FIRST_WINDOW_MS has its dates read
 * on the pages after.
 */
const DATE_SEARCH_AFTER_MS = 1_000;
export const DATE_SEARCH_MIN_MS = 5_000;
/** A range of dates with fewer messages than this for each UID is mostly gaps, which are worth a command to skip. */
const DATE_GAP_ROWS_PER_UID = 0.25;
/**
 * How long one command should take at most, and all of a range's commands
 * together. A text query sends a command for each word, so on a server that is
 * only far away, holding their total to the time for one would keep every range
 * at its first size. A range grows, up to fourfold, by as much as both leave
 * room for, and halves when it took longer than either. The total is half of
 * what a page's first range gets, since the next page may start at this size.
 */
const SEARCH_WINDOW_TARGET_MS = 2_000;
const SEARCH_WINDOW_TOTAL_MS = 5_000;
const SEARCH_WINDOW_MAX_GROWTH = 4;
/**
 * A page's first range gets at least this long, however much of the deadline
 * connecting used. The smallest range is only given up on after this long.
 */
export const SEARCH_FIRST_WINDOW_MS = 10_000;
/** The share of the time left that the next range may be expected to take. */
const SEARCH_WINDOW_TIME_SHARE = 0.75;
/**
 * The most UIDs and UID ranges a later search lists instead of searching the
 * range again. Matches of a date range are mostly consecutive, so few ranges.
 */
const SEARCH_NARROW_RANGES = 200;

export type ReadDates = 'folder' | 'all';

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
  /**
   * Where later pages read dates instead of having the server search them: in this folder, when that search took
   * long, or in every folder, when the server refused it or never answered.
   */
  readDates?: ReadDates;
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
 *
 * When arrival dates come first and are read from the messages, they are read
 * in ranges of their own, which grow at their own pace. The other criteria are
 * then searched only among the messages with matching dates, so a stretch of
 * the folder outside the dates costs a few reads however long it is.
 *
 * A server that sends dates slowly, such as iCloud's, can still need minutes to
 * send a large folder's. Unless searchDates is 'never', once reading has taken
 * a while and most of the folder is left, the server searches the dates of the
 * rest in one command.
 */
export async function searchWindows(
  client: ImapFlow,
  searches: SearchObject[],
  folder: {
    topUid: number;
    openTop: boolean;
    minSpan: number;
    maxSpan: number;
    byFetch: FetchAnswers;
    /** Whether the server may search dates: never, once reading them proves slow, or before reading any. */
    searchDates: 'never' | 'later' | 'first';
    /** Told of every message read for its arrival date. */
    onDate?: (uid: number, arrived: number) => void;
  },
  time: { deadlineAt: number; raceDeadline: boolean; firstRangeMs: number },
  read: (uids: number[], span: number, nextUpper: number) => Promise<boolean>,
  firstSpan: number,
  signal?: AbortSignal,
): Promise<SearchWindows> {
  // Some servers, such as Yahoo's, take as long to search a few messages as many, so a slow range only shrinks
  // to the usual smallest. A range goes below it only after a range that size never answered in a page's first
  // range time, or grows from one that did. Those ranges may shrink to the search's own smallest.
  const floorOf = (current: number) => (current < SEARCH_WINDOW_MIN_UIDS ? folder.minSpan : SEARCH_WINDOW_MIN_UIDS);
  // Took is how long the range's commands took, and expected how long they take when none can be skipped or
  // cut short because an earlier one matched little.
  const resized = (current: number, range: { slowest: number; took: number; expected: number; full: boolean }) => {
    if (range.slowest > SEARCH_WINDOW_TARGET_MS || range.took > SEARCH_WINDOW_TOTAL_MS)
      return Math.max(floorOf(current), Math.floor(current / 2));
    if (!range.full) return current;
    const room = Math.min(SEARCH_WINDOW_TARGET_MS / range.slowest, SEARCH_WINDOW_TOTAL_MS / range.expected);
    return Math.min(folder.maxSpan, current * Math.max(1, Math.min(SEARCH_WINDOW_MAX_GROWTH, Math.floor(room))));
  };
  // How much of the next range the time left allows, or undefined when that is less than the smallest range.
  const fitted = (next: number, msPerUid: number) => {
    if (msPerUid <= 0) return next;
    const fits = Math.floor(((time.deadlineAt - Date.now()) * SEARCH_WINDOW_TIME_SHARE) / msPerUid);
    return fits < floorOf(next) ? undefined : Math.min(next, fits);
  };
  // The UID to read dates down to so that the next read holds as many messages as the usual range has UIDs, once most
  // UIDs of the last one had no message. Reads of mostly empty ranges say little about how long messages take, so it
  // holds no more than four times the most read at once. 0 when the server doesn't say, and undefined when it took
  // too long to.
  const belowGap = async (): Promise<number | undefined> => {
    if (!dateRows || dateRows.perUid >= DATE_GAP_ROWS_PER_UID) return 0;
    const rows = Math.min(dateSpan, SEARCH_WINDOW_MAX_GROWTH * Math.max(dateRows.most, SEARCH_WINDOW_TEXT_UIDS));
    let uid: number | undefined = 1;
    if (dateRows.left > rows) {
      if (!probes) return 0;
      const asked = client
        .fetchOne(String(dateRows.left - rows + 1), { uid: true })
        .then((message) => (message ? message.uid : 0))
        .catch(() => 0);
      uid = await (time.raceDeadline ? untilDeadline(client, asked, time.deadlineAt) : asked);
    }
    if (uid) dateSpan = rows;
    else probes = false;
    return uid;
  };
  const dates = searches.length > 1 && answeredByFetch(searches[0]!, folder.byFetch) ? searches[0] : undefined;
  const criteria = dates ? searches.slice(1) : searches;
  let span = firstSpan;
  let msPerUid = 0;
  let dateSpan = firstSpan;
  let dateMsPerUid = 0;
  let dateReadMs = 0;
  // How many messages are below the lowest one whose date was read, from its message number, the most in one read,
  // and how many the last read had for each UID. A folder can have far more UIDs than messages, since those of deleted or moved mail
  // aren't used again, so UIDs alone don't say how much is left.
  let dateRows: { left: number; most: number; perUid: number } | undefined =
    folder.openTop && client.mailbox ? { left: client.mailbox.exists, most: 0, perUid: 1 } : undefined;
  let probes = true;
  let noneDated = false;
  /** About how long it takes to read the dates that are left. */
  const dateReadMsLeft = () => dateMsPerUid * Math.min(upper, dateRows?.left ?? upper);
  let searchDates = folder.searchDates !== 'never' && time.raceDeadline;
  let readDates: ReadDates | undefined;
  const ended = (windows: SearchWindows): SearchWindows => (readDates ? { ...windows, readDates } : windows);
  // The messages with matching dates that are left to search, newest first, down to the lowest UID whose date was read.
  let dated: { uids: number[]; lower: number } | undefined;
  let upper = folder.topUid;
  let open = folder.openTop;
  let finished = 0;
  while (upper >= 1) {
    signal?.throwIfAborted();
    const started = Date.now();
    let raceUntil = finished ? time.deadlineAt : Math.max(time.deadlineAt, started + time.firstRangeMs);
    const ask = (search: SearchObject, eachRow?: OnRow) => {
      const onRow: OnRow = (seq, uid, arrived) => {
        eachRow?.(seq, uid, arrived);
        folder.onDate?.(uid, arrived);
      };
      return searchStep(async () =>
        time.raceDeadline
          ? searchUntil(client, search, raceUntil, folder.byFetch, onRow)
          : matchingUids(client, search, folder.byFetch, onRow),
      );
    };
    let datesAsked = false;
    const abandoned = (asked: number, askedAt: number): SearchWindows => {
      // After the first range, or once the server searched the dates, getting the dates may have used most of the
      // time, which says nothing about how long the search takes.
      const waited = Date.now() - (finished || datesAsked ? askedAt : started);
      // The first range of a page had as long as any range gets. When even the usual smallest range never
      // answered in that time, a search that can go smaller starts the next page at its own smallest.
      const hadFullTime = !finished && time.firstRangeMs > 0 && waited >= time.firstRangeMs;
      const next =
        hadFullTime && asked <= SEARCH_WINDOW_MIN_UIDS
          ? folder.minSpan
          : Math.max(floorOf(asked), Math.floor(asked / 4));
      return ended({
        // A range cut off as it started says nothing about the server's pace.
        span: waited >= SEARCH_WINDOW_TARGET_MS ? Math.min(span, next) : span,
        ...(open ? {} : { upperUid: upper }),
        abandoned: true,
        stuck: hadFullTime && asked <= folder.minSpan,
      });
    };
    // A range ending in * always includes the folder's last message, even one below the range.
    const from = (lower: number, uids: number[]) => (open ? uids.filter((uid) => uid >= lower) : uids);

    let lower = Math.max(1, upper - span + 1);
    let matches: number[] | undefined;
    if (dates) {
      if (
        !dated &&
        searchDates &&
        (folder.searchDates === 'first' ||
          (dateReadMs >= DATE_SEARCH_AFTER_MS && dateReadMsLeft() > SEARCH_WINDOW_TARGET_MS)) &&
        time.deadlineAt - started >= DATE_SEARCH_MIN_MS
      ) {
        searchDates = false;
        datesAsked = true;
        try {
          const rest = { ...dates, uid: `1:${open ? '*' : upper}` };
          const answer = await searchStep(() => searchDatesUntil(client, rest, time.deadlineAt));
          const took = Date.now() - started;
          if (answer === undefined) {
            // A search cut off sooner than a page's first range may only have started late, so other folders try it.
            readDates = took >= SEARCH_FIRST_WINDOW_MS ? 'all' : 'folder';
            return ended({ span, ...(open ? {} : { upperUid: upper }), abandoned: true });
          }
          // Asking again on later pages only pays when reading takes longer.
          if (took >= DATE_SEARCH_MIN_MS && took > dateReadMsLeft()) readDates = 'folder';
          dated = { uids: answer.sort((a, b) => b - a), lower: 1 };
        } catch (error) {
          signal?.throwIfAborted();
          readDates = 'all';
          // The page keeps what it has, and the next one goes on without that search.
          if (client.usable === false) return ended({ span, ...(open ? {} : { upperUid: upper }), abandoned: true });
          if (!(error instanceof SearchRefusedError)) throw error;
        }
      }
      if (!dated) {
        const fits = finished ? fitted(dateSpan, dateMsPerUid) : dateSpan;
        if (fits === undefined) return ended({ span, upperUid: upper, timedOut: true });
        dateSpan = fits;
        const lowest = noneDated ? await belowGap() : 0;
        if (lowest === undefined) return abandoned(dateSpan, started);
        const dateLower = Math.max(1, Math.min(upper - dateSpan + 1, lowest || upper));
        const readStarted = Date.now();
        let count = 0;
        let first = Infinity;
        const answer = await ask({ ...dates, uid: `${dateLower}:${open ? '*' : upper}` }, (seq) => {
          count += 1;
          if (seq > 0) first = Math.min(first, seq);
        });
        if (answer === undefined) return abandoned(dateSpan, started);
        dated = { uids: from(dateLower, answer).sort((a, b) => b - a), lower: dateLower };
        noneDated = !dated.uids.length;
        const took = Date.now() - readStarted;
        const perUid = count / (upper - dateLower + 1);
        if (first < Infinity) dateRows = { left: first - 1, most: Math.max(count, dateRows?.most ?? 0), perUid };
        else if (dateRows) dateRows.perUid = perUid;
        // A read below a gap covers more UIDs than dateSpan, but no more messages.
        dateMsPerUid = took / dateSpan;
        dateReadMs += took;
        dateSpan = resized(dateSpan, { slowest: took, took, expected: took, full: true });
      }
      if (!dated.uids.length) {
        finished += 1;
        upper = dated.lower - 1;
        open = false;
        dated = undefined;
        if (upper >= 1 && Date.now() >= time.deadlineAt) return ended({ span, upperUid: upper, timedOut: true });
        continue;
      }
      const fits = fitted(span, msPerUid);
      if (fits === undefined) return ended({ span, upperUid: upper, timedOut: true });
      span = fits;
      matches = datedRange(dated.uids, span);
      upper = matches[0]!;
      lower = matches.at(-1)!;
      dated.uids = dated.uids.slice(matches.length);
    }
    // A later word's search that can't list the matches so far covers all of these.
    const { uid } = narrowed({ uid: `${lower}:${open ? '*' : upper}` }, matches);
    const listed = matches !== undefined && uidRanges(matches).length <= SEARCH_NARROW_RANGES;
    const covered = matches === undefined ? span : listed ? matches.length : upper - lower + 1;
    // A range the dates cut short may shrink the next one but not grow it. A few messages say little about how
    // long a full range takes.
    const full = covered >= span / 2;
    const searchStarted = Date.now();
    // The server's search of the dates came out of the time of the page's first range. When the next page would ask for
    // that search again, a range too slow for what's left would never shrink enough, or be given up on, and every page
    // would come back empty. So it gets a first range's time of its own. A long search of the dates isn't repeated.
    if (datesAsked && !readDates && !finished) raceUntil = Math.max(raceUntil, searchStarted + time.firstRangeMs);
    let slowest = 0;
    for (const search of criteria) {
      const asked = Date.now();
      const answer = await ask(narrowed({ ...search, uid }, matches));
      if (answer === undefined) return abandoned(span, searchStarted);
      slowest = Math.max(slowest, Date.now() - asked);
      const range = from(lower, answer);
      const inRange = new Set(range);
      matches = matches === undefined ? range : matches.filter((uid) => inRange.has(uid));
      if (!matches.length) break;
    }
    finished += 1;
    // The search's own time, before the reader's, sets the pace. A word that matched little leaves little to
    // search for the next one, but it may match everything in the next range.
    const took = Date.now() - searchStarted;
    const expected = Math.max(took, slowest * criteria.length);
    msPerUid = full ? expected / covered : Math.max(msPerUid, expected / span);
    span = resized(span, { slowest, took, expected, full });
    if (dated && !dated.uids.length) {
      lower = dated.lower;
      dated = undefined;
    }
    upper = lower - 1;
    open = false;
    const done = matches?.length
      ? await read(
          matches.sort((a, b) => b - a),
          span,
          upper,
        )
      : false;
    if (done) return ended({ span });
    if (upper < 1) break;
    const fits = Date.now() >= time.deadlineAt ? undefined : fitted(span, msPerUid);
    if (fits === undefined) return ended({ span, upperUid: upper, timedOut: true });
    span = fits;
  }
  return ended({ span });
}

/**
 * Which searches read the folder's messages instead of asking the server: none, those with no criteria but a
 * UID range, or also those with dates, which each message's arrival date answers.
 */
export type FetchAnswers = 'none' | 'unfiltered' | 'dates';

export function answeredByFetch(search: SearchObject, byFetch: FetchAnswers): boolean {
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
export async function matchingUids(
  client: ImapFlow,
  search: SearchObject,
  byFetch: FetchAnswers,
  onRow?: OnRow,
): Promise<number[]> {
  if (!answeredByFetch(search, byFetch)) return searchUids(client, search);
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
    const arrived = message.internalDate === undefined ? NaN : new Date(message.internalDate).getTime();
    onRow?.(message.seq, message.uid, arrived);
    // The dates are a day wider than the query's, and each listed message is checked against its exact
    // range. A response without the arrival date asked for is another client's flag change.
    if (dated) {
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
