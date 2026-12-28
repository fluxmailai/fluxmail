import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImapFlow } from 'imapflow';
import type { EmailQuery, MessageSearchPage, PageOpts } from '@fluxmail/core';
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

interface Mail {
  uid: number;
  /** The day it arrived, such as 05-Mar-2026. */
  arrived: string;
  from: string;
  /** The server's reply for it can't be parsed. */
  broken?: boolean;
}

interface Folder {
  uidValidity: number;
  uidNext: number;
  mail: Mail[];
}

const OLD = '05-Mar-2024';
const NEW = '05-Mar-2026';

const folder = (...mail: [arrived: string, from: string][]): Folder => ({
  uidValidity: 1,
  uidNext: mail.length + 1,
  mail: mail.map(([arrived, from], index) => ({ uid: index + 1, arrived, from })),
});

function deliver(to: Folder, arrived: string, from: string): void {
  to.mail.push({ uid: to.uidNext, arrived, from });
  to.uidNext += 1;
}

/** The messages a UID set such as 5,9:* names. The highest UID is in any range that ends in *. */
function named(mail: Mail[], set: string): Mail[] {
  const last = mail.at(-1)?.uid ?? 0;
  const ranges = set.split(',').map((part) => {
    const [from, to = from] = part.split(':').map((bound) => (bound === '*' ? last : Number(bound)));
    return [Math.min(from!, to!), Math.max(from!, to!)] as const;
  });
  return mail.filter(({ uid }) => ranges.some(([from, to]) => uid >= from && uid <= to));
}

/** A plaintext IMAP server that records every command after sign-in and answers from the folders as they are. */
async function startServer(folders: Record<string, Folder>, beforeAnswer: (command: string) => void) {
  const commands: string[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket: Socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    socket.write('* OK [CAPABILITY IMAP4rev1] ready\r\n');
    let open: Folder | undefined;
    let announced = 0;
    let buffered = '';
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      let end: number;
      while ((end = buffered.indexOf('\r\n')) >= 0) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        const [tag, ...words] = line.split(' ');
        const command = words.join(' ').replaceAll('"', '');
        const verb = command.toUpperCase();
        if (/^(LIST|LSUB|SELECT|NOOP|FETCH|UID)/.test(verb)) commands.push(command);
        beforeAnswer(command);
        const reply: string[] = [];
        if (verb.trim() === 'LIST') {
          // An empty pattern asks for the separator and the root's name.
          reply.push('* LIST (\\Noselect) "/" ""');
        } else if (verb.startsWith('LIST')) {
          reply.push(...Object.keys(folders).map((path) => `* LIST (\\HasNoChildren) "/" "${path}"`));
        } else if (verb.startsWith('SELECT')) {
          open = folders[command.slice('SELECT '.length)]!;
          announced = open.mail.length;
          reply.push(
            `* ${announced} EXISTS`,
            `* OK [UIDVALIDITY ${open.uidValidity}] ok`,
            `* OK [UIDNEXT ${open.uidNext}] ok`,
          );
        } else if (verb.startsWith('NOOP') && open) {
          // One message left and one arrived, as an open connection hears of it.
          if (open.mail.at(-1) && open.mail.length === announced && open.mail[0]!.uid > 1)
            reply.push('* 1 EXPUNGE', `* ${announced} EXISTS`);
        } else if (verb.startsWith('UID SEARCH')) {
          const from = /FROM (\S+)/i.exec(command)?.[1];
          const set = / UID (\S+)/i.exec(command.slice('UID SEARCH'.length))?.[1] ?? '1:*';
          const uids = named(open!.mail, set).filter((mail) => from === undefined || mail.from.includes(from));
          reply.push(`* SEARCH ${uids.map(({ uid }) => uid).join(' ')}`.trimEnd());
        } else if (verb.startsWith('UID FETCH') || verb.startsWith('FETCH')) {
          const mail = open!.mail;
          const rows = verb.startsWith('UID') ? named(mail, words[2]!) : mail;
          for (const row of rows) {
            const date = `INTERNALDATE "${row.arrived} 12:00:00 +0000"`;
            const envelope = `ENVELOPE (NIL "Mail ${row.uid}" (("" NIL "${row.from}" "example.com")) NIL NIL NIL NIL NIL NIL "<${row.uid}@example.com>")`;
            reply.push(
              row.broken
                ? `* ${mail.indexOf(row) + 1} FETCH (UID ${row.uid} INTERNALDATE "`
                : `* ${mail.indexOf(row) + 1} FETCH (UID ${row.uid} FLAGS () ${date}${
                    verb.includes('ENVELOPE')
                      ? ` ${envelope} BODYSTRUCTURE ("TEXT" "PLAIN" NIL NIL NIL "7BIT" 1 1)`
                      : ''
                  })`,
            );
          }
        }
        socket.write([...reply, `${tag} OK done`, ''].join('\r\n'));
      }
    });
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The test server has no port.');
  const stop = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  };
  return { port: address.port, commands, stop };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

let accounts = 0;

/** A mailbox to search, and the commands its last search sent. */
async function mailbox(
  folders: Record<string, Folder>,
  { idleMs, beforeAnswer = () => {} }: { idleMs?: number; beforeAnswer?: (command: string) => void } = {},
) {
  const { port, commands, stop } = await startServer(folders, (command) => beforeAnswer(command));
  cleanups.push(stop);
  accounts += 1;
  // What was read is kept for the process, so each mailbox needs an account of its own.
  const connect = (accountId = `folder-dates-${accounts}`) => {
    const provider = new ImapProvider({
      accountId,
      email: 'me@example.com',
      credentials: {
        imap: { host: 'imap.example.com', port: 993, security: 'tls', user: 'me', password: 'secret' },
        smtp: { host: 'smtp.example.com', port: 587, security: 'starttls', user: 'me', password: 'secret' },
        saveSent: true,
      },
      store: new MemoryStore(),
      imapFactory: (options) =>
        new ImapFlow({ ...options, host: '127.0.0.1', port, secure: false, doSTARTTLS: false, logger: false }),
      ...(idleMs === undefined ? {} : { searchConnectionIdleMs: idleMs }),
    });
    cleanups.push(async () => provider.close());
    return provider;
  };
  const shared = connect();
  const search = async (
    query: EmailQuery,
    { provider = shared, ...page }: PageOpts & { provider?: ImapProvider } = {},
  ) => {
    commands.length = 0;
    const result: MessageSearchPage = await provider.listMessages(query, {
      pageSize: 25,
      signal: new AbortController().signal,
      softDeadlineAt: Date.now() + 15_000,
      ...page,
    });
    return {
      subjects: result.items.map((message) => message.subject),
      exhausted: result.exhausted,
      commands: [...commands],
      dateReads: commands.filter((command) => /^(UID )?FETCH/.test(command) && !command.includes('ENVELOPE')).length,
    };
  };
  return { search, connect };
}

const recent: EmailQuery = { after: '2026-01-01', from: 'alice' };

describe('a repeated search with dates', () => {
  it('opens a folder without new mail and reads nothing in it', async () => {
    const archives = Array.from(
      { length: 48 },
      (_, index) => [`Archive ${index + 1}`, folder([OLD, 'alice'])] as const,
    );
    const { search, connect } = await mailbox({
      INBOX: folder([OLD, 'alice'], [NEW, 'alice']),
      ...Object.fromEntries(archives),
      Empty: folder(),
    });

    const first = await search(recent);
    const again = await search(recent);
    // Cloud makes a provider for each call.
    const elsewhere = await search({ after: '2025-06-01', subject: 'mail' }, { provider: connect() });

    expect(first).toMatchObject({ subjects: ['Mail 2'], exhausted: true, dateReads: 49 });
    expect(again).toMatchObject({ subjects: ['Mail 2'], exhausted: true, dateReads: 1 });
    expect(elsewhere).toMatchObject({ exhausted: true, dateReads: 1 });
    // 50 SELECTs, and the inbox's search and its match. The first search also read the dates of 49 folders.
    const inFolders = (commands: string[]) => commands.filter((command) => !/^(LIST|LSUB)/.test(command)).length;
    expect(inFolders(first.commands)).toBe(101);
    expect(inFolders(again.commands)).toBe(53);
  });

  it('finds mail that arrived since', async () => {
    const archive = folder([OLD, 'alice'], [OLD, 'bob']);
    const { search } = await mailbox({ INBOX: folder(), Archive: archive });
    expect((await search(recent)).subjects).toEqual([]);

    deliver(archive, NEW, 'alice');
    expect((await search(recent)).subjects).toEqual(['Mail 3']);
  });

  it('finds mail that arrived after another message was deleted', async () => {
    const archive = folder([OLD, 'alice'], [OLD, 'bob']);
    const { search } = await mailbox({ INBOX: folder(), Archive: archive });
    await search(recent);

    archive.mail.shift();
    deliver(archive, NEW, 'alice');
    expect((await search(recent)).subjects).toEqual(['Mail 3']);
  });

  it('finds mail in a folder that was replaced', async () => {
    const folders = { INBOX: folder(), Archive: folder([OLD, 'alice']) };
    const { search } = await mailbox(folders);
    await search(recent);

    folders.Archive = { ...folder([NEW, 'alice']), uidValidity: 2 };
    expect((await search(recent)).subjects).toEqual(['Mail 1']);
  });

  it('finds new mail when the server leaves UIDNEXT as it was', async () => {
    const archive = folder([OLD, 'alice']);
    const { search } = await mailbox({ INBOX: folder(), Archive: archive });
    await search(recent);

    archive.mail.push({ uid: 2, arrived: NEW, from: 'alice' });
    expect((await search(recent)).subjects).toEqual(['Mail 2']);

    // It has shown that its UIDNEXT can't be relied on, so a message that takes another's place is found too.
    archive.mail = [
      { uid: 2, arrived: OLD, from: 'alice' },
      { uid: 3, arrived: OLD, from: 'alice' },
    ];
    expect((await search(recent)).subjects).toEqual([]);
    archive.mail = [
      { uid: 3, arrived: OLD, from: 'alice' },
      { uid: 4, arrived: NEW, from: 'alice' },
    ];
    expect((await search(recent)).subjects).toEqual(['Mail 4']);
  });

  it('finds older mail once the dates reach back to it', async () => {
    const { search } = await mailbox({ INBOX: folder(), Archive: folder([OLD, 'alice'], [OLD, 'bob']) });
    expect((await search(recent)).subjects).toEqual([]);
    expect((await search({ after: '2024-03-05', from: 'alice' })).subjects).toEqual(['Mail 1']);
    expect((await search({ after: '2024-03-06', from: 'alice' })).subjects).toEqual([]);
    expect((await search({ before: '2025-01-01', from: 'alice' })).subjects).toEqual(['Mail 1']);
    expect((await search({ from: 'alice' })).subjects).toEqual(['Mail 1']);
    // A search without dates reads none, and leaves what is known as it was.
    expect((await search(recent)).dateReads).toBe(0);
  });

  it('reads the dates again after a reply it could not parse', async () => {
    const archive = folder([OLD, 'bob'], [NEW, 'alice']);
    archive.mail[1]!.broken = true;
    const { search } = await mailbox({ INBOX: folder(), Archive: archive });
    expect((await search(recent)).subjects).toEqual([]);

    archive.mail[1]!.broken = false;
    expect((await search(recent)).subjects).toEqual(['Mail 2']);
  });

  it('reads the dates again when mail arrived while it read them', async () => {
    const archive = folder([OLD, 'alice'], [OLD, 'bob']);
    let arrives = true;
    const { search } = await mailbox(
      { INBOX: folder(), Archive: archive },
      {
        beforeAnswer: (command) => {
          if (!arrives || !command.startsWith('FETCH')) return;
          arrives = false;
          archive.mail.shift();
          deliver(archive, OLD, 'carol');
        },
      },
    );
    await search(recent);
    expect((await search(recent)).dateReads).toBe(1);
    expect((await search(recent)).dateReads).toBe(0);
  });

  it('reads the dates of a folder its connection already had open', async () => {
    const archive = folder([OLD, 'alice'], [OLD, 'bob']);
    const { search } = await mailbox({ INBOX: folder(), Archive: archive }, { idleMs: 60_000 });
    const inArchive = { ...recent, folder: 'Archive' };
    await search(inArchive);

    // The connection hears that the folder still has two messages, but not that one has a new UID.
    archive.mail.shift();
    deliver(archive, NEW, 'alice');
    const again = await search(inArchive);
    expect(again.commands.filter((command) => command.startsWith('SELECT'))).toEqual([]);
    expect(again.subjects).toEqual(['Mail 3']);
  });

  it('reads nothing in a large folder either', async () => {
    const large = folder(...Array.from({ length: 5_000 }, () => [OLD, 'alice'] as [string, string]));
    const { search, connect } = await mailbox({ INBOX: folder(), Archive: large });
    expect((await search(recent)).dateReads).toBeGreaterThan(1);
    expect(await search(recent)).toMatchObject({ subjects: [], exhausted: true, dateReads: 0 });

    const listing = { after: '2026-01-01' };
    const other = { provider: connect('folder-dates-listing') };
    expect((await search(listing, other)).dateReads).toBeGreaterThan(1);
    expect(await search(listing, other)).toMatchObject({ subjects: [], exhausted: true, dateReads: 0 });

    deliver(large, NEW, 'alice');
    expect((await search(recent)).subjects).toEqual(['Mail 5001']);
  });

  it('keeps nothing from a page that stopped before the end of a folder', async () => {
    // Moved mail keeps its arrival date, so the newest by UID can be the oldest by date.
    const moved = folder(
      ...Array.from({ length: 30 }, () => [NEW, 'alice'] as [string, string]),
      ...Array.from({ length: 2_500 }, () => [OLD, 'alice'] as [string, string]),
    );
    const { search } = await mailbox({ INBOX: folder(), Archive: moved });
    const page = await search(recent, { pageSize: 5 });
    expect(page.subjects).toHaveLength(5);
    expect((await search(recent, { pageSize: 50 })).subjects).toHaveLength(30);
  });

  it('does not share what it read between accounts', async () => {
    const { search, connect } = await mailbox({ INBOX: folder(), Archive: folder([OLD, 'alice']) });
    await search(recent);
    expect((await search(recent, { provider: connect('folder-dates-other') })).dateReads).toBe(1);
  });

  it('reads the dates again after a day', async () => {
    const { search } = await mailbox({ INBOX: folder(), Archive: folder([OLD, 'alice']) });
    await search(recent);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now + 24 * 60 * 60 * 1_000);
    expect((await search(recent)).dateReads).toBe(1);
    expect((await search(recent)).dateReads).toBe(0);
  });
});
