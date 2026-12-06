import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ImapFlow } from 'imapflow';
import { isEmailError, type EmailQuery, type MessageSearchPage } from '@fluxmail/core';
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
  /** How long the server reads each message a search covers, like one without a text index. */
  msPerMessage: number;
  /**
   * With folder, every search takes as long as one of the whole folder, however few messages it covers,
   * like Yahoo's and AOL's servers.
   */
  searchCost?: 'covered' | 'folder';
  /** The day of January 2026 each message arrived. Every message arrived on the 1st without it. */
  dayOf?: (uid: number) => number;
}

/** A plaintext IMAP server that takes time to answer a search in proportion to the messages it covers. */
async function startServer({ messages, matches, msPerMessage, searchCost = 'covered', dayOf = () => 1 }: SlowServer) {
  const searched: string[] = [];
  const server: Server = createServer((socket: Socket) => {
    sockets.add(socket);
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
            (searchCost === 'folder' ? messages : covered.size) * msPerMessage,
          ).unref();
        } else if (command.startsWith('UID FETCH')) {
          const uids = sequenceUids(words[2]!, messages);
          const rows = uids.map(
            (uid, index) =>
              `* ${index + 1} FETCH (UID ${uid} FLAGS () ` +
              `INTERNALDATE "${String(dayOf(uid)).padStart(2, '0')}-Jan-2026 12:00:00 +0000" ` +
              `ENVELOPE (NIL "Invoice ${uid}" NIL NIL NIL NIL NIL NIL NIL "<${uid}@example.com>") ` +
              `BODYSTRUCTURE ("TEXT" "PLAIN" NIL NIL NIL "7BIT" 1 1))\r\n`,
          );
          write(`${rows.join('')}${tag} OK done\r\n`);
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
  return { server, port: address.port, searched };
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

async function slowProvider(options: SlowServer, { socketTimeoutMs = SOCKET_TIMEOUT_MS } = {}) {
  const { server, port, searched } = await startServer(options);
  running = server;
  provider = new ImapProvider({
    accountId: 'a1',
    email: 'me@example.com',
    credentials: {
      imap: { host: 'imap.example.com', port: 993, security: 'tls', user: 'me', password: 'secret' },
      smtp: { host: 'smtp.example.com', port: 587, security: 'starttls', user: 'me', password: 'secret' },
      saveSent: true,
    },
    store: new MemoryStore(),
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
  });
  const search = (text: string | EmailQuery, pageToken?: string) =>
    provider!.listMessages(
      { folder: 'INBOX', ...(typeof text === 'string' ? { text } : text) },
      {
        pageSize: 10,
        signal: new AbortController().signal,
        softDeadlineAt: Date.now() + SOFT_BUDGET_MS,
        ...(pageToken ? { pageToken } : {}),
      },
    );
  return { search, searched };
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
    expect(Math.max(...ranges.map((range) => range.length))).toBeLessThanOrEqual(500);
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

  it('searches other criteria only in the messages from those dates', async () => {
    const { search, searched } = await slowProvider({ ...yahooLike, searchCost: 'covered', matches: [2_950, 2_990] });

    const page = await search({ text: 'invoice', after: '2026-01-29' });

    expect(page.items.map((message) => message.subject)).toEqual(['Invoice 2990', 'Invoice 2950']);
    // The dates widen to January 28, which starts at UID 2,701. The first range is the newest 500 UIDs.
    expect(searched[0]).toBe('2701:3000');
  });
});
