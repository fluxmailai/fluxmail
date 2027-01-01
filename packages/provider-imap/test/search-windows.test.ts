import type { ImapFlow, SearchObject } from 'imapflow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SEARCH_FIRST_WINDOW_MS, SEARCH_WINDOW_MAX_UIDS, searchWindows } from '../src/searchWindows.js';

const DAY = 86_400_000;
const START = Date.UTC(2026, 0, 1);

interface Folder {
  /** The UIDs the folder holds, lowest first. */
  uids: number[];
  /** The day each message arrived, counted from January 1. */
  dayOf?: (uid: number) => number;
  /** Whether a message has a word. Every message has every word without it. */
  has?: (uid: number, word: string) => boolean;
  /** How long the server takes to answer any command. */
  latencyMs?: number;
  /** How long it takes to search one message. */
  msPerMessage?: number;
  /** How long it takes to search text, however many messages. */
  textMs?: number;
  /** How long it takes to read arrival dates, or never. */
  datesMs?: number;
  /** How long it takes to read one message's arrival date. */
  msPerDate?: number;
  /** How long it takes to search arrival dates, or what it does instead. */
  dateSearchMs?: number | 'refused' | 'dropped';
  /** Ends a search without a result when nothing matches, or every time. */
  silent?: 'empty' | 'always';
  /** Whether it refuses to say which UID a message number has. */
  refusesProbes?: boolean;
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

/** The folder's messages that a UID set names, lowest first. */
function named(uids: number[], set: string): number[] {
  const last = uids.at(-1)!;
  const bounds = set.split(',').map((part) => {
    const [from, to = from] = part.split(':').map((bound) => (bound === '*' ? last : Number(bound)));
    return { from: Math.min(from!, to!), to: Math.max(from!, to!) };
  });
  const wanted = new Set(bounds.flatMap(({ from, to }) => range(from, to)));
  return uids.filter((uid) => wanted.has(uid));
}

/** A mail server that is slow by its distance, by what it reads, or both. */
function server({
  uids,
  dayOf = () => 0,
  has = () => true,
  latencyMs = 0,
  msPerMessage = 0,
  textMs = 0,
  datesMs = 0,
  msPerDate = 0,
  dateSearchMs = 0,
  silent,
  refusesProbes = false,
}: Folder) {
  const dates: string[] = [];
  const dateSearches: string[] = [];
  const probes: string[] = [];
  const searches: { uid: string; word: string; messages: number }[] = [];
  const after = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const client = {
    usable: true,
    mailbox: { exists: uids.length },
    on: vi.fn(),
    off: vi.fn(),
    async search(query: SearchObject) {
      const set = String(query.uid);
      const covered = named(uids, set);
      if (query.text === undefined) {
        dateSearches.push(set);
        await after(latencyMs + (typeof dateSearchMs === 'string' ? 0 : dateSearchMs));
        if (dateSearchMs === 'dropped') {
          client.usable = false;
          throw Object.assign(new Error('Connection not available'), { code: 'NoConnection' });
        }
        if (dateSearchMs === 'refused') return false;
        const arrived = (uid: number) => START + dayOf(uid) * DAY;
        const fits = (uid: number, { since, before }: SearchObject) =>
          (since === undefined || arrived(uid) >= Number(since)) &&
          (before === undefined || arrived(uid) < Number(before));
        const matched = covered.filter(
          (uid) => fits(uid, query) && (query.or ?? [{}]).some((either) => fits(uid, either)),
        );
        if (silent === 'always' || (silent === 'empty' && !matched.length))
          throw Object.assign(new Error('The SEARCH answer could not be read in full'), {
            code: 'InvalidSearchResponse',
            details: { problems: ['no answer'] },
          });
        return matched;
      }
      const word = String(query.text);
      searches.push({ uid: set, word, messages: covered.length });
      await after(latencyMs + textMs + covered.length * msPerMessage);
      return covered.filter((uid) => has(uid, word));
    },
    async fetchOne(number: string) {
      probes.push(number);
      await after(latencyMs);
      if (refusesProbes) return false;
      return { uid: uids[Number(number) - 1], seq: Number(number) };
    },
    async *fetch(set: string) {
      dates.push(set);
      const read = named(uids, set);
      const first = read.length ? uids.indexOf(read[0]!) + 1 : 0;
      await after(latencyMs + datesMs + read.length * msPerDate);
      for (const [index, uid] of read.entries())
        yield { uid, seq: first + index, internalDate: new Date(START + dayOf(uid) * DAY) };
    },
  };
  return { client: client as unknown as ImapFlow, dates, dateSearches, searches };
}

interface Search {
  words: string[];
  after?: number;
  before?: number;
  span?: number;
  budgetMs?: number;
  searchDates?: 'never' | 'later' | 'first';
  /** The highest UID left to search, when a page before it searched the rest. */
  upperUid?: number;
}

/** Search every range of a folder, and return what the reader was given. */
async function searchFolder(
  folder: Folder,
  { words, after, before, span = 500, budgetMs = 15_000, searchDates = 'never', upperUid }: Search,
) {
  const { client, dates, dateSearches, searches } = server(folder);
  const limits = {
    ...(after === undefined ? {} : { since: new Date(START + after * DAY) }),
    ...(before === undefined ? {} : { before: new Date(START + before * DAY) }),
  };
  const found: number[] = [];
  const started = Date.now();
  let tookMs = 0;
  const pending = searchWindows(
    client,
    [...(Object.keys(limits).length ? [{ all: true, ...limits }] : []), ...words.map((text) => ({ ...limits, text }))],
    {
      topUid: upperUid ?? folder.uids.at(-1)!,
      openTop: upperUid === undefined,
      minSpan: 50,
      maxSpan: SEARCH_WINDOW_MAX_UIDS,
      byFetch: 'dates',
      searchDates,
    },
    { deadlineAt: Date.now() + budgetMs, raceDeadline: true, firstRangeMs: SEARCH_FIRST_WINDOW_MS },
    async (uids) => {
      found.push(...uids);
      return false;
    },
    span,
  );
  pending.finally(() => (tookMs = Date.now() - started)).catch(() => {});
  await vi.runAllTimersAsync();
  return { result: await pending, tookMs, found, dates, dateSearches, searches };
}

/** Search a folder as a client that reads every page does, for up to 60 pages. */
async function searchPages(folder: Folder, search: Search) {
  const found: number[] = [];
  let next = search;
  for (let pages = 1; pages <= 60; pages += 1) {
    const { result, found: onPage } = await searchFolder(folder, next);
    found.push(...onPage);
    if (result.stuck) return { found, pages, end: 'stuck' };
    if (!result.abandoned && !result.timedOut) return { found, pages, end: 'done' };
    next = {
      ...search,
      span: result.span,
      upperUid: result.upperUid,
      searchDates: result.readDates ? 'never' : next.searchDates,
    };
  }
  return { found, pages: 60, end: 'more' };
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('searchWindows on a mail server that takes 300 ms to answer any command', () => {
  // 20,000 messages, 100 a day.
  const far = { uids: range(1, 20_000), dayOf: (uid: number) => Math.floor((uid - 1) / 100), latencyMs: 300 };

  it('grows the ranges of a query with several words', async () => {
    const { result, found, searches } = await searchFolder(
      { ...far, has: (uid) => uid % 500 === 37 },
      { words: ['overdue', 'invoice'] },
    );

    expect(found).toEqual(range(0, 39).map((index) => 19_537 - index * 500));
    expect(result.timedOut).toBeUndefined();
    expect(searches.filter(({ word }) => word === 'overdue').map(({ uid }) => uid)).toEqual([
      '19501:*',
      '17501:19500',
      '9501:17500',
      '1:9500',
    ]);
    expect(searches).toHaveLength(8);
  });

  it('grows the ranges of a server that takes longer than a quarter of the target', async () => {
    const { result, searches } = await searchFolder(
      { ...far, latencyMs: 600, has: () => false },
      { words: ['invoice'] },
    );

    expect(result.timedOut).toBeUndefined();
    // A range grows threefold at 600 ms, so it stays within 2 seconds even if the time was all spent reading.
    expect(searches.map(({ messages }) => messages)).toEqual([500, 1_500, 4_500, 13_500]);
  });

  it('passes mail outside the dates in a few reads', async () => {
    // Days 30 to 39 hold UIDs 3,001 to 4,000, and most of the folder is newer.
    const { result, found, dates, searches } = await searchFolder(
      { ...far, has: (uid) => uid % 500 === 37 },
      { words: ['invoice'], after: 30, before: 40 },
    );

    expect(found).toEqual([3_537, 3_037]);
    expect(result).toEqual({ span: expect.any(Number) });
    expect(dates).toEqual(['19501:*', '17501:19500', '9501:17500', '1:9500']);
    // Only messages from those days are searched.
    expect(searches.map(({ uid }) => uid)).toEqual(['3501:4000', '3001:3500']);
  });

  it('finds mail from the dates below mail that arrived earlier', async () => {
    // Every tenth hundred messages came from an older mailbox.
    const moved = (uid: number) => uid % 1_000 < 100;
    const { found, searches } = await searchFolder(
      {
        ...far,
        dayOf: (uid) => (moved(uid) ? 0 : far.dayOf(uid)),
        has: (uid) => uid % 500 === 37,
      },
      { words: ['invoice'], after: 100 },
    );

    expect(found).toEqual(
      range(0, 19)
        .map((index) => 19_537 - index * 500)
        .filter((uid) => !moved(uid)),
    );
    expect(searches.length).toBeLessThan(5);
  });

  it('grows the ranges of a folder where every other message was deleted', async () => {
    const { found, searches } = await searchFolder(
      { ...far, uids: range(1, 10_000).map((index) => index * 2), has: (uid) => uid % 5_000 === 0 },
      { words: ['invoice'], after: 0 },
    );

    expect(found).toEqual([20_000, 15_000, 10_000, 5_000]);
    // Their UIDs are too spread out to list, so each search names the range.
    expect(searches.some(({ uid }) => /^\d+:\d+$/.test(uid))).toBe(true);
    expect(searches.length).toBeLessThan(9);
  });
});

describe('searchWindows on a mail server that reads every message to search it', () => {
  it('searches no more messages at once than it has answered for', async () => {
    // The dates are read at once, and searching the first range takes 1.5 seconds.
    const { found, searches } = await searchFolder(
      { uids: range(1, 20_000), msPerMessage: 3, has: (uid) => uid === 19_000 },
      { words: ['invoice'], after: 0 },
    );

    expect(found).toEqual([19_000]);
    expect(Math.max(...searches.map(({ messages }) => messages))).toBe(500);
  });

  it('searches later words only among the dates when the matches are too spread out to list', async () => {
    // Runs of five messages from the dates, forty UIDs apart, and every other one has the first word.
    const { searches } = await searchFolder(
      {
        uids: range(1, 20_000),
        msPerMessage: 3,
        dayOf: (uid) => (uid % 40 < 5 ? 1 : 0),
        has: (uid, word) => word === 'invoice' || uid % 2 === 0,
      },
      { words: ['overdue', 'invoice'], after: 1, span: 1_000 },
    );

    expect(searches.some(({ word }) => word === 'invoice')).toBe(true);
    expect(Math.max(...searches.map(({ messages }) => messages))).toBeLessThanOrEqual(1_000);
  });

  it('keeps the range size after a range with few messages from the dates', async () => {
    // The newest day holds ten messages and the day before it none, so ten messages are searched first.
    const { searches } = await searchFolder(
      { uids: range(1, 5_000), msPerMessage: 3, dayOf: (uid) => (uid > 4_990 || uid <= 4_000 ? 1 : 0) },
      { words: ['invoice'], after: 1 },
    );

    expect(searches.map(({ messages }) => messages).slice(0, 3)).toEqual([10, 500, 500]);
  });
});

describe('searchWindows sizes a range by what its searches could cost', () => {
  const uids = range(1, 20_000);
  const words = (count: number) => Array.from({ length: count }, (_, index) => `word${index}`);

  it('does not grow after searching a few scattered messages from the dates', async () => {
    // Every tenth message is from the dates, so 50 listed messages stand for 500 UIDs.
    const { result, searches } = await searchFolder(
      { uids, msPerMessage: 3, dayOf: (uid) => (uid % 10 === 0 ? 1 : 0), has: () => false },
      { words: ['invoice'], after: 1 },
    );

    expect(result).toEqual({ span: expect.any(Number) });
    expect(Math.max(...searches.map(({ messages }) => messages))).toBeLessThanOrEqual(500);
  });

  it('leaves the next page a range that all of its words can finish', async () => {
    // Each word takes 0.9 seconds for 500 messages, and every message has every word.
    const page = await searchFolder({ uids, msPerMessage: 1.8 }, { words: words(10) });

    expect(page.result).toMatchObject({ timedOut: true });
    expect(page.result.span * 1.8 * 10).toBeLessThan(SEARCH_FIRST_WINDOW_MS);
    expect(page.found.length).toBeGreaterThanOrEqual(500);
  });

  it('does not start a search that reading the dates left no time for', async () => {
    const { result } = await searchFolder(
      { uids, msPerMessage: 3, datesMs: 1_600, dayOf: (uid) => (uid % 4_000 < 1_000 ? 1 : 0), has: () => false },
      { words: ['invoice'], after: 1 },
    );

    expect(result).toEqual({ span: 500, upperUid: expect.any(Number), timedOut: true });
  });

  it('counts the words it skipped when the first one matched nothing', async () => {
    // Mail above 19,500 has no first word. Below it, both words match everything.
    const { result, searches } = await searchFolder(
      { uids, msPerMessage: 1.8, has: (uid, word) => word === 'word1' || uid <= 19_500 },
      { words: words(2), budgetMs: 3_900 },
    );

    expect(result.abandoned).toBeUndefined();
    expect(searches.map(({ word }) => word)).toEqual(['word0', 'word0', 'word1']);
  });
});

describe('searchWindows when arrival dates never come', () => {
  const stalled = { uids: range(1, 20_000), datesMs: 60_000 };

  it('starts the next page with a smaller range, then reports that it is stuck', async () => {
    const sizes: { span: number; stuck?: boolean }[] = [];
    let span = 500;
    for (let page = 0; page < 3; page++) {
      const { result, searches } = await searchFolder(stalled, { words: ['invoice'], after: 0, span });
      expect(result.abandoned).toBe(true);
      expect(result.upperUid).toBeUndefined();
      expect(searches).toEqual([]);
      span = result.span;
      sizes.push({ span, stuck: result.stuck });
    }

    expect(sizes).toEqual([
      { span: 250, stuck: false },
      { span: 50, stuck: false },
      { span: 50, stuck: true },
    ]);
  });
});

describe('searchWindows in a folder with far more UIDs than messages', () => {
  it('jumps a gap to the mail below it', async () => {
    // UIDs 1,001 to 899,999 are gone.
    const uids = [...range(1, 1_000), ...range(900_000, 900_999)];
    const { result, found, dates } = await searchFolder(
      { uids, dayOf: (uid) => (uid <= 1_000 ? 10 : 50), has: (uid) => uid === 400, latencyMs: 700 },
      { words: ['invoice'], after: 5, before: 15 },
    );

    expect(found).toEqual([400]);
    expect(result.timedOut).toBeUndefined();
    expect(dates.length).toBeLessThan(5);
  });

  it('jumps a gap at the top of the folder', async () => {
    // The newest mail, up to UID 900,000, was moved. The folder's last UID is still the highest it ever had.
    const uids = [...range(1, 1_000), 900_000];
    const { found, dates } = await searchFolder(
      { uids, dayOf: (uid) => (uid <= 1_000 ? 10 : 50), has: (uid) => uid === 400, latencyMs: 700 },
      { words: ['invoice'], after: 5, before: 15 },
    );

    expect(found).toEqual([400]);
    expect(dates.length).toBeLessThan(4);
  });

  it('keeps its usual ranges when the server does not say what is below a gap', async () => {
    const folder = { uids: range(1, 6_000).map((index) => index * 100), latencyMs: 300, refusesProbes: true };
    const { result, dates } = await searchFolder(folder, { words: ['invoice'], after: 100 });

    expect(result.timedOut).toBeUndefined();
    expect(dates.length).toBeLessThan(25);
  });

  it('passes the UIDs of deleted mail in a few reads', async () => {
    // One message in 100 is left of 600,000. Every read takes 700 ms.
    const { result, found, dates } = await searchFolder(
      { uids: range(1, 6_000).map((index) => index * 100), dayOf: (uid) => uid / 10_000, latencyMs: 700 },
      { words: ['invoice'], after: 100 },
    );

    expect(found).toEqual([]);
    expect(result.timedOut).toBeUndefined();
    expect(dates.length).toBeLessThan(12);
  });
});

describe('searchWindows in a folder with a gap above most of its messages', () => {
  it('gets well into the mail below the gap within a short page', async () => {
    const uids = [...range(1, 100_000), ...range(500_001, 501_000)];
    const { result } = await searchFolder(
      { uids, latencyMs: 100, msPerDate: 0.2 },
      { words: ['invoice'], after: 100, budgetMs: 4_000 },
    );

    expect(result.upperUid).toBeLessThan(90_000);
  });

  it('keeps the usual ranges in a slow folder without gaps', async () => {
    for (const msPerDate of [0.4, 0.75]) {
      const { result } = await searchFolder(
        { uids: range(1, 100_000), msPerDate },
        { words: ['invoice'], after: 100, span: 2_000, budgetMs: 7_000 },
      );
      expect(result.abandoned).toBeUndefined();
    }
  });

  it('reads no more dates at once below the gap than elsewhere', async () => {
    // UIDs 100,001 to 500,000 are gone, and 100,000 messages are below them. A date takes 0.1 ms to read.
    const uids = [...range(1, 100_000), ...range(500_001, 501_000)];
    const { result, dates } = await searchFolder(
      { uids, latencyMs: 100, msPerDate: 0.1 },
      { words: ['invoice'], after: 100, budgetMs: 13_000 },
    );

    expect(result.abandoned).toBeUndefined();
    const held = dates.map((set) => named(uids, set).length);
    expect(Math.max(...held)).toBeLessThanOrEqual(32_000);
  });
});

describe('searchWindows on a mail server that sends arrival dates slowly', () => {
  // 100,000 messages, 1,000 a day. Reading every date takes 20 seconds.
  const slowDates = {
    uids: range(1, 100_000),
    dayOf: (uid: number) => Math.floor((uid - 1) / 1_000),
    has: (uid: number) => uid % 10_000 === 5_000,
    latencyMs: 150,
    msPerDate: 0.2,
  };

  it('has the server search the dates of the rest of the folder', async () => {
    const { result, found, dateSearches, searches } = await searchFolder(slowDates, {
      words: ['invoice'],
      after: 20,
      before: 30,
      searchDates: 'later',
    });

    expect(found).toEqual([25_000]);
    expect(result).toEqual({ span: expect.any(Number) });
    expect(dateSearches).toEqual([expect.stringMatching(/^1:\d+$/)]);
    // Only messages from those days are searched for the word.
    expect(searches.reduce((total, { messages }) => total + messages, 0)).toBe(10_000);
  });

  it('finds the matches in the ranges it read before that search, and each match once', async () => {
    const { result, found } = await searchFolder(slowDates, { words: ['invoice'], after: 0, searchDates: 'later' });

    expect(result.timedOut).toBeUndefined();
    expect(found).toEqual(range(0, 9).map((index) => 95_000 - index * 10_000));
  });

  it('keeps reading them when the server only lists dates', async () => {
    const { result, dateSearches } = await searchFolder(slowDates, { words: ['invoice'], after: 100 });

    expect(result.timedOut).toBe(true);
    expect(dateSearches).toEqual([]);
  });

  it('has later pages read the dates when the server never answers that search', async () => {
    const { result, dates } = await searchFolder(
      { ...slowDates, dateSearchMs: 60_000 },
      { words: ['invoice'], after: 100, searchDates: 'later' },
    );

    const lowestRead = Number(dates.at(-1)!.split(':')[0]);
    expect(result).toEqual({ span: 500, upperUid: lowestRead - 1, abandoned: true, readDates: 'all' });
  });

  it('goes on reading them when the server refuses that search', async () => {
    const { result, dates, dateSearches } = await searchFolder(
      { ...slowDates, uids: range(1, 40_000), dateSearchMs: 'refused' },
      { words: ['invoice'], after: 100, searchDates: 'later' },
    );

    expect(result).toEqual({ span: 500, readDates: 'all' });
    expect(dateSearches).toHaveLength(1);
    expect(dates.at(-1)).toMatch(/^1:/);
  });

  it.each([
    ['after', { after: 100 }],
    ['before', { before: 0 }],
    ['between', { after: 200, before: 300 }],
  ])('takes a search that ends without a result as no mail %s those dates', async (_name, dates) => {
    const { result, found, dateSearches, tookMs } = await searchFolder(
      { ...slowDates, silent: 'empty' },
      { words: ['invoice'], ...dates, searchDates: 'later' },
    );

    expect(result).toEqual({ span: 500 });
    expect(found).toEqual([]);
    // The second asks for the mail outside the dates.
    expect(dateSearches).toHaveLength(2);
    expect(tookMs).toBeLessThan(5_000);
  });

  it('finds mail from the dates on a server that gives no result when there is none', async () => {
    const { found, dateSearches } = await searchFolder(
      { ...slowDates, silent: 'empty' },
      { words: ['invoice'], after: 20, before: 30, searchDates: 'later' },
    );

    expect(found).toEqual([25_000]);
    expect(dateSearches).toHaveLength(1);
  });

  it('reads the dates when the server gives no result for the other dates either', async () => {
    const { result, found, dates } = await searchFolder(
      { ...slowDates, uids: range(1, 40_000), silent: 'always' },
      { words: ['invoice'], after: 20, before: 30, searchDates: 'later' },
    );

    expect(found).toEqual([25_000]);
    expect(result).toEqual({ span: expect.any(Number), readDates: 'all' });
    expect(dates.at(-1)).toMatch(/^1:/);
  });

  it('has later pages read the dates of a folder where that takes less time', async () => {
    const { result, found } = await searchFolder(
      { ...slowDates, uids: range(1, 30_000), dateSearchMs: 8_000 },
      { words: ['invoice'], after: 20, before: 30, searchDates: 'later' },
    );

    expect(found).toEqual([25_000]);
    expect(result).toEqual({ span: expect.any(Number), readDates: 'folder' });
  });

  it('lets a later page try again when that search started late', async () => {
    const { result } = await searchFolder(
      { ...slowDates, dateSearchMs: 7_000 },
      { words: ['invoice'], after: 100, budgetMs: 7_500, searchDates: 'later' },
    );

    expect(result).toEqual({ span: 500, upperUid: expect.any(Number), abandoned: true, readDates: 'folder' });
  });

  it('ends the page when the server drops the connection during that search', async () => {
    const { result, dates } = await searchFolder(
      { ...slowDates, dateSearchMs: 'dropped' },
      { words: ['invoice'], after: 100, searchDates: 'later' },
    );

    const lowestRead = Number(dates.at(-1)!.split(':')[0]);
    expect(result).toEqual({ span: 500, upperUid: lowestRead - 1, abandoned: true, readDates: 'all' });
  });

  it('does not count the time of that search against the words after it', async () => {
    const { result } = await searchFolder(
      { ...slowDates, dateSearchMs: 13_000, msPerMessage: 100 },
      { words: ['invoice'], after: 0, span: 50, searchDates: 'first' },
    );

    expect(result).toMatchObject({ abandoned: true, stuck: false });
  });

  it.each([
    { name: 'answered it quickly', dateSearchMs: 4_000, ms: 14_150 },
    { name: 'took long to answer it', dateSearchMs: 6_000, ms: 13_500 },
    { name: 'refused it', dateSearchMs: 'refused' as const, ms: 13_500 },
  ])('gives the words a first range of their own only when the server $name', async ({ dateSearchMs, ms }) => {
    const { result, tookMs } = await searchFolder(
      { ...slowDates, uids: range(1, 1_000), dateSearchMs, textMs: 60_000 },
      { words: ['invoice'], after: 0, budgetMs: 13_500, searchDates: 'first' },
    );

    expect(result.abandoned).toBe(true);
    expect(tookMs).toBe(ms);
  });

  it('may ask for it before reading any dates', async () => {
    const { result, found, dates } = await searchFolder(slowDates, {
      words: ['invoice'],
      after: 20,
      before: 30,
      searchDates: 'first',
    });

    expect(found).toEqual([25_000]);
    expect(result.abandoned).toBeUndefined();
    expect(dates).toEqual([]);
  });

  it('does not ask for that search with little time left', async () => {
    const { result, dateSearches } = await searchFolder(
      { ...slowDates, dateSearchMs: 4_000 },
      { words: ['invoice'], after: 100, budgetMs: 5_500, searchDates: 'later' },
    );

    expect(dateSearches).toEqual([]);
    expect(result.timedOut).toBe(true);
  });

  // 1,000 messages left in a folder that has used 100,000 UIDs, whose dates the server searches first. The connection
  // and that search leave less than a page's first range gets.
  const spread = { uids: range(1, 1_000).map((index) => index * 100), has: (uid: number) => uid === 5_000 };
  const recent = { uids: range(99_001, 100_000), has: (uid: number) => uid === 99_050 };

  it.each([
    { name: 'text slowly', ...spread, msPerMessage: 150, dateSearchMs: 4_500, end: 'done', most: 25 },
    { name: 'recent text slowly', ...recent, msPerMessage: 190, dateSearchMs: 4_500, end: 'done', most: 25 },
    { name: 'any text slowly', ...recent, textMs: 6_000, dateSearchMs: 4_500, budgetMs: 10_000, end: 'done', most: 10 },
    { name: 'text too slowly', ...recent, msPerMessage: 400, dateSearchMs: 4_500, end: 'stuck', most: 5 },
  ])(
    'gets further on later pages when the server searches $name',
    async ({ end, most, budgetMs = 13_500, ...folder }) => {
      const result = await searchPages(
        { ...folder, datesMs: 3_000 },
        { words: ['invoice'], after: 0, budgetMs, searchDates: 'first' },
      );

      expect(result.end).toBe(end);
      expect(result.pages).toBeLessThanOrEqual(most);
      expect(result.found).toEqual(end === 'done' ? folder.uids.filter(folder.has) : []);
    },
  );
});
