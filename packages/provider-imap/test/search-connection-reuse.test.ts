import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ImapFlow } from 'imapflow';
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

interface Connection {
  socket: Socket;
  /** The first word or two of each command the client sent, such as LOGIN or UID SEARCH. */
  commands: string[];
  closed: boolean;
}

interface ServerOptions {
  /** How long a search of each folder takes. It answers at once without it. */
  searchMs?: (folder: string) => number;
  /** Runs before a command is answered. Returning false leaves it unanswered. */
  onCommand?: (connection: Connection, command: string, tag: string) => boolean | void;
}

const FOLDERS = ['INBOX', 'Projects'];
const MESSAGES = 3;

/** A plaintext IMAP server with two folders of three messages each. It records every connection. */
async function startServer({ searchMs = () => 0, onCommand }: ServerOptions = {}) {
  const connections: Connection[] = [];
  const server: Server = createServer((socket: Socket) => {
    const connection: Connection = { socket, commands: [], closed: false };
    connections.push(connection);
    socket.setEncoding('utf8');
    socket.write('* OK [CAPABILITY IMAP4rev1] ready\r\n');
    let selected = 'INBOX';
    let buffered = '';
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      let end: number;
      while ((end = buffered.indexOf('\r\n')) >= 0) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        const [tag, ...words] = line.split(' ');
        const command = words.join(' ').toUpperCase();
        const name = command.startsWith('UID ') ? words.slice(0, 2).join(' ').toUpperCase() : words[0]!.toUpperCase();
        connection.commands.push(name);
        if (onCommand?.(connection, name, tag!) === false) continue;
        const write = (text: string) => {
          if (!socket.destroyed) socket.write(text);
        };
        if (name === 'LIST') {
          write(`${FOLDERS.map((path) => `* LIST (\\HasNoChildren) "/" ${path}\r\n`).join('')}${tag} OK done\r\n`);
        } else if (name === 'SELECT' || name === 'EXAMINE') {
          selected = FOLDERS.find((path) => command.includes(path.toUpperCase())) ?? 'INBOX';
          write(
            `* ${MESSAGES} EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT ${MESSAGES + 1}] ok\r\n${tag} OK [READ-WRITE] done\r\n`,
          );
        } else if (name === 'UID SEARCH') {
          setTimeout(() => write(`* SEARCH 1 2 3\r\n${tag} OK done\r\n`), searchMs(selected)).unref();
        } else if (name === 'UID FETCH' || name === 'FETCH') {
          const rows = [1, 2, 3].map(
            (uid) =>
              `* ${uid} FETCH (UID ${uid} FLAGS () INTERNALDATE "01-Jan-2026 12:00:00 +0000" ` +
              `ENVELOPE (NIL "${selected} ${uid}" NIL NIL NIL NIL NIL NIL NIL "<${selected}-${uid}@example.com>") ` +
              `BODYSTRUCTURE ("TEXT" "PLAIN" NIL NIL NIL "7BIT" 1 1))\r\n`,
          );
          write(`${rows.join('')}${tag} OK done\r\n`);
        } else if (name === 'LOGOUT') {
          socket.end(`* BYE bye\r\n${tag} OK done\r\n`);
        } else {
          write(`${tag} OK done\r\n`);
        }
      }
    });
    socket.on('close', () => {
      connection.closed = true;
    });
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The test server has no port.');
  return { server, port: address.port, connections };
}

let running: Server | undefined;
let provider: ImapProvider | undefined;
let open: Connection[] = [];
afterEach(async () => {
  await provider?.close();
  provider = undefined;
  for (const connection of open) connection.socket.destroy();
  open = [];
  await new Promise((resolve) => running?.close(resolve) ?? resolve(undefined));
  running = undefined;
});

async function setup(options: ServerOptions & { searchConnectionIdleMs?: number; socketTimeoutMs?: number } = {}) {
  const { searchConnectionIdleMs, socketTimeoutMs, ...serverOptions } = options;
  const { server, port, connections } = await startServer(serverOptions);
  running = server;
  open = connections;
  const created = new ImapProvider({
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
        logger: false,
        ...(socketTimeoutMs !== undefined ? { socketTimeout: socketTimeoutMs } : {}),
      }),
    ...(searchConnectionIdleMs !== undefined ? { searchConnectionIdleMs } : {}),
  });
  provider = created;
  const list = (query: { folder?: string; text?: string } = { folder: 'INBOX' }, softBudgetMs = 5_000) =>
    created.listMessages(query, {
      pageSize: 10,
      signal: new AbortController().signal,
      softDeadlineAt: Date.now() + softBudgetMs,
    });
  return { provider: created, connections, list };
}

const closed = (connection: Connection) => expect.poll(() => connection.closed).toBe(true);
const subjects = (page: { items: { subject: string }[] }) => page.items.map((message) => message.subject);

describe('IMAP list and search connections', () => {
  it('opens and closes a connection for each call unless asked to keep it', async () => {
    const { connections, list } = await setup();

    await list();
    await list();

    expect(connections).toHaveLength(2);
    await closed(connections[0]!);
    await closed(connections[1]!);
  });

  it('runs the next list or search on the connection the last one left', async () => {
    const { connections, list } = await setup({ searchConnectionIdleMs: 5_000 });

    const first = await list();
    const sent = connections[0]!.commands.length;
    const second = await list({ folder: 'INBOX', text: 'invoice' });

    expect(subjects(first)).toEqual(['INBOX 3', 'INBOX 2', 'INBOX 1']);
    expect(subjects(second)).toEqual(['INBOX 3', 'INBOX 2', 'INBOX 1']);
    expect(connections).toHaveLength(1);
    expect(connections[0]!.closed).toBe(false);
    // The second call signs in, lists the folders and opens the folder no more.
    const later = connections[0]!.commands.slice(sent);
    expect(later).toContain('UID SEARCH');
    expect(later).not.toContain('LOGIN');
    expect(later).not.toContain('LIST');
    expect(later).not.toContain('SELECT');
  });

  it('closes the kept connection once nothing has used it for the idle time', async () => {
    const { connections, list } = await setup({ searchConnectionIdleMs: 100 });

    await list();
    await closed(connections[0]!);
    await list();

    expect(connections).toHaveLength(2);
  });

  it('closes the kept connection with the provider', async () => {
    const { provider, connections, list } = await setup({ searchConnectionIdleMs: 60_000 });

    await list();
    expect(connections[0]!.closed).toBe(false);
    await provider.close();

    await closed(connections[0]!);
  });

  it('does not keep the connection of a call the provider was closed during', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { provider, connections, list } = await setup({
      searchConnectionIdleMs: 60_000,
      searchMs: () => 200,
      onCommand: (_connection, command) => {
        if (command === 'UID SEARCH') release();
      },
    });

    const search = list({ folder: 'INBOX', text: 'invoice' });
    await held;
    await provider.close();
    await search;

    await closed(connections[0]!);
  });

  it('keeps one connection when two calls run at once', async () => {
    const { connections, list } = await setup({ searchConnectionIdleMs: 5_000, searchMs: () => 100 });

    await Promise.all([list({ folder: 'INBOX', text: 'invoice' }), list({ folder: 'INBOX', text: 'invoice' })]);

    expect(connections).toHaveLength(2);
    await expect.poll(() => connections.filter((connection) => connection.closed)).toHaveLength(1);
    await list();
    // The third call runs on the one that was kept.
    expect(connections).toHaveLength(2);
  });

  it('does not keep a connection whose search it stopped waiting for', async () => {
    // A page gives up on the second folder's search at its soft deadline and returns the first folder's mail.
    const { connections, list } = await setup({
      searchConnectionIdleMs: 5_000,
      searchMs: (folder) => (folder === 'Projects' ? 2_000 : 0),
    });

    const page = await list({ text: 'invoice' }, 300);

    expect(subjects(page)).toEqual(['INBOX 3', 'INBOX 2', 'INBOX 1']);
    expect(page).toMatchObject({ incomplete: true, incompleteReason: 'time_limit' });
    await closed(connections[0]!);
    await list();
    expect(connections).toHaveLength(2);
  });

  it('keeps the connection of a call the server refused for its own reasons', async () => {
    const { connections, list } = await setup({ searchConnectionIdleMs: 5_000 });

    await expect(list({ folder: 'Missing' })).rejects.toMatchObject({ code: 'not_found' });
    await list();

    expect(connections).toHaveLength(1);
  });

  it('opens a new connection when the server closed the kept one', async () => {
    const { connections, list } = await setup({ searchConnectionIdleMs: 5_000 });

    await list();
    connections[0]!.socket.destroy();
    await closed(connections[0]!);
    const page = await list();

    expect(subjects(page)).toEqual(['INBOX 3', 'INBOX 2', 'INBOX 1']);
    expect(connections).toHaveLength(2);
  });

  /** A server whose first connection drops at the next command it gets once `drop` is called. */
  async function droppingServer() {
    let armed = false;
    const made = await setup({
      searchConnectionIdleMs: 5_000,
      onCommand: (connection) => {
        if (!armed || connection !== made.connections[0]) return;
        connection.socket.destroy();
        return false;
      },
    });
    return {
      ...made,
      drop: () => {
        armed = true;
      },
    };
  }

  it('runs the call again on a new connection when the kept one drops as it is used', async () => {
    const { connections, list, drop } = await droppingServer();

    await list();
    drop();
    const page = await list();

    expect(subjects(page)).toEqual(['INBOX 3', 'INBOX 2', 'INBOX 1']);
    expect(connections).toHaveLength(2);
    expect(connections[1]!.commands).toContain('LOGIN');
  });

  it.each([
    ['listing', { folder: 'all' }],
    ['search', { folder: 'all', text: 'invoice' }],
  ])('reads every folder again when the kept one drops during a %s of several', async (_kind, query) => {
    const { connections, list, drop } = await droppingServer();
    const everything = ['INBOX 3', 'INBOX 2', 'INBOX 1', 'Projects 3', 'Projects 2', 'Projects 1'];

    expect(subjects(await list(query))).toEqual(everything);
    drop();
    const page = await list(query);

    expect(subjects(page)).toEqual(everything);
    expect(page.diagnostics).toBeUndefined();
    expect(page.incomplete).toBeUndefined();
    expect(connections).toHaveLength(2);
  });

  it('fails a call whose new connection drops once it is open, without a third', async () => {
    let armed = false;
    const { connections, list } = await setup({
      searchConnectionIdleMs: 5_000,
      onCommand: (connection, command) => {
        if (!armed || (connection !== connections[0] && command !== 'SELECT')) return;
        connection.socket.destroy();
        return false;
      },
    });

    await list();
    armed = true;

    await expect(list()).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(connections).toHaveLength(2);
  });

  it('does not run a search again that the kept connection gave up waiting for', async () => {
    const { connections, list } = await setup({
      searchConnectionIdleMs: 5_000,
      socketTimeoutMs: 300,
      searchMs: () => 2_000,
    });

    await list();

    await expect(list({ folder: 'INBOX', text: 'invoice' })).rejects.toMatchObject({
      failure: { phase: 'search', reason: 'search_timeout' },
    });
    expect(connections).toHaveLength(1);
    // A connection that failed is not kept either.
    await closed(connections[0]!);
  });

  it('gives up the kept connection when the server refuses another sign-in', async () => {
    // The server allows one connection at a time and refuses a second sign-in.
    const { provider, connections, list } = await setup({
      searchConnectionIdleMs: 5_000,
      onCommand: (connection, command, tag) => {
        if (command !== 'LOGIN' || !connections.some((other) => other !== connection && !other.closed)) return;
        connection.socket.write(`${tag} NO [LIMIT] Too many connections\r\n`);
        return false;
      },
    });

    await list();

    // The call that needs the place gets it: the kept connection closes and the sign-in runs again.
    await expect(provider.listFolders()).resolves.toHaveLength(2);
    expect(connections[0]!.closed).toBe(true);
    expect(connections).toHaveLength(3);
  });

  it('connects again when the kept connection no longer answers', async () => {
    // The network went away without closing the connection, so the server gets nothing and sends nothing.
    let silent = false;
    const { connections, list } = await setup({
      searchConnectionIdleMs: 30_000,
      onCommand: (connection) => !(silent && connection === connections[0]),
    });

    await list();
    silent = true;
    const started = Date.now();
    const page = await list();

    expect(subjects(page)).toEqual(['INBOX 3', 'INBOX 2', 'INBOX 1']);
    expect(connections).toHaveLength(2);
    await closed(connections[0]!);
    // It waits for the kept connection about two seconds, not until the page's deadline.
    expect(Date.now() - started).toBeLessThan(4_000);
  }, 10_000);

  it('asks a kept connection about new mail once before a listing', async () => {
    const { connections, list } = await setup({ searchConnectionIdleMs: 5_000 });

    await list();
    const sent = connections[0]!.commands.length;
    await list();

    expect(connections[0]!.commands.slice(sent).filter((command) => command === 'NOOP')).toHaveLength(1);
  });

  it('closes the kept connection of a call that was canceled before it started', async () => {
    const { provider, connections, list } = await setup({ searchConnectionIdleMs: 5_000 });
    await list();
    const controller = new AbortController();
    controller.abort(new Error('canceled'));

    await expect(provider.listMessages({ folder: 'INBOX' }, { signal: controller.signal })).rejects.toThrow('canceled');

    await closed(connections[0]!);
  });
});
