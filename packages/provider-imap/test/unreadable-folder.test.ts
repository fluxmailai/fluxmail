import { createServer, type Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { ImapFlow } from 'imapflow';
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

type Failure = 'invalid' | 'missing-validity';
const FOLDERS = ['INBOX', 'Sent Messages', 'Broken', 'Archive'];
const source =
  'Message-ID: <root@example.test>\r\nSubject: Synthetic thread\r\nContent-Type: text/plain\r\n\r\nSynthetic body';

const inbox: ImapMessageLocation = {
  id: 'm1',
  accountId: 'a1',
  mailboxPath: 'INBOX',
  uidValidity: '1',
  uid: 1,
  threadId: 't1',
};

/**
 * Real ImapFlow connections against a synthetic server whose folders each hold one message, like a mailbox
 * without an All Mail folder. SELECT of a folder in `broken` gets a reply that ImapFlow can't use, every
 * time or, with `once`, only the first time. A search finds the message only in `found`.
 */
async function mailbox(
  failure: Failure,
  {
    broken = ['Broken'],
    folders = FOLDERS,
    found = folders,
    once = false,
    retire = false,
    stored = [inbox],
  }: {
    broken?: string[];
    folders?: string[];
    found?: string[];
    once?: boolean;
    stored?: ImapMessageLocation[];
    retire?: boolean;
  } = {},
) {
  const sockets = new Set<Socket>();
  const selected: string[] = [];
  const failed = new Set<string>();
  let connections = 0;
  const server = createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    socket.write('* OK [CAPABILITY IMAP4rev1] ready\r\n');
    let open: string | undefined;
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
          const lines = folders.map((name) => `* LIST (\\HasNoChildren) "/" "${name}"\r\n`).join('');
          socket.write(`${lines}${tag} OK done\r\n`);
        } else if (command.startsWith('SELECT') || command.startsWith('EXAMINE')) {
          const path = /"([^"]*)"|(\S+)$/.exec(words.slice(1).join(' '))!;
          const name = path[1] ?? path[2]!;
          selected.push(name);
          if (!broken.includes(name) || (once && failed.has(name))) {
            open = name;
            socket.write(
              `* 1 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT 2] ok\r\n${tag} OK [READ-WRITE] done\r\n`,
            );
          } else if (failure === 'invalid') {
            failed.add(name);
            open = undefined;
            socket.write(`${tag} UNEXPECTED response\r\n`);
          } else {
            failed.add(name);
            open = name;
            socket.write(`* 1 EXISTS\r\n* OK [UIDNEXT 2] ok\r\n${tag} OK [READ-WRITE] done\r\n`);
          }
        } else if (command.includes('SEARCH')) {
          socket.write(`* SEARCH${open && found.includes(open) ? ' 1' : ''}\r\n${tag} OK done\r\n`);
        } else if (command.includes('FETCH')) {
          const subject = `Synthetic ${open ?? 'none'}`;
          if (command.includes('BODY[]')) {
            socket.write(`* 1 FETCH (UID 1 BODY[] {${Buffer.byteLength(source)}}\r\n${source})\r\n${tag} OK done\r\n`);
          } else {
            socket.write(
              `* 1 FETCH (UID 1 FLAGS () INTERNALDATE "01-Dec-2026 10:00:00 +0000" ENVELOPE ("Tue, 1 Dec 2026 10:00:00 +0000" "${subject}" NIL NIL NIL NIL NIL NIL NIL "<root@example.test>"))\r\n${tag} OK done\r\n`,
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
  const provider = new ImapProvider({
    accountId: 'a1',
    email: 'demo@example.test',
    credentials: {
      imap: { host: '127.0.0.1', port: address.port, security: 'starttls', user: 'demo', password: 'synthetic' },
      smtp: { host: '127.0.0.1', port: 1, security: 'starttls', user: 'demo', password: 'synthetic' },
      saveSent: true,
    },
    store: new MemoryStore(stored),
    imapFactory: (options) => {
      const client = new ImapFlow({ ...options, doSTARTTLS: false, disableAutoIdle: true, logger: false });
      return retire ? retiring(client) : client;
    },
  });
  return {
    provider,
    selected,
    connections: () => connections,
    async close() {
      await provider.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * A connection that closes when a folder can't be selected or has no UIDVALIDITY, as a host that pools
 * connections may do so it never lends one in an unknown state.
 */
function retiring(client: ImapFlow): ImapFlow {
  return new Proxy(client, {
    get(target, property) {
      if (property === 'getMailboxLock')
        return async (...args: Parameters<ImapFlow['getMailboxLock']>) => {
          try {
            const lock = await target.getMailboxLock(...args);
            if (!target.mailbox || target.mailbox.uidValidity == null) target.close();
            return lock;
          } catch (error) {
            target.close();
            throw error;
          }
        };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const subjects = (items: Array<{ subject: string }>) => items.map(({ subject }) => subject).sort();

describe('A folder that cannot be opened', () => {
  describe.each(['invalid', 'missing-validity'] as const)('after a %s SELECT reply', (failure) => {
    it.each([
      ['without a folder', {}],
      ['in all folders', { folder: 'all' }],
    ])('is skipped when listing %s, with a warning', async (_name, query) => {
      const test = await mailbox(failure);
      try {
        const page = await test.provider.listMessages(query);
        expect(subjects(page.items)).toEqual(['Synthetic Archive', 'Synthetic INBOX', 'Synthetic Sent Messages']);
        expect(page.exhausted).toBe(false);
        expect(page.nextPageToken).toBeUndefined();
        expect(page.diagnostics).toEqual([
          {
            code: 'folder_unavailable',
            severity: 'warning',
            message:
              'Fluxmail couldn\'t open the folder "Broken", so this result leaves out its mail. The mail server\'s reply to opening it was incomplete or invalid.',
          },
        ]);
      } finally {
        await test.close();
      }
    });

    it('is skipped on a caller-owned search connection', async () => {
      const test = await mailbox(failure);
      try {
        const page = await test.provider.listMessages(
          { folder: 'all' },
          { signal: new AbortController().signal, softDeadlineAt: Date.now() + 30_000 },
        );
        expect(subjects(page.items)).toEqual(['Synthetic Archive', 'Synthetic INBOX', 'Synthetic Sent Messages']);
        expect(page.diagnostics?.map(({ code }) => code)).toEqual(['folder_unavailable']);
      } finally {
        await test.close();
      }
    });

    it('still fails a listing of that folder alone', async () => {
      const test = await mailbox(failure);
      try {
        await expect(test.provider.listMessages({ folder: 'Broken' })).rejects.toMatchObject({
          code: 'provider_unavailable',
          failure: { provider: 'imap', phase: 'select', reason: 'invalid_response' },
        });
      } finally {
        await test.close();
      }
    });

    it('still fails a listing when no folder opens', async () => {
      const test = await mailbox(failure, { broken: FOLDERS });
      try {
        await expect(test.provider.listMessages({ folder: 'all' })).rejects.toMatchObject({
          code: 'provider_unavailable',
          failure: { provider: 'imap', phase: 'select', reason: 'invalid_response' },
        });
      } finally {
        await test.close();
      }
    });

    it('is skipped by a thread search, which reports the thread incomplete', async () => {
      const test = await mailbox(failure);
      try {
        const thread = await test.provider.getThread('t1');
        expect(thread.messages.length).toBeGreaterThan(0);
        expect(thread.incomplete).toBe(true);
        expect(test.selected).toContain('Archive');
      } finally {
        await test.close();
      }
    });

    it('keeps later pages of that search from reporting it exhausted', async () => {
      const test = await mailbox(failure, { folders: ['INBOX', 'Broken', 'Alpha', 'Zeta'] });
      try {
        const first = await test.provider.listMessages({ folder: 'all' }, { pageSize: 2 });
        expect(subjects(first.items)).toEqual(['Synthetic Alpha', 'Synthetic INBOX']);
        expect(first.diagnostics?.map(({ code }) => code)).toEqual(['folder_unavailable']);
        const last = await test.provider.listMessages(
          { folder: 'all' },
          { pageSize: 2, pageToken: first.nextPageToken },
        );
        expect(subjects(last.items)).toEqual(['Synthetic Zeta']);
        expect(last.nextPageToken).toBeUndefined();
        expect(last.exhausted).toBe(false);
      } finally {
        await test.close();
      }
    });

    it('fails a listing once it has tried every folder and none opened', async () => {
      const folders = Array.from({ length: 12 }, (_, index) => `Folder ${index}`);
      const test = await mailbox(failure, { folders, broken: folders });
      try {
        const first = await test.provider.listMessages({ folder: 'all' });
        expect(first.items).toEqual([]);
        expect(first.incompleteReason).toBe('scan_limit');
        expect(first.diagnostics?.map(({ code }) => code)).toEqual([
          ...Array.from({ length: 10 }, () => 'folder_unavailable'),
          'search_incomplete',
        ]);
        await expect(
          test.provider.listMessages({ folder: 'all' }, { pageToken: first.nextPageToken }),
        ).rejects.toMatchObject({
          code: 'provider_unavailable',
          failure: { provider: 'imap', phase: 'select', reason: 'invalid_response' },
        });
      } finally {
        await test.close();
      }
    });

    it('is selected again on a caller-owned search connection after one bad reply', async () => {
      const test = await mailbox(failure, { once: true });
      try {
        const page = await test.provider.listMessages(
          { folder: 'all' },
          { signal: new AbortController().signal, softDeadlineAt: Date.now() + 30_000 },
        );
        expect(subjects(page.items)).toEqual([
          'Synthetic Archive',
          'Synthetic Broken',
          'Synthetic INBOX',
          'Synthetic Sent Messages',
        ]);
        expect(page.diagnostics).toBeUndefined();
        expect(page.exhausted).toBe(true);
        expect(test.selected.filter((name) => name === 'Broken')).toHaveLength(2);
        expect(test.connections()).toBe(1);
      } finally {
        await test.close();
      }
    });

    it.each([
      ['a first page', {}],
      ['a later page after an incomplete first page', { storedOnly: true, skipUnreadable: true }],
    ])('leaves a stored thread message in that folder out of %s', async (_name, opts) => {
      const test = await mailbox(failure, {
        found: [],
        stored: [inbox, { ...inbox, id: 'm2', mailboxPath: 'Broken' }],
      });
      try {
        const thread = await test.provider.getThread('t1', opts);
        expect(thread.messages.map(({ id }) => id)).toEqual(['m1']);
        expect(thread.incomplete).toBe(true);
      } finally {
        await test.close();
      }
    });

    it('fails a later thread page whose first page was complete', async () => {
      const test = await mailbox(failure, { stored: [inbox, { ...inbox, id: 'm2', mailboxPath: 'Broken' }] });
      try {
        await expect(test.provider.getThread('t1', { storedOnly: true })).rejects.toMatchObject({
          code: 'provider_unavailable',
          failure: { provider: 'imap', phase: 'select', reason: 'invalid_response' },
        });
      } finally {
        await test.close();
      }
    });

    it('fails a thread whose only stored message is in that folder', async () => {
      const test = await mailbox(failure, { found: [], stored: [{ ...inbox, mailboxPath: 'Broken' }] });
      try {
        await expect(test.provider.getThread('t1')).rejects.toMatchObject({
          code: 'provider_unavailable',
          failure: { provider: 'imap', phase: 'select', reason: 'invalid_response' },
        });
      } finally {
        await test.close();
      }
    });

    it('ends the page when the failure closes the search connection, and goes on from the next folder', async () => {
      const test = await mailbox(failure, { folders: ['INBOX', 'Alpha', 'Broken', 'Zeta'], retire: true });
      try {
        const search = () => ({ signal: new AbortController().signal, softDeadlineAt: Date.now() + 30_000 });
        const first = await test.provider.listMessages({ folder: 'all' }, search());
        expect(subjects(first.items)).toEqual(['Synthetic Alpha', 'Synthetic INBOX']);
        expect(first.diagnostics?.map(({ code }) => code)).toEqual(['folder_unavailable']);
        expect(first.exhausted).toBe(false);
        expect(first.incompleteReason).toBe('scan_limit');
        const last = await test.provider.listMessages(
          { folder: 'all' },
          { ...search(), pageToken: first.nextPageToken },
        );
        expect(subjects(last.items)).toEqual(['Synthetic Zeta']);
        expect(last.nextPageToken).toBeUndefined();
        expect(last.exhausted).toBe(false);
      } finally {
        await test.close();
      }
    });

    it('fails on the last page when the failure closes the connection and no folder opens', async () => {
      const test = await mailbox(failure, { broken: FOLDERS, retire: true });
      try {
        const search = () => ({ signal: new AbortController().signal, softDeadlineAt: Date.now() + 30_000 });
        let pageToken: string | undefined;
        for (let pages = 1; pages < FOLDERS.length; pages++) {
          const page = await test.provider.listMessages({ folder: 'all' }, { ...search(), pageToken });
          expect(page.items).toEqual([]);
          expect(page.incompleteReason).toBe('scan_limit');
          pageToken = page.nextPageToken;
        }
        await expect(test.provider.listMessages({ folder: 'all' }, { ...search(), pageToken })).rejects.toMatchObject({
          code: 'provider_unavailable',
          failure: { provider: 'imap', phase: 'select', reason: 'invalid_response' },
        });
      } finally {
        await test.close();
      }
    });

    it('is skipped by a thread search when the failure closes the connection', async () => {
      const test = await mailbox(failure, { retire: true });
      try {
        const thread = await test.provider.getThread('t1');
        expect(thread.messages.length).toBeGreaterThan(0);
        expect(thread.incomplete).toBe(true);
        expect(test.selected).toContain('Archive');
      } finally {
        await test.close();
      }
    });
  });
});
