import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ImapFlow } from 'imapflow';
import { isEmailError, type EmailQuery, type MessageSearchPage, type PageOpts } from '@fluxmail/core';
import { ImapProvider } from '../src/imapProvider.js';
import type { ImapMessageLocation, ImapStateStore } from '../src/types.js';

class MemoryStore implements ImapStateStore {
  rows = new Map<string, ImapMessageLocation>();
  async findById(id: string) {
    return this.rows.get(id);
  }
  async findByLocation() {
    return undefined;
  }
  async findByDraftId() {
    return undefined;
  }
  async listByThreadId() {
    return [];
  }
  async save(row: ImapMessageLocation) {
    this.rows.set(row.id, row);
  }
  async remove(id: string) {
    this.rows.delete(id);
  }
  async invalidateMailbox() {}
}

/** The UIDs a sequence set such as 3501:4000, 3501:* or 7,9 names, up to the folder's last UID. */
function sequenceUids(set: string, last: number): number[] {
  return set.split(',').flatMap((part) => {
    const [from, to = from] = part.split(':').map((value) => (value === '*' ? last : Number(value)));
    const lower = Math.min(from!, to!);
    return Array.from({ length: Math.max(from!, to!) - lower + 1 }, (_, index) => lower + index);
  });
}

const sockets = new Set<Socket>();

interface SlowServer {
  /** Messages in INBOX, with UIDs from 1. */
  messages: number;
  /** UIDs a text search matches. */
  matches: number[];
  /**
   * How long the server reads each message a search covers, like one without a text index. A function gives each
   * message its own cost, like a server that has recent messages' headers cached and reads older ones from disk.
   */
  msPerMessage: number | ((uid: number) => number);
  /** How long the server takes to read each message a FETCH names. It answers at once without it. */
  fetchMsPerMessage?: (uid: number) => number;
  /** How long the server takes to send each message's preview, one after another. It sends them at once without it. */
  previewMsPerMessage?: number | ((uid: number) => number);
  /** Messages with quoted-printable text, whose previews take a fetch of their own. */
  quotedPrintable?: number[];
  /** Drops the connection when this message's preview is asked for. */
  dropOnPreviewOf?: number;
  /**
   * With folder, every search takes as long as one of the whole folder, however few messages it covers,
   * like Yahoo's and AOL's servers.
   */
  searchCost?: 'covered' | 'folder';
  /** The day of January 2026 each message arrived. Every message arrived on the 1st without it. */
  dayOf?: (uid: number) => number;
}

/** A plaintext IMAP server that takes time to answer a search in proportion to the messages it covers. */
async function startServer({
  messages,
  matches,
  msPerMessage,
  fetchMsPerMessage = () => 0,
  previewMsPerMessage = 0,
  quotedPrintable = [],
  dropOnPreviewOf,
  searchCost = 'covered',
  dayOf = () => 1,
}: SlowServer) {
  const searched: string[] = [];
  const connections: Socket[] = [];
  const costOf = typeof msPerMessage === 'number' ? () => msPerMessage : msPerMessage;
  const previewCost = typeof previewMsPerMessage === 'number' ? () => previewMsPerMessage : previewMsPerMessage;
  const cost = (uids: Iterable<number>, perMessage: (uid: number) => number) => {
    let total = 0;
    for (const uid of uids) total += perMessage(uid);
    return total;
  };
  const server: Server = createServer((socket: Socket) => {
    sockets.add(socket);
    connections.push(socket);
    socket.setEncoding('utf8');
    socket.write('* OK [CAPABILITY IMAP4rev1] ready\r\n');
    let buffered = '';
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      let end: number;
      while ((end = buffered.indexOf('\r\n')) >= 0) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        const [tag, ...words] = line.split(' ');
        const command = words.join(' ').toUpperCase();
        const write = (text: string) => {
          if (!socket.destroyed) socket.write(text);
        };
        if (command.startsWith('LIST')) {
          write(`* LIST (\\HasNoChildren) "/" INBOX\r\n${tag} OK done\r\n`);
        } else if (command.startsWith('SELECT') || command.startsWith('EXAMINE')) {
          write(
            `* ${messages} EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT ${messages + 1}] ok\r\n${tag} OK [READ-WRITE] done\r\n`,
          );
        } else if (command.startsWith('UID SEARCH')) {
          const set = / UID (\S+)/.exec(command.slice('UID SEARCH'.length))?.[1] ?? '1:*';
          searched.push(set);
          const covered = new Set(sequenceUids(set, messages));
          const found = matches.filter((uid) => covered.has(uid));
          setTimeout(
            () => write(`* SEARCH ${found.join(' ')}\r\n${tag} OK done\r\n`),
            cost(searchCost === 'folder' ? sequenceUids('1:*', messages) : covered, costOf),
          ).unref();
        } else if (command.startsWith('UID FETCH') && command.includes('BODY.PEEK[TEXT]')) {
          const uids = sequenceUids(words[2]!, messages).sort((a, b) => a - b);
          if (dropOnPreviewOf !== undefined && uids.includes(dropOnPreviewOf)) {
            socket.destroy();
            return;
          }
          for (const [index, uid] of uids.entries()) {
            const text = `Preview ${uid}`;
            setTimeout(
              () => write(`* ${uid} FETCH (UID ${uid} BODY[TEXT]<0> {${text.length}}\r\n${text})\r\n`),
              cost(uids.slice(0, index + 1), previewCost),
            ).unref();
          }
          setTimeout(() => write(`${tag} OK done\r\n`), cost(uids, previewCost)).unref();
        } else if (command.startsWith('FETCH 1:*')) {
          // A small folder's UIDs, which the server knows without reading the messages.
          const rows = sequenceUids('1:*', messages).map((uid) => `* ${uid} FETCH (UID ${uid})\r\n`);
          write(`${rows.join('')}${tag} OK done\r\n`);
        } else if (command.startsWith('UID FETCH')) {
          const uids = sequenceUids(words[2]!, messages);
          const rows = uids.map(
            (uid, index) =>
              `* ${index + 1} FETCH (UID ${uid} FLAGS () ` +
              `INTERNALDATE "${String(dayOf(uid)).padStart(2, '0')}-Jan-2026 12:00:00 +0000" ` +
              `ENVELOPE (NIL "Invoice ${uid}" NIL NIL NIL NIL NIL NIL NIL "<${uid}@example.com>") ` +
              `BODYSTRUCTURE ("TEXT" "PLAIN" NIL NIL NIL "${quotedPrintable.includes(uid) ? 'QUOTED-PRINTABLE' : '7BIT'}" 1 1))\r\n`,
          );
          setTimeout(() => write(`${rows.join('')}${tag} OK done\r\n`), cost(uids, fetchMsPerMessage)).unref();
        } else if (command.startsWith('LOGOUT')) {
          socket.end(`* BYE bye\r\n${tag} OK done\r\n`);
        } else {
          write(`${tag} OK done\r\n`);
        }
      }
    });
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The test server has no port.');
  return { server, port: address.port, searched, connections };
}

let running: Server | undefined;
let provider: ImapProvider | undefined;
afterEach(async () => {
  await provider?.close?.();
  provider = undefined;
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await new Promise((resolve) => running?.close(resolve) ?? resolve(undefined));
  running = undefined;
});

// Cloud closes a connection after 20 seconds without a reply and asks for a
// page within 15. These defaults keep that ratio at a tenth of the time.
const SOCKET_TIMEOUT_MS = 2_000;
const SOFT_BUDGET_MS = 1_500;

interface ProviderSettings {
  socketTimeoutMs?: number;
  searchConnectionIdleMs?: number;
  store?: ImapStateStore;
}

async function slowProvider(
  options: SlowServer,
  { socketTimeoutMs = SOCKET_TIMEOUT_MS, searchConnectionIdleMs, store = new MemoryStore() }: ProviderSettings = {},
) {
  const { server, port, searched, connections } = await startServer(options);
  running = server;
  provider = new ImapProvider({
    accountId: 'a1',
    email: 'me@example.com',
    credentials: {
      imap: { host: 'imap.example.com', port: 993, security: 'tls', user: 'me', password: 'secret' },
      smtp: { host: 'smtp.example.com', port: 587, security: 'starttls', user: 'me', password: 'secret' },
      saveSent: true,
    },
    store,
    imapFactory: (imapOptions) =>
      new ImapFlow({
        ...imapOptions,
        host: '127.0.0.1',
        port,
        secure: false,
        doSTARTTLS: false,
        socketTimeout: socketTimeoutMs,
        logger: false,
      }),
    ...(searchConnectionIdleMs !== undefined ? { searchConnectionIdleMs } : {}),
  });
  const search = (text: string | EmailQuery, pageToken?: string, page: PageOpts = {}) =>
    provider!.listMessages(
      { folder: 'INBOX', ...(typeof text === 'string' ? { text } : text) },
      {
        pageSize: 10,
        signal: new AbortController().signal,
        softDeadlineAt: Date.now() + SOFT_BUDGET_MS,
        ...(pageToken ? { pageToken } : {}),
        ...page,
      },
    );
  return { search, searched, connections };
}

describe('IMAP text search on a server that reads every message', () => {
  it('returns partial pages that continue to the end of the folder', async () => {
    // 2,000 messages take 2.5 seconds to search, longer than the connection waits for a reply.
    const { search, searched } = await slowProvider({
      messages: 2_500,
      matches: [300, 1_100, 2_200, 2_400],
      msPerMessage: 1.25,
    });

    const pages: MessageSearchPage[] = [];
    let pageToken: string | undefined;
    do {
      const page = await search('invoice', pageToken);
      pages.push(page);
      pageToken = page.nextPageToken;
    } while (pageToken && pages.length < 20);

    expect(pages.flatMap((page) => page.items.map((message) => message.subject))).toEqual([
      'Invoice 2400',
      'Invoice 2200',
      'Invoice 1100',
      'Invoice 300',
    ]);
    expect(pages[0]).toMatchObject({ exhausted: false, incomplete: true, incompleteReason: 'time_limit' });
    expect(pages.at(-1)).toMatchObject({ exhausted: true });
    // Every message is searched, in ranges the server answers before the connection gives up.
    const ranges = searched.map((set) => sequenceUids(set, 2_500));
    expect(Math.max(...ranges.map((range) => range.length * 1.25))).toBeLessThan(SOCKET_TIMEOUT_MS);
    expect(new Set(ranges.flat()).size).toBe(2_500);
  }, 30_000);

  it('searches later words only in the messages that matched the first', async () => {
    const { search, searched } = await slowProvider({ messages: 400, matches: [20, 390], msPerMessage: 0.1 });

    const page = await search('overdue invoice');

    expect(page.items.map((message) => message.subject)).toEqual(['Invoice 390', 'Invoice 20']);
    expect(searched).toEqual(['1:*', '20,390']);
  });

  it('reports a search the connection gave up on as a search timeout', async () => {
    // A folder this small is searched in one command, with no time limit of its own.
    const { search } = await slowProvider(
      { messages: 100, matches: [50], msPerMessage: 100 },
      { socketTimeoutMs: 300 },
    );

    const error = await search('invoice').catch((error: unknown) => error);

    if (!isEmailError(error)) throw new Error('The search did not fail.');
    expect(error.failure).toEqual({ provider: 'imap', phase: 'search', reason: 'search_timeout' });
    expect(error.data).toEqual({ reason: 'search_timeout', exhausted: false });
    expect(error.message).toMatch(/took too long/);
    expect((error as { cause?: Error }).cause?.message).toMatch(/Socket timeout/);
  });
});

describe('IMAP date search on a server that searches the whole folder every time', () => {
  // 3,000 messages, 100 a day from January 1 to 30. A search takes 3 seconds however few messages it covers,
  // twice the page's soft budget.
  const yahooLike = {
    messages: 3_000,
    matches: Array.from({ length: 3_000 }, (_, index) => index + 1),
    msPerMessage: 1,
    searchCost: 'folder' as const,
    dayOf: (uid: number) => Math.ceil(uid / 100),
  };

  it('lists a date range from arrival dates without a server search', async () => {
    const { search, searched } = await slowProvider(yahooLike);

    const page = await search({ after: '2026-01-29' });

    expect(page.items.map((message) => message.subject)).toEqual(
      Array.from({ length: 10 }, (_, index) => `Invoice ${3_000 - index}`),
    );
    expect(page.incomplete).toBeUndefined();
    expect(searched).toEqual([]);
  });

  it('keeps the exact boundaries of a date range', async () => {
    const { search } = await slowProvider(yahooLike);

    const page = await search({ after: '2026-01-15', before: '2026-01-16' });

    // January 15 holds UIDs 1,401 to 1,500. The server-side range is a day wider on each side.
    expect(page.items.map((message) => message.subject)).toEqual(
      Array.from({ length: 10 }, (_, index) => `Invoice ${1_500 - index}`),
    );
  });

  it('keeps text search ranges at 250 messages when smaller ones are no faster', async () => {
    // Every search takes 2.4 seconds, past the 2 second pace a range is halved at.
    const { search, searched } = await slowProvider(
      { ...yahooLike, msPerMessage: 0.8, matches: [100] },
      { socketTimeoutMs: 5_000 },
    );

    let pageToken: string | undefined;
    for (let page = 0; page < 3; page++) pageToken = (await search('invoice', pageToken)).nextPageToken;

    const sizes = searched.map((set) => sequenceUids(set, 3_000).length);
    expect(sizes).toEqual([500, 250, 250]);
  }, 30_000);

  it('searches other criteria only in the messages from those dates', async () => {
    const { search, searched } = await slowProvider({ ...yahooLike, searchCost: 'covered', matches: [2_950, 2_990] });

    const page = await search({ text: 'invoice', after: '2026-01-29' });

    expect(page.items.map((message) => message.subject)).toEqual(['Invoice 2990', 'Invoice 2950']);
    // The dates widen to January 28, which starts at UID 2,701. The first range is the newest 500 UIDs.
    expect(searched[0]).toBe('2701:3000');
  });
});

describe('IMAP search on a server that is fast for recent mail and slow for older mail', () => {
  // 12,000 messages, 400 a day from January 1. The server answers for the newest 2,000 at 0.05 ms a message
  // and reads each older one for 0.2 ms, so a range of 8,000 older messages takes longer than the page's soft budget.
  const cachedRecent = {
    messages: 12_000,
    matches: [300, 4_000, 10_200, 11_500, 11_990],
    msPerMessage: (uid: number) => (uid > 10_000 ? 0.05 : 0.2),
    fetchMsPerMessage: (uid: number) => (uid > 10_000 ? 0.05 : 0.2),
    dayOf: (uid: number) => Math.min(31, Math.ceil(uid / 400)),
  };

  it('returns the matches it found before a range ran past the time limit', async () => {
    const { search, searched } = await slowProvider(cachedRecent);

    const first = await search({ from: 'billing@example.com' });
    const firstLower = Number(searched[0]!.split(':')[0]);
    const searchedBefore = searched.length;

    expect(first.items.map((message) => message.subject)).toEqual(['Invoice 11990', 'Invoice 11500', 'Invoice 10200']);
    expect(first).toMatchObject({ exhausted: false, incomplete: true, incompleteReason: 'time_limit' });

    // The next page goes on below the newest range, without searching it again.
    const next = await search({ from: 'billing@example.com' }, first.nextPageToken);
    expect(next.items.map((message) => message.subject)).toEqual(['Invoice 4000']);
    expect(Number(searched[searchedBefore]!.split(':')[1])).toBeLessThan(firstLower);
  }, 30_000);

  it('returns a page of a date range from the newest range instead of reading more dates', async () => {
    // January 30 starts at UID 11,601, so the newest range holds fewer dates than a filtered page reads up to.
    const { search } = await slowProvider(cachedRecent);

    const page = await search({ after: '2026-01-30' });

    expect(page.items.map((message) => message.subject)).toEqual(
      Array.from({ length: 10 }, (_, index) => `Invoice ${12_000 - index}`),
    );
  }, 30_000);
});

describe('IMAP list with previews on a server that sends message text slowly', () => {
  const newest = (count: number) => Array.from({ length: count }, (_, index) => `Invoice ${60 - index}`);
  const missing = (page: MessageSearchPage) =>
    (page.diagnostics ?? []).filter((item) => item.code === 'snippet_unavailable').length;

  it('returns the messages without the previews that run late', async () => {
    // Ten previews take 9 seconds. The server keeps sending, so the connection never times out.
    const { search, connections } = await slowProvider(
      { messages: 60, matches: [], msPerMessage: 0, previewMsPerMessage: 900 },
      { searchConnectionIdleMs: 60_000 },
    );
    const startedAt = Date.now();

    const page = await search({}, undefined, { includeSnippet: true });

    expect(Date.now() - startedAt).toBeLessThan(8_000);
    expect(page.items.map((message) => message.subject)).toEqual(newest(10));
    // Previews that arrived in time stay on the page, and each missing one is reported.
    const previews = page.items.flatMap((message) => message.snippet ?? []);
    expect(previews.length).toBeGreaterThan(0);
    expect(previews.length).toBeLessThan(10);
    expect(missing(page)).toBe(10 - previews.length);

    // The next page starts below this one, on a connection that isn't still sending previews.
    const next = await search({}, page.nextPageToken);
    expect(next.items[0]?.subject).toBe('Invoice 50');
    expect(connections).toHaveLength(2);
  }, 30_000);

  it('goes on below the messages whose previews ran late', async () => {
    // The newest range holds three matches, fewer than a page, and older ranges hold more.
    const { search, searched } = await slowProvider(
      {
        messages: 3_000,
        matches: [100, 2_900, 2_950, 3_000],
        msPerMessage: 0,
        previewMsPerMessage: 3_000,
      },
      { socketTimeoutMs: 5_000 },
    );

    const page = await search('invoice', undefined, { includeSnippet: true });

    expect(page.items.map((message) => message.subject)).toEqual(['Invoice 3000', 'Invoice 2950', 'Invoice 2900']);
    expect(page).toMatchObject({ exhausted: false, incomplete: true, incompleteReason: 'time_limit' });
    expect(searched).toEqual(['2501:*']);

    const older: string[] = [];
    let pageToken = page.nextPageToken;
    while (pageToken) {
      const next = await search('invoice', pageToken);
      older.push(...next.items.map((message) => message.subject));
      pageToken = next.nextPageToken;
    }
    expect(older).toEqual(['Invoice 100']);
  }, 30_000);

  it('returns the messages when the connection drops while it sends previews', async () => {
    const { search } = await slowProvider({
      messages: 3_000,
      matches: [100, 2_900, 3_000],
      msPerMessage: 0,
      dropOnPreviewOf: 3_000,
    });

    const page = await search('invoice', undefined, { includeSnippet: true });

    expect(page.items.map((message) => message.subject)).toEqual(['Invoice 3000', 'Invoice 2900']);
    expect(missing(page)).toBe(2);
    expect(page).toMatchObject({ exhausted: false, incomplete: true });
    const next = await search('invoice', page.nextPageToken);
    expect(next.items.map((message) => message.subject)).toEqual(['Invoice 100']);
  });

  it('leaves a message whose search context runs late to the next page', async () => {
    // The server takes 7 seconds to send each message's text, except the newest one's.
    const { search } = await slowProvider(
      {
        messages: 60,
        matches: [40, 50, 60],
        msPerMessage: 0,
        previewMsPerMessage: (uid) => (uid === 60 ? 0 : 7_000),
      },
      { socketTimeoutMs: 10_000 },
    );
    const startedAt = Date.now();

    const page = await search('invoice', undefined, { includeSearchContext: true });

    expect(Date.now() - startedAt).toBeLessThan(6_500);
    expect(page.items.map((message) => message.subject)).toEqual(['Invoice 60']);
    expect(page).toMatchObject({ exhausted: false, incomplete: true, incompleteReason: 'time_limit' });
    // The next page reads that message first and waits longer for it.
    const next = await search('invoice', page.nextPageToken, { includeSearchContext: true });
    expect(next.items[0]?.subject).toBe('Invoice 50');
    expect(next.items[0]?.searchContext?.status).not.toBe('unavailable');
  }, 30_000);

  it("goes on below a page's first message when its search context never arrives", async () => {
    // The search takes 7 seconds, so the message's text is asked for long after the soft deadline.
    const { search } = await slowProvider(
      {
        messages: 50,
        matches: [40, 50],
        msPerMessage: 140,
        previewMsPerMessage: (uid) => (uid === 50 ? 60_000 : 0),
      },
      { socketTimeoutMs: 15_000 },
    );
    const startedAt = Date.now();

    const page = await search('invoice', undefined, { includeSearchContext: true });

    expect(page.items.map((message) => [message.subject, message.searchContext?.status])).toEqual([
      ['Invoice 50', 'unavailable'],
    ]);
    // The page ends 5 seconds after asking, well inside the time a request has.
    expect(Date.now() - startedAt).toBeLessThan(14_000);
    const next = await search('invoice', page.nextPageToken);
    expect(next.items.map((message) => message.subject)).toEqual(['Invoice 40']);
  }, 30_000);

  it('fails instead of skipping older messages when the connection drops between commands', async () => {
    // Neither match has an attachment, so the page is still empty when the connection drops.
    class DroppingStore extends MemoryStore {
      async findByLocations() {
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve) => setTimeout(resolve, 50));
        return [];
      }
    }
    const { search } = await slowProvider(
      { messages: 3_000, matches: [100, 3_000], msPerMessage: 0 },
      { store: new DroppingStore() },
    );

    const error = await search({ text: 'invoice', hasAttachment: true }).catch((error: unknown) => error);

    if (!isEmailError(error)) throw new Error('The search did not fail.');
    expect(error.failure).toMatchObject({ phase: 'search', reason: 'connection_reset' });
  });

  it('keeps the messages read before the connection drops while it sends search context', async () => {
    // More matches than the first metadata fetch reads, so going on after the drop would need the connection.
    const matches = Array.from({ length: 40 }, (_, index) => index + 1);
    const { search } = await slowProvider({ messages: 60, matches, msPerMessage: 0, dropOnPreviewOf: 36 });
    const options = { includeSearchContext: true, pageSize: 30 };

    const page = await search('invoice', undefined, options);
    expect(page.items.map((message) => message.subject)).toEqual([40, 39, 38, 37].map((uid) => `Invoice ${uid}`));
    expect(page).toMatchObject({ exhausted: false, incomplete: true });

    const next = await search('invoice', page.nextPageToken, options);
    expect(next.items.map((message) => [message.subject, message.searchContext?.status])).toEqual([
      ['Invoice 36', 'unavailable'],
    ]);
    const last = await search('invoice', next.nextPageToken, options);
    expect(last.items[0]?.subject).toBe('Invoice 35');
  });

  it('waits for previews that finish soon after the soft deadline', async () => {
    // Listing the ten messages takes most of the page's time, and their previews end just past it.
    const { search } = await slowProvider({
      messages: 60,
      matches: [],
      msPerMessage: 0,
      fetchMsPerMessage: () => 60,
      previewMsPerMessage: 130,
    });

    const page = await search({}, undefined, { includeSnippet: true });

    expect(page.items.map((message) => message.snippet)).toEqual(
      Array.from({ length: 10 }, (_, index) => `Preview ${60 - index}`),
    );
    expect(missing(page)).toBe(0);
  }, 30_000);

  it('gives a second preview fetch its own time past the soft deadline', async () => {
    // The previews take two fetches. The second starts just before the soft deadline and answers 4 seconds after it.
    const { search } = await slowProvider(
      {
        messages: 60,
        matches: [59, 60],
        quotedPrintable: [59],
        msPerMessage: 0,
        previewMsPerMessage: (uid) => (uid === 60 ? 1_200 : 4_500),
      },
      { socketTimeoutMs: 10_000 },
    );

    const page = await search('invoice', undefined, { includeSnippet: true });

    expect(page.items.map((message) => message.snippet)).toEqual(['Preview 60', 'Preview 59']);
    expect(missing(page)).toBe(0);
  }, 30_000);
});
