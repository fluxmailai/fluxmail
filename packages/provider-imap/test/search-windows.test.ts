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
  /** How long it takes to read arrival dates, or never. */
  datesMs?: number;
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
function server({ uids, dayOf = () => 0, has = () => true, latencyMs = 0, msPerMessage = 0, datesMs = 0 }: Folder) {
  const dates: string[] = [];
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
      const word = String(query.text);
      searches.push({ uid: set, word, messages: covered.length });
      await after(latencyMs + covered.length * msPerMessage);
      return covered.filter((uid) => has(uid, word));
    },
    async *fetch(set: string) {
      dates.push(set);
      await after(latencyMs + datesMs);
      for (const uid of named(uids, set)) yield { uid, internalDate: new Date(START + dayOf(uid) * DAY) };
    },
  };
  return { client: client as unknown as ImapFlow, dates, searches };
}

interface Search {
  words: string[];
  after?: number;
  before?: number;
  span?: number;
  budgetMs?: number;
}

/** Search every range of a folder, and return what the reader was given. */
async function searchFolder(folder: Folder, { words, after, before, span = 500, budgetMs = 15_000 }: Search) {
  const { client, dates, searches } = server(folder);
  const limits = {
    ...(after === undefined ? {} : { since: new Date(START + after * DAY) }),
    ...(before === undefined ? {} : { before: new Date(START + before * DAY) }),
  };
  const found: number[] = [];
  const pending = searchWindows(
    client,
    [...(Object.keys(limits).length ? [{ all: true, ...limits }] : []), ...words.map((text) => ({ ...limits, text }))],
    { topUid: folder.uids.at(-1)!, openTop: true, minSpan: 50, maxSpan: SEARCH_WINDOW_MAX_UIDS, byFetch: 'dates' },
    { deadlineAt: Date.now() + budgetMs, raceDeadline: true, firstRangeMs: SEARCH_FIRST_WINDOW_MS },
    async (uids) => {
      found.push(...uids);
      return false;
    },
    span,
  );
  pending.catch(() => {});
  await vi.runAllTimersAsync();
  return { result: await pending, found, dates, searches };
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
