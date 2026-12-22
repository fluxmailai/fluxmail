import { createServer, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ImapFlow } from 'imapflow';
import type { PageOpts } from '@fluxmail/core';
import { ImapProvider } from '../src/imapProvider.js';
import type { ImapMessageLocation, ImapStateStore } from '../src/types.js';

class MemoryStore implements ImapStateStore {
  rows: Map<string, ImapMessageLocation>;
  constructor(stored: ImapMessageLocation[]) {
    this.rows = new Map(stored.map((row) => [row.id, row]));
  }
  async findById(id: string) {
    return this.rows.get(id);
  }
  async findByLocation(path: string, uidValidity: string, uid: number) {
    return [...this.rows.values()].find(
      (row) => row.mailboxPath === path && row.uidValidity === uidValidity && row.uid === uid,
    );
  }
  async findByDraftId() {
    return undefined;
  }
  async listByThreadId(id: string) {
    return [...this.rows.values()].filter((row) => row.threadId === id);
  }
  async save(row: ImapMessageLocation) {
    this.rows.set(row.id, row);
  }
  async remove(id: string) {
    this.rows.delete(id);
  }
  async invalidateMailbox() {}
}

const FOLDERS = ['INBOX', 'Sent Messages', 'Archive', 'Projects'];

const stored: ImapMessageLocation = {
  id: 'm1',
  accountId: 'a1',
  mailboxPath: 'INBOX',
  uidValidity: '1',
  uid: 1,
  threadId: 't1',
  messageId: '<root@example.test>',
};

const messageId = (folder: string) =>
  folder === 'INBOX' ? '<root@example.test>' : `<${folder.split(' ')[0]}@example.test>`;
const source = (folder: string) =>
  `Message-ID: ${messageId(folder)}\r\nIn-Reply-To: <root@example.test>\r\nSubject: Synthetic ${folder}\r\n` +
  `Date: Tue, 1 Dec 2026 10:00:00 +0000\r\nContent-Type: text/plain\r\n\r\nSynthetic body`;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

interface Replies {
  /** The status reply to a search in this folder, such as `NO Server error`. Undefined answers with `matches`. */
  search?: (folder: string) => string | undefined;
  /** The status reply to a FETCH that lists a folder's UIDs. */
  listing?: string;
  /** UIDs a search matches. */
  matches?: number[];
  rows?: ImapMessageLocation[];
}

/** Real ImapFlow connections against a synthetic server whose folders each hold one message, with UID 1. */
async function mailbox({ search = () => undefined, listing, matches = [1], rows = [stored] }: Replies) {
  const sockets = new Set<Socket>();
  const searched: string[] = [];
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    socket.write('* OK [CAPABILITY IMAP4rev1] ready\r\n');
    let open = '';
    let buffered = '';
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      let end: number;
      while ((end = buffered.indexOf('\r\n')) >= 0) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        const [tag, ...words] = line.split(' ');
        const command = words.join(' ').toUpperCase();
        if (command === 'LIST "" ""') {
          socket.write(`* LIST (\\Noselect) "/" ""\r\n${tag} OK done\r\n`);
        } else if (command.startsWith('LIST')) {
          const lines = FOLDERS.map((name) => `* LIST (\\HasNoChildren) "/" "${name}"\r\n`).join('');
          socket.write(`${lines}${tag} OK done\r\n`);
        } else if (command.startsWith('SELECT') || command.startsWith('EXAMINE')) {
          const path = /"([^"]*)"|(\S+)$/.exec(words.slice(1).join(' '))!;
          open = path[1] ?? path[2]!;
          socket.write(
            `* 1 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT 2] ok\r\n${tag} OK [READ-WRITE] done\r\n`,
          );
        } else if (command.includes('SEARCH')) {
          searched.push(open);
          const refusal = search(open);
          socket.write(
            refusal
              ? `${tag} ${refusal}\r\n`
              : `* SEARCH${matches.map((uid) => ` ${uid}`).join('')}\r\n${tag} OK done\r\n`,
          );
        } else if (command.includes('FETCH')) {
          const uidOnly = !/ENVELOPE|BODY/.test(command);
          if (uidOnly && listing) {
            socket.write(`${tag} ${listing}\r\n`);
          } else if (/^UID FETCH (?!1\b)/.test(command)) {
            socket.write(`${tag} OK done\r\n`);
          } else if (uidOnly) {
            socket.write(`* 1 FETCH (UID 1 INTERNALDATE "01-Dec-2026 10:00:00 +0000")\r\n${tag} OK done\r\n`);
          } else if (command.includes('BODY[]')) {
            const body = source(open);
            socket.write(`* 1 FETCH (UID 1 BODY[] {${Buffer.byteLength(body)}}\r\n${body})\r\n${tag} OK done\r\n`);
          } else {
            const headers = `Message-ID: ${messageId(open)}\r\nIn-Reply-To: <root@example.test>\r\n\r\n`;
            socket.write(
              `* 1 FETCH (UID 1 FLAGS () INTERNALDATE "01-Dec-2026 10:00:00 +0000" ` +
                `ENVELOPE ("Tue, 1 Dec 2026 10:00:00 +0000" "Synthetic ${open}" NIL NIL NIL NIL NIL NIL NIL "${messageId(open)}") ` +
                `BODY[HEADER.FIELDS (MESSAGE-ID REFERENCES IN-REPLY-TO)] {${Buffer.byteLength(headers)}}\r\n${headers})\r\n` +
                `${tag} OK done\r\n`,
            );
          }
        } else {
          socket.write(`${tag} OK done\r\n`);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing synthetic IMAP port');
  const store = new MemoryStore(rows);
  const clients: ImapFlow[] = [];
  const provider = new ImapProvider({
    accountId: 'a1',
    email: 'demo@example.test',
    credentials: {
      imap: { host: '127.0.0.1', port: address.port, security: 'starttls', user: 'demo', password: 'synthetic' },
      smtp: { host: '127.0.0.1', port: 1, security: 'starttls', user: 'demo', password: 'synthetic' },
      saveSent: true,
    },
    store,
    imapFactory: (options) => {
      const client = new ImapFlow({ ...options, doSTARTTLS: false, disableAutoIdle: true, logger: false });
      clients.push(client);
      return client;
    },
  });
  cleanups.push(async () => {
    await provider.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { provider, store, searched, clients };
}

const deadlinePage = (): PageOpts => ({ signal: new AbortController().signal, softDeadlineAt: Date.now() + 30_000 });

describe('a search the server refuses', () => {
  it.each([
    ['with a deadline', deadlinePage],
    ['without a deadline', () => undefined],
  ])('fails instead of returning no matches, %s', async (_name, page) => {
    const { provider } = await mailbox({ search: () => 'NO Server error' });
    await expect(provider.listMessages({ text: 'invoice' }, page())).rejects.toMatchObject({
      code: 'provider_unavailable',
      failure: { provider: 'imap', phase: 'search', reason: 'server_no' },
    });
  });

  it.each([
    ['NO [SERVERBUG] Internal error', { reason: 'server_no', responseCode: 'SERVERBUG' }],
    ['NO [X-LOCAL] Internal error', { reason: 'server_no', responseCode: 'other' }],
    // On a read this is a limit on commands or bandwidth, not on storage.
    ['NO [OVERQUOTA] Too much bandwidth used', { reason: 'server_no', responseCode: 'LIMIT' }],
    ['BAD Unknown search key', { reason: 'server_bad' }],
  ])('reports what the server answered: %s', async (reply, failure) => {
    const { provider } = await mailbox({ search: () => reply });
    const error = await provider.listMessages({ text: 'invoice' }, deadlinePage()).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'provider_unavailable' });
    expect((error as { failure?: unknown }).failure).toEqual({ provider: 'imap', phase: 'search', ...failure });
  });

  it('still returns an empty page when nothing matches', async () => {
    const { provider } = await mailbox({ matches: [] });
    await expect(provider.listMessages({ text: 'invoice' }, deadlinePage())).resolves.toMatchObject({
      items: [],
      exhausted: true,
    });
  });

  it('listens to a connection once, however many searches it runs', async () => {
    const { provider, clients } = await mailbox({ matches: [] });
    for (let index = 0; index < 12; index++) await provider.listMessages({ text: `invoice ${index}` });
    expect(clients).toHaveLength(1);
    expect(clients[0]!.listenerCount('response')).toBe(1);
  });

  it('keeps the stored ID of a message it was looking for', async () => {
    // The message left UID 7, so the read looks for it by Message-ID.
    const moved = { ...stored, uid: 7 };
    const { provider, store } = await mailbox({ search: () => 'NO Server error', rows: [moved] });
    await expect(provider.getMessage('m1')).rejects.toMatchObject({
      code: 'provider_unavailable',
      failure: { phase: 'search', reason: 'server_no' },
    });
    expect(store.rows.get('m1')).toEqual(moved);
  });

  it('leaves a thread incomplete with the messages from the other folders', async () => {
    const { provider, searched } = await mailbox({
      search: (folder) => (folder === 'Archive' ? 'NO Server error' : undefined),
    });
    const thread = await provider.getThread('t1');
    expect(thread.incomplete).toBe(true);
    expect(thread.messages.map((message) => message.subject).sort()).toEqual([
      'Synthetic INBOX',
      'Synthetic Projects',
      'Synthetic Sent Messages',
    ]);
    expect(new Set(searched)).toEqual(new Set(FOLDERS));
  });

  it('leaves a stored message it could not look for out of the thread', async () => {
    const moved = { ...stored, id: 'm2', mailboxPath: 'Archive', uid: 7, messageId: '<Archive@example.test>' };
    const { provider, store } = await mailbox({
      search: (folder) => (folder === 'Archive' ? 'NO Server error' : undefined),
      rows: [stored, moved],
    });
    const thread = await provider.getThread('t1');
    expect(thread.incomplete).toBe(true);
    expect(thread.messages.map((message) => message.id)).toContain('m1');
    expect(thread.messages.map((message) => message.id)).not.toContain('m2');
    expect(store.rows.get('m2')).toEqual(moved);
  });

  it('still changes messages by checking for each with a FETCH', async () => {
    const { provider, store, searched } = await mailbox({ search: () => 'NO Server error' });
    await provider.modify(['m1'], 'markRead');
    expect(searched).toEqual(['INBOX']);
    expect(store.rows.get('m1')).toEqual(stored);
  });

  it('returns a complete thread when no search is refused', async () => {
    const { provider } = await mailbox({});
    const thread = await provider.getThread('t1');
    expect(thread.incomplete).toBeUndefined();
    expect(thread.messages).toHaveLength(FOLDERS.length);
  });
});

describe('a folder listing the server refuses', () => {
  it.each([
    ['NO Server error', { reason: 'server_no' }],
    ['NO [SERVERBUG] Internal error', { reason: 'server_no', responseCode: 'SERVERBUG' }],
    ['NO [OVERQUOTA] Too much bandwidth used', { reason: 'server_no', responseCode: 'LIMIT' }],
  ])('reports the response code: %s', async (listing, failure) => {
    const { provider } = await mailbox({ listing });
    const error = await provider.listMessages({}, deadlinePage()).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'provider_unavailable' });
    expect((error as { failure?: unknown }).failure).toEqual({ provider: 'imap', phase: 'search', ...failure });
  });
});
