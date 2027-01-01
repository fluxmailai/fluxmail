import { createServer, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ImapFlow } from 'imapflow';
import type { EmailQuery } from '@fluxmail/core';
import { ImapProvider } from '../src/imapProvider.js';
import type { ImapStateStore } from '../src/types.js';

const store: ImapStateStore = {
  findById: async () => undefined,
  findByLocation: async () => undefined,
  findByDraftId: async () => undefined,
  listByThreadId: async () => [],
  save: async () => {},
  remove: async () => {},
  invalidateMailbox: async () => {},
};

/** The day of January 2026 each message in a folder arrived, by UID. */
type Mail = Record<number, number>;

/** What the server does with a search that matches nothing, or with every search. */
type Silence = 'empty' | 'always';

const DAY = 86_400_000;
const MONTHS = ['JAN', 'FEB'];
const dateOf = (text: string) => {
  const [day, month, year] = text.split('-');
  return Date.UTC(Number(year), MONTHS.indexOf(month!.toUpperCase()), Number(day)) / DAY;
};
const arrivedOn = (day: number) => Date.UTC(2026, 0, day) / DAY;

/** Whether a message's arrival date fits the date keys of a search such as `UID 1:* OR BEFORE 2-Jan-2026 SINCE ...`. */
function fits(day: number, command: string): boolean {
  const keys = [...command.matchAll(/(SINCE|BEFORE) (\d+-\w+-\d+)/gi)].map(([, key, date]) =>
    key!.toUpperCase() === 'SINCE' ? arrivedOn(day) >= dateOf(date!) : arrivedOn(day) < dateOf(date!),
  );
  return / OR /i.test(command) ? keys.some(Boolean) : keys.every(Boolean);
}

let accounts = 0;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * Search a mailbox on a server like iCloud's, which ends a search that matches nothing with OK and no SEARCH line.
 * Every message is from ada.
 */
async function searchMailbox(folders: Record<string, Mail>, query: EmailQuery, silence: Silence = 'empty') {
  const commands: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    socket.write('* OK [CAPABILITY IMAP4rev1] ready\r\n');
    let path = '';
    let buffered = '';
    socket.on('error', () => {});
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      let end: number;
      while ((end = buffered.indexOf('\r\n')) >= 0) {
        const [tag, ...words] = buffered.slice(0, end).replaceAll('"', '').split(' ');
        buffered = buffered.slice(end + 2);
        const command = words.join(' ');
        const reply: string[] = [];
        const uids = Object.keys(folders[path] ?? {}).map(Number);
        const named = (set: string) => {
          const [from, to = from] = set.split(':').map((bound) => (bound === '*' ? (uids.at(-1) ?? 0) : Number(bound)));
          return uids.filter((uid) => uid >= Math.min(from!, to!) && uid <= Math.max(from!, to!));
        };
        if (/^LIST$/i.test(command.trim())) reply.push('* LIST (\\Noselect) "/" ""');
        else if (/^LIST/i.test(command))
          reply.push(...Object.keys(folders).map((name) => `* LIST (\\HasNoChildren) "/" "${name}"`));
        else if (/^SELECT/i.test(command)) {
          path = command.slice('SELECT '.length);
          const mail = Object.keys(folders[path]!).map(Number);
          reply.push(
            `* ${mail.length} EXISTS`,
            '* OK [UIDVALIDITY 1] ok',
            // INBOX has had far more mail than it holds.
            `* OK [UIDNEXT ${path === 'INBOX' ? 480_001 : (mail.at(-1) ?? 0) + 1}] ok`,
          );
        } else if (/^UID SEARCH/i.test(command)) {
          commands.push(`${path}: ${command}`);
          const set = / UID (\S+)/i.exec(command.slice('UID SEARCH'.length))?.[1] ?? '1:*';
          const found = set
            .split(',')
            .flatMap(named)
            .filter((uid) => fits(folders[path]![uid]!, command));
          if (silence === 'empty' && found.length) reply.push(`* SEARCH ${found.join(' ')}`);
        } else if (/^(UID )?FETCH/i.test(command)) {
          commands.push(`${path}: ${command}`);
          for (const uid of /^UID/i.test(command) ? words[2]!.split(',').flatMap(named) : uids)
            reply.push(
              `* ${uids.indexOf(uid) + 1} FETCH (UID ${uid} FLAGS () INTERNALDATE "${folders[path]![uid]}-Jan-2026 12:00:00 +0000" ENVELOPE (NIL "Mail ${uid}" (("" NIL "ada" "example.com")) NIL NIL NIL NIL NIL NIL "<${uid}@example.com>") BODYSTRUCTURE ("TEXT" "PLAIN" NIL NIL NIL "7BIT" 1 1))`,
            );
        }
        socket.write([...reply, `${tag} OK done`, ''].join('\r\n'));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  accounts += 1;
  const provider = new ImapProvider({
    // The dates of a folder are remembered for an account, so each mailbox needs its own.
    accountId: `silent-search-${accounts}`,
    email: 'me@example.com',
    credentials: {
      imap: { host: 'imap.example.com', port: 993, security: 'tls', user: 'me', password: 'secret' },
      smtp: { host: 'smtp.example.com', port: 587, security: 'starttls', user: 'me', password: 'secret' },
      saveSent: true,
    },
    store,
    imapFactory: (options) =>
      new ImapFlow({ ...options, host: '127.0.0.1', port, secure: false, doSTARTTLS: false, logger: false }),
  });
  cleanups.push(async () => {
    await provider.close();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  const page = await provider.listMessages(query, {
    pageSize: 25,
    signal: new AbortController().signal,
    softDeadlineAt: Date.now() + 15_000,
  });
  return {
    page,
    subjects: page.items.map(({ subject }) => subject),
    dateReads: commands.filter((command) => /FETCH \S+ \(UID INTERNALDATE\)$/i.test(command)),
    searches: commands.filter((command) => /UID SEARCH/i.test(command)),
  };
}

describe('a date search the server ends without a result', () => {
  it.each([
    ['after', { after: '2026-01-20' }],
    ['before', { before: '2026-01-03' }],
    ['between', { after: '2026-01-20', before: '2026-01-25' }],
  ])('means that no mail arrived %s the dates', async (_name, dates) => {
    const { page, subjects, dateReads, searches } = await searchMailbox(
      { INBOX: { 479_000: 8, 480_000: 9 } },
      { from: 'ada', ...dates },
    );

    expect(subjects).toEqual([]);
    expect(page.exhausted).toBe(true);
    expect(dateReads).toEqual([]);
    // The second search asks for the mail outside the dates, which the server lists.
    expect(searches).toHaveLength(2);
  });

  it('still finds the mail from the dates', async () => {
    const { subjects, dateReads } = await searchMailbox(
      { INBOX: { 479_000: 8, 480_000: 9 } },
      { from: 'ada', after: '2026-01-09' },
    );

    expect(subjects).toEqual(['Mail 480000']);
    expect(dateReads).toEqual([]);
  });

  it('needs no second search in an empty folder', async () => {
    const { page, dateReads, searches } = await searchMailbox({ INBOX: {} }, { from: 'ada', after: '2026-01-09' });

    expect(page.exhausted).toBe(true);
    expect(dateReads).toEqual([]);
    expect(searches.length).toBeLessThan(2);
  });

  it('reads the dates when the server gives no result for the mail outside them either', async () => {
    const { dateReads, searches } = await searchMailbox(
      { INBOX: { 479_000: 8, 480_000: 9 } },
      { from: 'ada', after: '2026-01-09' },
      'always',
    );

    expect(searches.length).toBeGreaterThanOrEqual(2);
    expect(dateReads).toHaveLength(1);
  });
});
