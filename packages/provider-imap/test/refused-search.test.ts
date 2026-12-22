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
  /**
   * The status reply to a search in this folder, such as `NO Server error`. Undefined answers with `matches`, and
   * `silence` never answers. `asked` counts the searches of the folder before this one.
   */
  search?: (folder: string, asked: number) => string | undefined;
  /** The status reply to a FETCH that lists a folder's UIDs. */
  listing?: string;
  /** The status reply to a FETCH of a whole message. */
  body?: string;
  /** UIDs a search matches. */
  matches?: number[];
  /** Folders that hold no messages. */
  empty?: string[];
  /** Metadata replies to answer with only flags, as for a message being expunged. */
  flagsOnly?: number;
  rows?: ImapMessageLocation[];
}

/** Real ImapFlow connections against a synthetic server whose folders each hold one message, with UID 1. */
async function mailbox({
  search = () => undefined,
  listing,
  body: refusedBody,
  matches = [1],
  empty = [],
  flagsOnly = 0,
  rows = [stored],
}: Replies) {
  const sockets = new Set<Socket>();
  const searched: string[] = [];
  const stores: string[] = [];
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
            `* ${empty.includes(open) ? 0 : 1} EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT 2] ok\r\n${tag} OK [READ-WRITE] done\r\n`,
          );
        } else if (command.includes('SEARCH')) {
          const refusal = search(open, searched.filter((folder) => folder === open).length);
          searched.push(open);
          if (refusal === 'silence') continue;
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
          } else if (refusedBody && /BODY(\.PEEK)?\[\]/.test(command)) {
            socket.write(`${tag} ${refusedBody}\r\n`);
          } else if (command.includes('BODY[]')) {
            const body = source(open);
            socket.write(`* 1 FETCH (UID 1 BODY[] {${Buffer.byteLength(body)}}\r\n${body})\r\n${tag} OK done\r\n`);
          } else if (flagsOnly > 0) {
            flagsOnly -= 1;
            socket.write(`* 1 FETCH (UID 1 FLAGS ())\r\n${tag} OK done\r\n`);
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
          if (command.startsWith('UID STORE')) stores.push(command);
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
  return { provider, store, searched, stores, clients };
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

  it('leaves no listeners on a connection that is lent again', async () => {
    const { provider, clients } = await mailbox({ matches: [] });
    for (let index = 0; index < 12; index++) await provider.listMessages({ text: `invoice ${index}` });
    expect(clients).toHaveLength(1);
    expect(clients[0]!.listenerCount('response')).toBe(0);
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

  it('returns the other folders of a search and says which one it left out', async () => {
    const { provider, store } = await mailbox({
      search: (folder) => (folder === 'Archive' ? 'NO Server error' : undefined),
    });
    const page = await provider.listMessages({ text: 'invoice' }, deadlinePage());
    expect(page.items.map((message) => message.folder.id).sort()).toEqual(['INBOX', 'Projects', 'Sent Messages']);
    expect(page.exhausted).toBe(false);
    expect(page.nextPageToken).toBeUndefined();
    expect(page.diagnostics).toMatchObject([
      { code: 'folder_unavailable', message: expect.stringContaining('refused to search the folder "Archive"') },
    ]);
    for (const message of page.items) expect(store.rows.has(message.id)).toBe(true);
    await expect(provider.listMessages({ text: 'invoice', folder: 'Archive' }, deadlinePage())).rejects.toMatchObject({
      failure: { phase: 'search', reason: 'server_no' },
    });
  });

  it('fails a search that finds nothing after a folder refused it', async () => {
    const { provider } = await mailbox({ search: () => 'NO Server error', empty: ['Archive'] });
    await expect(provider.listMessages({ text: 'invoice' }, deadlinePage())).rejects.toMatchObject({
      code: 'provider_unavailable',
      failure: { phase: 'search', reason: 'server_no' },
    });
  });

  it('still stops at the deadline in the folder after one that refused', async () => {
    const { provider } = await mailbox({ search: (folder) => (folder === 'INBOX' ? 'NO Server error' : 'silence') });
    const page = await provider.listMessages(
      { text: 'invoice' },
      { signal: AbortSignal.timeout(3_000), softDeadlineAt: Date.now() + 300 },
    );
    expect(page).toMatchObject({ items: [], exhausted: false, incompleteReason: 'time_limit' });
    expect(page.nextPageToken).toBeDefined();
  });

  it('has nothing to miss in an empty folder', async () => {
    const { provider } = await mailbox({
      search: () => 'NO Nothing to search',
      empty: ['INBOX', 'Archive', 'Sent Messages', 'Projects'],
    });
    await expect(provider.listMessages({ text: 'invoice' }, deadlinePage())).resolves.toMatchObject({
      items: [],
      exhausted: true,
    });
  });

  it('keeps a stored ID when the server refuses only the first lookup of a thread read', async () => {
    // m2 is at UID 1 now. Searching its folder for replies would find it there and store it under a new ID.
    const moved = { ...stored, id: 'm2', mailboxPath: 'Archive', uid: 7, messageId: '<Archive@example.test>' };
    const { provider, store } = await mailbox({
      search: (folder, asked) => (folder === 'Archive' && asked === 0 ? 'NO [LIMIT] Busy' : undefined),
      rows: [stored, moved],
    });
    const thread = await provider.getThread('t1');
    expect(thread.incomplete).toBe(true);
    expect(thread.messages.map((message) => message.id)).toContain('m2');
    expect(store.rows.get('m2')).toMatchObject({ mailboxPath: 'Archive', uid: 1 });
    expect([...store.rows.values()].filter((row) => row.mailboxPath === 'Archive')).toHaveLength(1);
  });

  it('stops a thread read when the server throttles its searches', async () => {
    const { provider, searched } = await mailbox({
      search: () => 'BAD Request is throttled. Suggested Backoff Time: 1 milliseconds',
    });
    await expect(provider.getThread('t1')).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(searched).toHaveLength(1);
  });

  it('changes the messages it can find before it reports one it could not look for', async () => {
    const moved = { ...stored, id: 'm2', uid: 7, messageId: '<other@example.test>' };
    const { provider, store, stores } = await mailbox({ search: () => 'NO Server error', rows: [stored, moved] });
    await expect(provider.modify(['m2', 'm1'], 'markRead')).rejects.toMatchObject({
      code: 'provider_unavailable',
      failure: { phase: 'search', reason: 'server_no' },
    });
    expect(stores).toEqual([expect.stringMatching(/^UID STORE 1 /)]);
    expect(store.rows.get('m2')).toEqual(moved);
  });

  it('goes on to the other folders of a change after a folder refuses a lookup', async () => {
    const moved = { ...stored, id: 'm2', uid: 7, messageId: '<other@example.test>' };
    const elsewhere = { ...stored, id: 'm3', mailboxPath: 'Archive', messageId: '<Archive@example.test>' };
    const { provider, stores } = await mailbox({ search: () => 'NO Server error', rows: [moved, elsewhere] });
    await expect(provider.modify(['m2', 'm3'], 'markRead')).rejects.toMatchObject({
      failure: { phase: 'search', reason: 'server_no' },
    });
    expect(stores).toHaveLength(1);
  });

  it('reads a message that changed mid-read from where it was', async () => {
    const { provider } = await mailbox({ search: () => 'NO Server error', flagsOnly: 1 });
    await expect(provider.getMessage('m1')).resolves.toMatchObject({ id: 'm1', subject: 'Synthetic INBOX' });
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
  it('reports a bandwidth quota that stops a message being read as a limit', async () => {
    const { provider } = await mailbox({ body: 'NO [OVERQUOTA] Too much bandwidth used' });
    await expect(provider.getMessage('m1')).rejects.toMatchObject({
      code: 'provider_unavailable',
      failure: { provider: 'imap', reason: 'server_no', responseCode: 'LIMIT' },
    });
  });
});
