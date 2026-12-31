import { createServer, type Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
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

const FOLDERS = ['INBOX', 'Sent Messages', 'Archive', 'Projects', 'Drafts'];
const SOCKET_TIMEOUT_MS = 500;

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

/**
 * Real ImapFlow connections against a synthetic server whose folders each hold one message in reply to the stored
 * one. A search in a folder in `stalled` gets no answer, like a server still reading every message's headers, so
 * the client closes the connection when its socket timeout passes. Other connections still get answers unless
 * `busyAfterStall` is set, when a connection opened after a stalled search gets no greeting. A search in a folder in
 * `slow` gets no answer either, or only after `slowMs`, but the server keeps saying that it is working, so the socket
 * timeout never passes.
 */
async function mailbox({
  stalled = [],
  slow = [],
  slowMs,
  busyAfterStall = false,
  refuseSecondLogin,
  onSelect,
  onSearch,
  beforeAppend,
}: {
  stalled?: string[];
  slow?: string[];
  slowMs?: number;
  busyAfterStall?: boolean;
  /** The server's answer to a LOGIN on any connection after the first. */
  refuseSecondLogin?: string;
  /** Called when a folder is opened, before the server answers. */
  onSelect?: (folder: string) => void;
  /** Called when the client starts a search. */
  onSearch?: (folder: string) => void;
  /** The client saves a message once this settles. */
  beforeAppend?: Promise<void>;
}) {
  const sockets = new Set<Socket>();
  let connections = 0;
  const searched: string[] = [];
  let stalledOnce = false;
  let recovered = false;
  const server = createServer((socket) => {
    sockets.add(socket);
    connections += 1;
    const connection = connections;
    let working: NodeJS.Timeout | undefined;
    socket.on('close', () => {
      sockets.delete(socket);
      clearInterval(working);
    });
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    if (busyAfterStall && stalledOnce && !recovered) return;
    socket.write('* OK [CAPABILITY IMAP4rev1] ready\r\n');
    let open: string | undefined;
    let buffered = '';
    let literal = 0;
    let appendTag = '';
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      let end: number;
      while (true) {
        if (literal) {
          if (buffered.length < literal + 2) return;
          buffered = buffered.slice(literal + 2);
          literal = 0;
          socket.write(`${appendTag} OK [APPENDUID 1 1] done\r\n`);
        }
        if ((end = buffered.indexOf('\r\n')) < 0) return;
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        const [tag, ...words] = line.split(' ');
        const command = words.join(' ').toUpperCase();
        if (command === 'LIST "" ""') {
          socket.write(`* LIST (\\Noselect) "/" ""\r\n${tag} OK done\r\n`);
        } else if (command.startsWith('LIST')) {
          const lines = FOLDERS.map((name) => `* LIST (\\HasNoChildren) "/" "${name}"\r\n`).join('');
          socket.write(`${lines}${tag} OK done\r\n`);
        } else if (command.startsWith('LOGIN') && refuseSecondLogin && connection > 1) {
          socket.write(`${tag} ${refuseSecondLogin}\r\n`);
        } else if (command.startsWith('APPEND')) {
          literal = Number(/\{(\d+)\}$/.exec(command)![1]);
          appendTag = tag!;
          socket.write('+ ready\r\n');
        } else if (command.startsWith('SELECT') || command.startsWith('EXAMINE')) {
          const path = /"([^"]*)"|(\S+)$/.exec(words.slice(1).join(' '))!;
          open = path[1] ?? path[2]!;
          onSelect?.(open);
          socket.write(
            `* 1 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT 2] ok\r\n${tag} OK [READ-WRITE] done\r\n`,
          );
        } else if (command.includes('SEARCH')) {
          searched.push(open!);
          if (slow.includes(open!)) {
            working = setInterval(() => socket.write('* OK Still searching\r\n'), SOCKET_TIMEOUT_MS / 5);
            if (slowMs !== undefined)
              setTimeout(() => {
                clearInterval(working);
                socket.write(`* SEARCH 1\r\n${tag} OK done\r\n`);
              }, slowMs);
          } else if (stalled.includes(open!)) stalledOnce = true;
          else socket.write(`* SEARCH 1\r\n${tag} OK done\r\n`);
        } else if (command.includes('FETCH')) {
          const folder = open!;
          if (command.includes('BODY[]')) {
            const body = source(folder);
            socket.write(`* 1 FETCH (UID 1 BODY[] {${Buffer.byteLength(body)}}\r\n${body})\r\n${tag} OK done\r\n`);
          } else {
            const headers = `Message-ID: ${messageId(folder)}\r\nIn-Reply-To: <root@example.test>\r\n\r\n`;
            socket.write(
              `* 1 FETCH (UID 1 FLAGS () INTERNALDATE "01-Dec-2026 10:00:00 +0000" ` +
                `ENVELOPE ("Tue, 1 Dec 2026 10:00:00 +0000" "Synthetic ${folder}" NIL NIL NIL NIL NIL NIL NIL "${messageId(folder)}") ` +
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
  const store = new MemoryStore([stored]);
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
      const client = new ImapFlow({
        ...options,
        doSTARTTLS: false,
        disableAutoIdle: true,
        socketTimeout: SOCKET_TIMEOUT_MS,
        greetingTimeout: SOCKET_TIMEOUT_MS,
        logger: false,
      });
      const search = client.search.bind(client);
      client.search = (...args) => {
        if (client.mailbox) onSearch?.(client.mailbox.path);
        return search(...args);
      };
      const append = client.append.bind(client);
      client.append = async (...args) => {
        await beforeAppend;
        return append(...args);
      };
      return client;
    },
  });
  return {
    provider,
    store,
    searched,
    connections: () => connections,
    recover() {
      recovered = true;
    },
    async close() {
      await provider.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const subjects = (items: Array<{ subject: string }>) => items.map(({ subject }) => subject).sort();

describe('A thread search the mail server does not answer in time', () => {
  it('returns the stored messages and reports the thread incomplete', async () => {
    const test = await mailbox({ stalled: ['INBOX'] });
    try {
      const thread = await test.provider.getThread('t1');
      expect(subjects(thread.messages)).toEqual(['Synthetic INBOX']);
      expect(thread.incomplete).toBe(true);
      // The search stops at the folder that didn't answer instead of trying the others.
      expect(test.searched).toEqual(['INBOX']);
    } finally {
      await test.close();
    }
  });

  it('keeps the replies found in folders searched before it', async () => {
    const test = await mailbox({ stalled: ['Archive'] });
    try {
      const thread = await test.provider.getThread('t1', { searchDeadlineAt: Date.now() + 30_000 });
      expect(subjects(thread.messages)).toEqual(['Synthetic INBOX', 'Synthetic Sent Messages']);
      expect(thread.incomplete).toBe(true);
      expect(test.searched).toEqual(['INBOX', 'Sent Messages', 'Archive']);

      // A later page reads the same messages from the store.
      const later = await test.provider.getThread('t1', { storedOnly: true, skipUnreadable: true });
      expect(subjects(later.messages)).toEqual(['Synthetic INBOX', 'Synthetic Sent Messages']);
    } finally {
      await test.close();
    }
  });

  it('keeps the messages it read when the server answers no new connection after the search', async () => {
    const test = await mailbox({ stalled: ['Archive'], busyAfterStall: true });
    try {
      const thread = await test.provider.getThread('t1', { searchDeadlineAt: Date.now() + 30_000 });
      expect(subjects(thread.messages)).toEqual(['Synthetic INBOX']);
      expect(thread.incomplete).toBe(true);
      // The reply it found but couldn't read leaves the thread, so a later page counts the same messages once the
      // server answers again.
      expect((await test.store.listByThreadId('t1')).map(({ id }) => id)).toEqual(['m1']);
      test.recover();
      const later = await test.provider.getThread('t1', { storedOnly: true, skipUnreadable: true });
      expect(subjects(later.messages)).toEqual(['Synthetic INBOX']);
    } finally {
      await test.close();
    }
  });

  describe('while the server says it is still working', () => {
    const BUDGET_MS = 30_000;
    /** The clock jumps to `late` past the deadline when the thread search opens Archive, or starts to search it. */
    const readLate = async (
      late: number,
      options: Omit<Parameters<typeof mailbox>[0], 'onSelect' | 'onSearch' | 'beforeAppend'>,
      { jumpAt = 'search', withDraft = false }: { jumpAt?: 'select' | 'search'; withDraft?: boolean } = {},
    ) => {
      const now = Date.now.bind(Date);
      let ahead = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + ahead);
      let searching!: () => void;
      let draft: Promise<unknown> | undefined;
      const test = await mailbox({
        ...options,
        onSelect: (folder) => {
          if (folder === 'Archive' && jumpAt === 'select') ahead = BUDGET_MS + late;
          if (folder === 'Sent Messages' && withDraft)
            draft ??= test.provider.createDraft({
              to: [{ email: 'demo@example.test' }],
              subject: 'Queued',
              body: { text: 'Synthetic body' },
            });
        },
        onSearch: (folder) => {
          if (folder !== 'Archive') return;
          ahead = BUDGET_MS + late;
          searching();
        },
        // The draft waits behind the search.
        beforeAppend: new Promise((resolve) => (searching = resolve)),
      });
      try {
        const thread = await test.provider.getThread('t1', { searchDeadlineAt: Date.now() + BUDGET_MS });
        expect(thread.incomplete).toBe(true);
        return {
          found: subjects(thread.messages),
          searched: test.searched,
          draft: await draft,
          connections: test.connections(),
        };
      } finally {
        clock.mockRestore();
        await test.close();
      }
    };

    it('gives up on a search that runs well past the deadline and returns what it found', async () => {
      const { found, searched, connections } = await readLate(4_500, { slow: ['Archive'] });
      expect(found).toEqual(['Synthetic INBOX', 'Synthetic Sent Messages']);
      expect(searched).toEqual(['INBOX', 'Sent Messages', 'Archive']);
      // The reply is read on a new connection, since the first one is still searching.
      expect(connections).toBe(2);
    });

    it('keeps the replies of a search that finishes soon after the deadline, and its connection', async () => {
      const { found, searched, connections } = await readLate(1_000, {});
      expect(found).toEqual(['Synthetic Archive', 'Synthetic INBOX', 'Synthetic Sent Messages']);
      expect(searched).toEqual(['INBOX', 'Sent Messages', 'Archive']);
      expect(connections).toBe(1);
    });

    it('starts no search once the deadline passed while it opened the folder', async () => {
      const { found, searched, connections } = await readLate(6_000, {}, { jumpAt: 'select' });
      expect(found).toEqual(['Synthetic INBOX', 'Synthetic Sent Messages']);
      expect(searched).toEqual(['INBOX', 'Sent Messages']);
      expect(connections).toBe(1);
    });

    it.each(['NO [LIMIT] Too many connections', 'NO Login failed'])(
      'keeps the messages it read when the server answers the next sign-in with "%s"',
      async (refuseSecondLogin) => {
        const { found } = await readLate(4_500, { slow: ['Archive'], refuseSecondLogin });
        expect(found).toEqual(['Synthetic INBOX']);
      },
    );

    it('keeps the connection open for a draft that waits behind the search', async () => {
      const { found, draft, connections } = await readLate(
        4_500,
        { slow: ['Archive'], slowMs: 1_000 },
        { withDraft: true },
      );
      expect(draft).toMatchObject({ draftId: expect.any(String) });
      expect(found).toEqual(['Synthetic INBOX', 'Synthetic Sent Messages']);
      expect(connections).toBe(1);
    });
  });

  it('still fails a listing whose search the server does not answer', async () => {
    const test = await mailbox({ stalled: ['INBOX'] });
    try {
      await expect(test.provider.listMessages({ folder: 'INBOX', text: 'synthetic' })).rejects.toMatchObject({
        code: 'provider_unavailable',
        failure: { provider: 'imap', phase: 'search', reason: 'search_timeout' },
      });
    } finally {
      await test.close();
    }
  });
});
