import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { ImapFlow } from 'imapflow';
import { afterEach, expect, it, vi } from 'vitest';
import { ImapProvider } from '../src/imapProvider.js';

const sockets = new Set<Socket>();
let running: Server | undefined;
let provider: ImapProvider | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await provider?.close?.();
  provider = undefined;
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await new Promise((resolve) => running?.close(resolve) ?? resolve(undefined));
  running = undefined;
});

interface CountingServer {
  folders: string[];
  /** LIST-STATUS answers every count with the listing; rejected advertises it and refuses RETURN. */
  listStatus?: 'inline' | 'rejected';
  /** How far each STATUS moves the clock, like a server that takes that long to answer. */
  statusMs?: number;
  /** A folder the server refuses a STATUS for. */
  refused?: string;
  /** How far the folder listing moves the clock, like a connection busy with other commands first. */
  listMs?: number;
  /** Called when the server receives a STATUS, before it answers. */
  onStatus?: (path: string) => void;
}

/** A plaintext IMAP server that lists folders and answers STATUS with three unread messages. */
async function countingProvider(server: CountingServer) {
  const { folders, listStatus, refused } = server;
  const statuses: string[] = [];
  const clients: ImapFlow[] = [];
  const capabilities = `IMAP4rev1${listStatus ? ' LIST-STATUS' : ''}`;
  running = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    socket.write(`* OK [CAPABILITY ${capabilities}] ready\r\n`);
    let buffered = '';
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      let end: number;
      while ((end = buffered.indexOf('\r\n')) >= 0) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        const [tag, command] = line.split(' ');
        const write = (text: string) => !socket.destroyed && socket.write(text);
        switch (command?.toUpperCase()) {
          case 'LIST': {
            // LIST "" "" asks only for the hierarchy delimiter.
            if (line.endsWith(' "" ""')) {
              write(`* LIST (\\Noselect) "/" ""\r\n${tag} OK done\r\n`);
              break;
            }
            if (server.listMs) vi.setSystemTime(Date.now() + server.listMs);
            const returning = / RETURN /i.test(line);
            if (returning && listStatus === 'rejected') {
              write(`${tag} BAD RETURN not supported\r\n`);
              break;
            }
            const rows = folders.map(
              (folder) => `* LIST () "/" "${folder}"\r\n` + (returning ? `* STATUS "${folder}" (UNSEEN 3)\r\n` : ''),
            );
            write(`${rows.join('')}${tag} OK done\r\n`);
            break;
          }
          case 'STATUS': {
            const path = /STATUS "?([^"]+?)"? \(/i.exec(line)![1]!;
            statuses.push(path);
            if (server.statusMs) vi.setSystemTime(Date.now() + server.statusMs);
            server.onStatus?.(path);
            write(
              path === refused
                ? `${tag} NO Permission denied\r\n`
                : `* STATUS "${path}" (UNSEEN 3)\r\n${tag} OK done\r\n`,
            );
            break;
          }
          case 'LOGOUT':
            socket.end(`* BYE bye\r\n${tag} OK done\r\n`);
            break;
          default:
            write(`${tag} OK done\r\n`);
        }
      }
    });
  });
  await new Promise<void>((resolve) => running!.listen(0, '127.0.0.1', resolve));
  const { port } = running.address() as AddressInfo;
  provider = new ImapProvider({
    accountId: 'a1',
    email: 'me@example.com',
    credentials: {
      imap: { host: 'imap.example.com', port: 993, security: 'tls', user: 'me', password: 'secret' },
      smtp: { host: 'smtp.example.com', port: 587, security: 'starttls', user: 'me', password: 'secret' },
      saveSent: true,
    },
    store: {
      findById: async () => undefined,
      findByLocation: async () => undefined,
      findByDraftId: async () => undefined,
      listByThreadId: async () => [],
      save: async () => {},
      remove: async () => {},
      invalidateMailbox: async () => {},
    },
    imapFactory: (options) => {
      const client = new ImapFlow({
        ...options,
        host: '127.0.0.1',
        port,
        secure: false,
        doSTARTTLS: false,
        logger: false,
      });
      clients.push(client);
      return client;
    },
  });
  return { provider, statuses, clients };
}

const folders = ['INBOX', ...Array.from({ length: 10 }, (_, index) => `Project ${index}`)];
const counts = (listed: { id: string; unreadCount?: number }[]) =>
  Object.fromEntries(listed.map((folder) => [folder.id, folder.unreadCount]));

it('lists folders from a server without LIST-STATUS with every unread count', async () => {
  const { provider, statuses } = await countingProvider({ folders });

  const listed = await provider.listFolders();

  expect(statuses).toHaveLength(11);
  expect(listed.every((folder) => folder.unreadCount === 3)).toBe(true);
});

it('stops asking for unread counts after 20 seconds and lists the rest without one', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { provider, statuses } = await countingProvider({ folders, statusMs: 6_000 });

  const listed = await provider.listFolders();

  // STATUS replies at 6, 12, 18 and 24 seconds; nothing is sent after that.
  expect(statuses).toEqual(['INBOX', 'Project 0', 'Project 1', 'Project 2']);
  expect(listed).toHaveLength(11);
  expect(counts(listed)).toMatchObject({ INBOX: 3, 'Project 2': 3, 'Project 3': undefined, 'Project 9': undefined });
});

it('keeps the limit when a server advertises LIST-STATUS but refuses it', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { provider, statuses } = await countingProvider({ folders, listStatus: 'rejected', statusMs: 6_000 });

  const listed = await provider.listFolders();

  expect(statuses).toHaveLength(4);
  expect(listed.filter((folder) => folder.unreadCount === 3)).toHaveLength(4);
});

it('takes every unread count from a LIST-STATUS listing', async () => {
  const { provider, statuses } = await countingProvider({ folders, listStatus: 'inline' });

  const listed = await provider.listFolders();

  expect(statuses).toEqual([]);
  expect(listed.every((folder) => folder.unreadCount === 3)).toBe(true);
});

it('lists a folder without an unread count when the server refuses its STATUS', async () => {
  const { provider } = await countingProvider({ folders: ['INBOX', 'Shared', 'Archive'], refused: 'Shared' });

  expect(counts(await provider.listFolders())).toEqual({ INBOX: 3, Shared: undefined, Archive: 3 });
});

it('lists every count after a listing that started during another one', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  let second: Promise<{ unreadCount?: number }[]> | undefined;
  const server: CountingServer = {
    folders,
    statusMs: 500,
    // The second listing starts at the first one's second STATUS. Both finish within the limit, the first
    // one first.
    onStatus: (path) => {
      if (path === 'Project 0' && !second) second = provider.listFolders();
    },
  };
  const { provider, clients } = await countingProvider(server);

  const first = await provider.listFolders();
  const overlapping = await second!;
  server.onStatus = undefined;
  vi.setSystemTime(Date.now() + 60_000);
  const listed = await provider.listFolders();

  expect(clients).toHaveLength(1);
  for (const listing of [first, overlapping, listed])
    expect(listing.every((folder) => folder.unreadCount === 3)).toBe(true);
});

it('answers a STATUS another operation sends while a listing is past its limit', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  let other: Promise<unknown> | undefined;
  const server: CountingServer = {
    folders,
    statusMs: 6_000,
    // At the listing's fourth STATUS, 24 seconds in, something else on the connection asks for one.
    onStatus: (path) => {
      if (path === 'Project 2') other = clients[0]!.status('Project 9', { unseen: true });
    },
  };
  const { provider, clients } = await countingProvider(server);

  await provider.listFolders();

  await expect(other).resolves.toEqual({ path: 'Project 9', unseen: 3 });
});

it('starts the limit at the first STATUS, after the connection was busy with other commands', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { provider } = await countingProvider({ folders, listMs: 25_000 });

  const listed = await provider.listFolders();

  expect(listed.every((folder) => folder.unreadCount === 3)).toBe(true);
});

it('asks for the inbox count past the limit when the server lists the inbox last', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { provider, statuses } = await countingProvider({ folders: [...folders.slice(1), 'INBOX'], statusMs: 6_000 });

  const listed = await provider.listFolders();

  expect(statuses).toEqual(['Project 0', 'Project 1', 'Project 2', 'Project 3', 'INBOX']);
  expect(counts(listed)).toMatchObject({ INBOX: 3, 'Project 4': undefined });
});
