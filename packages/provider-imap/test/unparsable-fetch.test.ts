import { createServer, type Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { ImapFlow } from 'imapflow';
import { ImapProvider } from '../src/imapProvider.js';
import type { ImapMessageLocation, ImapStateStore } from '../src/types.js';

class MemoryStore implements ImapStateStore {
  rows = new Map<string, ImapMessageLocation>();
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

interface Mail {
  uid: number;
  from: { name: string; mailbox: string; host: string };
  subject: string;
  /** The Subject header as sent, when it differs from the decoded subject. */
  rawSubject?: string;
  messageId: string;
  inReplyTo?: string;
  date: string;
  internalDate: string;
  flags: string[];
  body: string;
  /** The sender's name as the ENVELOPE quotes it, sent as written with nothing escaped. */
  envelopeName?: string;
  /** The whole message as the server stores it, when it is more than the headers and the body. */
  source?: string;
  /**
   * What the server gets wrong for this message. `envelope` and `structure` send that item with a quote the
   * server didn't escape, as iCloud does for some messages. `row` does so for every reply but one to a fetch of
   * the UID alone. `flags` and `date` do so in the FLAGS or the INTERNALDATE, so every reply that has that
   * item breaks. `expunged` lists the message in searches but answers no fetch for it.
   */
  broken?: 'envelope' | 'structure' | 'row' | 'flags' | 'date' | 'expunged';
  /**
   * What the server can't read of this message: its `structure`, its `flags`, its `date`, or everything but its
   * UID (`content`). It leaves the message out of a fetch that asks for that. With `all`, it also leaves the message
   * out when asked for the UID again, after listing it with the folder's UIDs.
   */
  unread?: 'structure' | 'flags' | 'date' | 'content' | 'all';
  /** The items the server still sends in such a fetch, before it refuses the message. */
  partial?: RegExp;
}

const literal = (value: string) => `{${Buffer.byteLength(value)}}\r\n${value}`;
const quoted = (value: string) => `"${value.replace(/["\\]/g, (match) => `\\${match}`)}"`;

function headersOf(mail: Mail): [string, string][] {
  return [
    ['Date', mail.date],
    ['From', `${quoted(mail.from.name)} <${mail.from.mailbox}@${mail.from.host}>`],
    ['To', 'Demo <demo@example.test>'],
    ['Subject', mail.rawSubject ?? mail.subject],
    ['Message-ID', mail.messageId],
    ...(mail.inReplyTo ? ([['In-Reply-To', mail.inReplyTo]] as [string, string][]) : []),
    ['Content-Type', 'text/plain; charset=utf-8'],
  ];
}

const headerBlock = (headers: [string, string][]) =>
  `${headers.map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n`;

/** One FETCH reply for the items a command asked for. */
function fetchRow(mail: Mail, seq: number, command: string): string {
  const upper = command.toUpperCase();
  const breakRow = mail.broken === 'row' && /FLAGS|ENVELOPE|BODY/.test(upper);
  const items = [`UID ${mail.uid}`];
  if (upper.includes('FLAGS'))
    items.push(
      `FLAGS (${[...mail.flags, ...(mail.broken === 'flags' ? ['"an "unescaped" keyword"'] : [])].join(' ')})`,
    );
  if (upper.includes('INTERNALDATE'))
    items.push(`INTERNALDATE "${mail.broken === 'date' ? `"${mail.internalDate}"` : mail.internalDate}"`);
  if (upper.includes('ENVELOPE')) {
    // The Message-ID's quotes are not escaped, which IMAP doesn't allow in a quoted string.
    const messageId = mail.broken === 'envelope' ? `"${mail.messageId}"` : quoted(mail.messageId);
    const name = mail.envelopeName === undefined ? quoted(mail.from.name) : `"${mail.envelopeName}"`;
    const address = `((${name} NIL ${quoted(mail.from.mailbox)} ${quoted(mail.from.host)}))`;
    items.push(
      `ENVELOPE (${quoted(mail.date)} ${quoted(mail.subject)} ${address} ${address} ${address} ` +
        `(("Demo" NIL "demo" "example.test")) NIL NIL ${mail.inReplyTo ? quoted(mail.inReplyTo) : 'NIL'} ${messageId})`,
    );
  }
  if (upper.includes('BODYSTRUCTURE')) {
    // A parameter value with a quote the server didn't escape.
    const name = mail.broken === 'structure' ? ' "NAME" "the "final" plan.txt"' : '';
    items.push(
      `BODYSTRUCTURE ("TEXT" "PLAIN" ("CHARSET" "utf-8"${name}) NIL NIL "7BIT" ${Buffer.byteLength(mail.body)} 1 NIL NIL NIL NIL)`,
    );
  }
  const headers = headersOf(mail);
  for (const match of command.matchAll(/BODY\.PEEK\[([^\]]*)\](?:<(\d+)\.(\d+)>)?/gi)) {
    const section = match[1] ?? '';
    let content: string;
    if (/^HEADER\.FIELDS/i.test(section)) {
      const names = (/\(([^)]*)\)/.exec(section)?.[1] ?? '').toLowerCase().split(/\s+/);
      content = headerBlock(headers.filter(([name]) => names.includes(name.toLowerCase())));
    } else if (/^HEADER$/i.test(section)) content = headerBlock(headers);
    else if (section === '') content = mail.source ?? headerBlock(headers) + mail.body;
    else if (/\.MIME$/i.test(section))
      content = 'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\n';
    else content = mail.body;
    const start = match[2] === undefined ? undefined : Number(match[2]);
    if (start !== undefined) content = content.slice(start, start + Number(match[3]));
    items.push(`BODY[${section}]${start === undefined ? '' : `<${start}>`} ${literal(content)}`);
  }
  if (breakRow) items.push('X-NOTE "an "unescaped" quote"');
  return `* ${seq} FETCH (${items.join(' ')})\r\n`;
}

/** What a server has to read a message for. It can answer its UID without. */
const CONTENT = /FLAGS|INTERNALDATE|BODY/;

/** Whether a FETCH asks for something the server can't read of the message. */
function unread(mail: Mail, command: string): boolean {
  const upper = command.toUpperCase();
  if (mail.unread === 'structure') return upper.includes('BODYSTRUCTURE');
  if (mail.unread === 'flags') return upper.includes('FLAGS');
  if (mail.unread === 'date') return upper.includes('INTERNALDATE');
  if (mail.unread === 'all') return upper.startsWith('UID FETCH') || CONTENT.test(upper);
  return mail.unread === 'content' && CONTENT.test(upper);
}

function inSet(set: string, uid: number, highest: number): boolean {
  return set.split(',').some((part) => {
    const [from = '', to = from] = part.split(':');
    const bounds = [from, to].map((bound) => (bound === '*' ? highest : Number(bound)));
    return uid >= Math.min(...bounds) && uid <= Math.max(...bounds);
  });
}

/**
 * A server whose replies for some messages can't be parsed, or that lists a message it no longer holds. A fetch
 * that leaves out a message the server can't read ends in OK when it sent other messages, and in NO, with the
 * refusal's response code, when it sent none. With `always`, it ends in NO either way. With `downAfter`, the
 * server can read that many messages, and none from then on.
 */
async function startServer(mailbox: Mail[], refusal: { code?: string; always?: boolean; downAfter?: number } = {}) {
  let readable = refusal.downAfter ?? Infinity;
  const sockets = new Set<Socket>();
  const commands: string[] = [];
  const held = () => mailbox.filter((mail) => mail.broken !== 'expunged');
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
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
        const command = words.join(' ');
        const upper = command.toUpperCase();
        commands.push(command);
        const messages = held();
        const highest = Math.max(0, ...messages.map((mail) => mail.uid));
        if (upper.startsWith('LIST')) {
          socket.write(`* LIST (\\HasNoChildren) "/" INBOX\r\n${tag} OK done\r\n`);
        } else if (upper.startsWith('SELECT')) {
          socket.write(
            `* ${messages.length} EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT ${highest + 1}] ok\r\n${tag} OK [READ-WRITE] done\r\n`,
          );
        } else if (upper.startsWith('UID SEARCH')) {
          const text = /TEXT "?([^" ]+)"?/i.exec(command)?.[1]?.toLowerCase();
          const ids = upper.includes('HEADER') ? (command.match(/<[^>]+>/g) ?? []) : undefined;
          const set = /UID ([\d:,*]+)/i.exec(command.slice('UID SEARCH'.length))?.[1];
          const matches = mailbox.filter(
            (mail) =>
              (!upper.includes('FLAGGED') || mail.flags.includes('\\Flagged')) &&
              (!text || `${mail.subject} ${mail.from.name} ${mail.body}`.toLowerCase().includes(text)) &&
              (!ids ||
                ids.includes(mail.messageId) ||
                (mail.inReplyTo !== undefined && ids.includes(mail.inReplyTo))) &&
              (!set || inSet(set, mail.uid, highest)),
          );
          socket.write(`* SEARCH ${matches.map((mail) => mail.uid).join(' ')}\r\n${tag} OK done\r\n`);
        } else if (upper.startsWith('UID FETCH') || upper.startsWith('FETCH')) {
          const byUid = upper.startsWith('UID');
          const set = command.split(' ')[byUid ? 2 : 1]!;
          let sent = 0;
          let left = 0;
          messages.forEach((mail, index) => {
            if (!inSet(set, byUid ? mail.uid : index + 1, byUid ? highest : messages.length)) return;
            const content = CONTENT.test(upper);
            if (unread(mail, command) || (content && readable <= 0)) {
              const part = mail.partial && command.match(mail.partial)?.join(' ');
              if (part) socket.write(fetchRow(mail, index + 1, part));
              left += 1;
              return;
            }
            if (content) readable -= 1;
            socket.write(fetchRow(mail, index + 1, command));
            sent += 1;
          });
          socket.write(
            left && (!sent || refusal.always)
              ? `${tag} NO ${refusal.code ? `[${refusal.code}] ` : ''}Some messages could not be fetched\r\n`
              : `${tag} OK done\r\n`,
          );
        } else if (upper.startsWith('UID STORE')) {
          const [, , set = '', action = '', ...flags] = command.split(' ');
          messages.forEach((mail, index) => {
            if (!inSet(set, mail.uid, highest)) return;
            for (const flag of flags.join(' ').replace(/[()]/g, '').split(' ')) {
              if (action.startsWith('+') && !mail.flags.includes(flag)) mail.flags.push(flag);
              if (action.startsWith('-')) mail.flags = mail.flags.filter((value) => value !== flag);
            }
            socket.write(`* ${index + 1} FETCH (UID ${mail.uid} FLAGS (${mail.flags.join(' ')}))\r\n`);
          });
          socket.write(`${tag} OK done\r\n`);
        } else {
          socket.write(`${tag} OK done\r\n`);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing synthetic IMAP port');
  const store = new MemoryStore();
  const provider = new ImapProvider({
    accountId: 'a1',
    email: 'demo@example.test',
    credentials: {
      imap: { host: '127.0.0.1', port: address.port, security: 'starttls', user: 'demo', password: 'synthetic' },
      smtp: { host: '127.0.0.1', port: 1, security: 'starttls', user: 'demo', password: 'synthetic' },
      saveSent: true,
    },
    store,
    imapFactory: (options) => new ImapFlow({ ...options, doSTARTTLS: false, disableAutoIdle: true, logger: false }),
  });
  return {
    provider,
    store,
    commands,
    async close() {
      await provider.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function mail(uid: number, overrides: Partial<Mail> = {}): Mail {
  return {
    uid,
    from: { name: 'Ada Example', mailbox: 'ada', host: 'example.test' },
    subject: `Message ${uid}`,
    messageId: `<message-${uid}@example.test>`,
    date: `Wed, ${String(uid).padStart(2, '0')} Sep 2026 09:51:00 -0400`,
    internalDate: `${String(uid).padStart(2, '0')}-Sep-2026 13:51:02 +0000`,
    flags: ['\\Seen'],
    body: `Body of message ${uid}\r\n`,
    ...overrides,
  };
}

/** A message like the one iCloud sends a malformed ENVELOPE for. */
const booking = (overrides: Partial<Mail> = {}) =>
  mail(2, {
    from: { name: 'Max', mailbox: 'max', host: 'chambres.example.test' },
    subject: 'Max from Les Chambres rouges',
    messageId: '<"booking 42"@chambres.example.test>',
    date: 'Wed, 14 Oct 2026 09:51:00 -0400',
    internalDate: '14-Oct-2026 13:51:02 +0000',
    flags: ['\\Seen', '\\Flagged'],
    body: 'Maxwell confirmed the room.\r\n',
    broken: 'envelope',
    ...overrides,
  });

describe('IMAP messages whose FETCH reply can not be parsed', () => {
  it('lists a message the server sends a malformed ENVELOPE for', async () => {
    const test = await startServer([mail(1), booking(), mail(3)]);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
      expect(page.items.map((item) => item.subject)).toEqual([
        'Message 3',
        'Max from Les Chambres rouges',
        'Message 1',
      ]);
      expect(page.exhausted).toBe(true);
      expect(page.diagnostics).toBeUndefined();
      const listed = page.items[1]!;
      expect(listed).toMatchObject({
        from: { name: 'Max', email: 'max@chambres.example.test' },
        to: [{ name: 'Demo', email: 'demo@example.test' }],
        date: '2026-10-14T13:51:00.000Z',
        flags: { read: true, starred: true, draft: false },
        attachments: [],
      });
      expect(test.store.rows.get(listed.id)).toMatchObject({ messageId: '<"booking 42"@chambres.example.test>' });
    } finally {
      await test.close();
    }
  });

  it.each([
    { fault: 'one stray quote', envelopeName: 'Max "the Great' },
    { fault: 'a backslash before the closing quote', envelopeName: 'Max\\' },
  ])('lists every message of a batch when an ENVELOPE has $fault', async ({ envelopeName }) => {
    const test = await startServer([mail(1), booking({ broken: undefined, envelopeName }), mail(3)]);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
      expect(page.items.map((item) => item.subject)).toEqual([
        'Message 3',
        'Max from Les Chambres rouges',
        'Message 1',
      ]);
      expect(page.items[1]!.from).toEqual({ name: 'Max', email: 'max@chambres.example.test' });
      expect(page.exhausted).toBe(true);
    } finally {
      await test.close();
    }
  });

  it('lists and reads a message the server sends a malformed FLAGS for', async () => {
    const test = await startServer([mail(1), booking({ broken: 'flags' }), mail(3)]);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
      expect(page.items.map((item) => item.subject)).toEqual([
        'Message 3',
        'Max from Les Chambres rouges',
        'Message 1',
      ]);
      expect(page.exhausted).toBe(true);
      expect(page.diagnostics).toBeUndefined();
      // Its flags can't be read, so it is listed as unread and not starred.
      expect(page.items[1]).toMatchObject({
        from: { name: 'Max', email: 'max@chambres.example.test' },
        date: '2026-10-14T13:51:00.000Z',
        flags: { read: false, starred: false, draft: false },
      });
      const message = await test.provider.getMessage(page.items[1]!.id);
      expect(message.body?.text).toContain('Maxwell confirmed the room.');
      // Its BODYSTRUCTURE is still read, so its preview loads.
      const previews = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10, includeSnippet: true });
      expect(previews.items[1]!.snippet).toBe('Maxwell confirmed the room.');
      expect(previews.diagnostics).toBeUndefined();
    } finally {
      await test.close();
    }
  });

  it('keeps the flags of a message the server sends a malformed INTERNALDATE for', async () => {
    const test = await startServer([mail(1), booking({ broken: 'date' }), mail(3)]);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
      expect(page.items.map((item) => item.subject)).toEqual([
        'Message 3',
        'Max from Les Chambres rouges',
        'Message 1',
      ]);
      expect(page.exhausted).toBe(true);
      expect(page.items[1]).toMatchObject({
        date: '2026-10-14T13:51:00.000Z',
        flags: { read: true, starred: true, draft: false },
      });
      const message = await test.provider.getMessage(page.items[1]!.id);
      expect(message.body?.text).toContain('Maxwell confirmed the room.');
    } finally {
      await test.close();
    }
  });

  it('finds the message by text, by star and by date', async () => {
    const test = await startServer([mail(1), booking(), mail(3)]);
    try {
      for (const query of [
        { folder: 'inbox', text: 'Maxwell' },
        { folder: 'inbox', starred: true },
        { folder: 'inbox', after: '2026-10-01', before: '2026-11-05' },
      ]) {
        const page = await test.provider.listMessages(query, { pageSize: 10 });
        expect(page.items.map((item) => item.subject)).toEqual(['Max from Les Chambres rouges']);
        expect(page.exhausted).toBe(true);
      }
    } finally {
      await test.close();
    }
  });

  it('reads, stars and threads the message once it is listed', async () => {
    const reply = mail(3, {
      subject: 'Re: Max from Les Chambres rouges',
      inReplyTo: '<"booking 42"@chambres.example.test>',
    });
    const test = await startServer([mail(1), booking({ flags: ['\\Seen'] }), reply]);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox', text: 'Maxwell' }, { pageSize: 10 });
      const listed = page.items[0]!;
      const message = await test.provider.getMessage(listed.id, { includeHeaders: true });
      expect(message).toMatchObject({
        id: listed.id,
        subject: 'Max from Les Chambres rouges',
        from: { name: 'Max', email: 'max@chambres.example.test' },
        body: { text: 'Maxwell confirmed the room.' },
      });
      expect(message.headers?.['Message-ID']).toBe('<"booking 42"@chambres.example.test>');
      await test.provider.modify([listed.id], 'star');
      expect((await test.provider.getMessage(listed.id)).flags.starred).toBe(true);
      // The message is still stored after reads that got no reply with an ENVELOPE.
      expect(test.store.rows.has(listed.id)).toBe(true);
    } finally {
      await test.close();
    }
  });

  it('adds a reply with a malformed ENVELOPE to its thread', async () => {
    const reply = booking({ uid: 1, subject: 'Re: Message 3', inReplyTo: '<message-3@example.test>' });
    const test = await startServer([reply, mail(2), mail(3)]);
    try {
      // Only the newest message is listed, so the thread has to find the reply itself.
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 1 });
      expect(page.items.map((item) => item.subject)).toEqual(['Message 3']);
      const thread = await test.provider.getThread(page.items[0]!.threadId);
      expect(thread.messages.map((item) => item.subject)).toEqual(['Message 3', 'Re: Message 3']);
      expect(thread.incomplete).toBeUndefined();
    } finally {
      await test.close();
    }
  });

  it('decodes an encoded subject and sender name read from the headers', async () => {
    const test = await startServer([
      booking({
        from: { name: '=?utf-8?Q?Max_Lef=C3=A8vre?=', mailbox: 'max', host: 'chambres.example.test' },
        subject: 'Réservation confirmée',
        rawSubject: '=?utf-8?B?UsOpc2VydmF0aW9uIGNvbmZpcm3DqWU=?=',
      }),
    ]);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
      expect(page.items[0]).toMatchObject({
        subject: 'Réservation confirmée',
        from: { name: 'Max Lefèvre', email: 'max@chambres.example.test' },
      });
    } finally {
      await test.close();
    }
  });

  it('lists and reads a message the server sends a malformed BODYSTRUCTURE for', async () => {
    const test = await startServer([mail(1), booking({ broken: 'structure' })]);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
      expect(page.items.map((item) => item.subject)).toEqual(['Max from Les Chambres rouges', 'Message 1']);
      expect(page.exhausted).toBe(true);
      const message = await test.provider.getMessage(page.items[0]!.id);
      expect(message.body).toEqual({ text: 'Maxwell confirmed the room.' });
    } finally {
      await test.close();
    }
  });

  it('reads an attachment from the whole message when the BODYSTRUCTURE is malformed', async () => {
    const source = [
      'From: Max <max@chambres.example.test>',
      'Subject: Max from Les Chambres rouges',
      'Message-ID: <booking-42@chambres.example.test>',
      'Content-Type: multipart/mixed; boundary="synthetic"',
      '',
      '--synthetic',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Maxwell confirmed the room.',
      '--synthetic',
      'Content-Type: text/plain; name="the final plan.txt"',
      'Content-Disposition: attachment; filename="the final plan.txt"',
      '',
      'Arrive after 3 p.m.',
      '--synthetic--',
      '',
    ].join('\r\n');
    const test = await startServer([booking({ broken: 'structure', source })]);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
      const message = await test.provider.getMessage(page.items[0]!.id);
      expect(message.attachments).toEqual([expect.objectContaining({ id: 'raw-0', filename: 'the final plan.txt' })]);
      const attachment = await test.provider.getAttachment(message.id, 'raw-0');
      expect(attachment.content.toString()).toBe('Arrive after 3 p.m.');
      expect(test.store.rows.has(message.id)).toBe(true);
    } finally {
      await test.close();
    }
  });

  it('fails a read of a stored message it can no longer read, and keeps the message stored', async () => {
    const mailbox = [mail(1), booking({ broken: undefined })];
    const test = await startServer(mailbox);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
      const listed = page.items[0]!;
      mailbox[1]!.broken = 'row';
      await expect(test.provider.getMessage(listed.id)).rejects.toMatchObject({
        code: 'provider_unavailable',
        failure: { provider: 'imap', phase: 'fetch', reason: 'message_unreadable' },
      });
      expect(test.store.rows.has(listed.id)).toBe(true);
    } finally {
      await test.close();
    }
  });

  it('reports a message it can not read instead of calling the folder fully listed', async () => {
    const test = await startServer([mail(1), booking({ broken: 'row' }), mail(3)]);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
      expect(page.items.map((item) => item.subject)).toEqual(['Message 3', 'Message 1']);
      expect(page.exhausted).toBe(false);
      expect(page.nextPageToken).toBeUndefined();
      expect(page.diagnostics).toEqual([expect.objectContaining({ code: 'message_unavailable', severity: 'warning' })]);
    } finally {
      await test.close();
    }
  });

  it('marks a thread incomplete when a reply in it can not be read', async () => {
    const reply = booking({ uid: 1, subject: 'Re: Message 3', inReplyTo: '<message-3@example.test>', broken: 'row' });
    const test = await startServer([reply, mail(2), mail(3)]);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 1 });
      const thread = await test.provider.getThread(page.items[0]!.threadId);
      expect(thread.messages.map((item) => item.subject)).toEqual(['Message 3']);
      expect(thread.incomplete).toBe(true);
    } finally {
      await test.close();
    }
  });

  it('leaves a stored message it can no longer read out of its thread, which is then incomplete', async () => {
    const reply = booking({ broken: undefined, subject: 'Re: Message 1', inReplyTo: '<message-1@example.test>' });
    const mailbox = [mail(1), reply];
    const test = await startServer(mailbox);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
      const threadId = page.items[0]!.threadId;
      expect((await test.provider.getThread(threadId)).messages).toHaveLength(2);
      reply.broken = 'row';
      const thread = await test.provider.getThread(threadId);
      expect(thread.messages.map((item) => item.subject)).toEqual(['Message 1']);
      expect(thread.incomplete).toBe(true);
      expect(test.store.rows.has(page.items[0]!.id)).toBe(true);
      mailbox[0]!.broken = 'row';
      await expect(test.provider.getThread(threadId)).rejects.toMatchObject({
        code: 'provider_unavailable',
        failure: { reason: 'message_unreadable' },
      });
    } finally {
      await test.close();
    }
  });

  it.each([true, false])(
    'does not guess whether a message without a readable BODYSTRUCTURE has an attachment: %s',
    async (hasAttachment) => {
      const test = await startServer([mail(1), booking({ broken: 'structure' })]);
      try {
        const page = await test.provider.listMessages({ folder: 'inbox', hasAttachment }, { pageSize: 10 });
        expect(page.items.map((item) => item.subject)).toEqual(hasAttachment ? [] : ['Message 1']);
        expect(page.exhausted).toBe(false);
        expect(page.diagnostics).toEqual([expect.objectContaining({ code: 'message_unavailable' })]);
      } finally {
        await test.close();
      }
    },
  );

  it('says a preview is missing for a message without a readable BODYSTRUCTURE', async () => {
    const test = await startServer([mail(1), booking({ broken: 'structure' })]);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10, includeSnippet: true });
      expect(page.items.map((item) => [item.subject, item.snippet])).toEqual([
        ['Max from Les Chambres rouges', undefined],
        ['Message 1', 'Body of message 1'],
      ]);
      expect(page.exhausted).toBe(true);
      expect(page.diagnostics).toEqual([expect.objectContaining({ code: 'snippet_unavailable' })]);
    } finally {
      await test.close();
    }
  });

  it('warns about an unreadable message on the page that reaches it, and only there', async () => {
    const test = await startServer([booking({ uid: 1, broken: 'row' }), mail(2), mail(3), mail(4)]);
    try {
      // A date filter fetches the folder's candidates in one batch, well past the first page.
      const query = { folder: 'inbox', after: '2026-08-01' };
      const pages = [await test.provider.listMessages(query, { pageSize: 1 })];
      while (pages.at(-1)!.nextPageToken) {
        pages.push(await test.provider.listMessages(query, { pageSize: 1, pageToken: pages.at(-1)!.nextPageToken }));
      }
      expect(pages.map((page) => page.items.map((item) => item.subject))).toEqual([
        ['Message 4'],
        ['Message 3'],
        ['Message 2'],
      ]);
      expect(pages.map((page) => page.diagnostics?.map((item) => item.code))).toEqual([
        undefined,
        undefined,
        ['message_unavailable'],
      ]);
      expect(pages.map((page) => page.exhausted)).toEqual([false, false, false]);
    } finally {
      await test.close();
    }
  });

  it('keeps the warning on the pages after the one with the unreadable message', async () => {
    const test = await startServer([mail(1), mail(2), booking({ uid: 3, broken: 'row' }), mail(4)]);
    try {
      const first = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 2 });
      expect(first.items.map((item) => item.subject)).toEqual(['Message 4', 'Message 2']);
      expect(first.exhausted).toBe(false);
      const second = await test.provider.listMessages(
        { folder: 'inbox' },
        { pageSize: 2, pageToken: first.nextPageToken },
      );
      expect(second.items.map((item) => item.subject)).toEqual(['Message 1']);
      expect(second.exhausted).toBe(false);
      expect(second.nextPageToken).toBeUndefined();
    } finally {
      await test.close();
    }
  });

  it('leaves out a message that was deleted after the search matched it', async () => {
    const test = await startServer([
      mail(1),
      mail(2, { flags: ['\\Flagged'], broken: 'expunged' }),
      mail(3, { flags: ['\\Flagged'] }),
    ]);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox', starred: true }, { pageSize: 10 });
      expect(page.items.map((item) => item.subject)).toEqual(['Message 3']);
      expect(page.exhausted).toBe(true);
      expect(page.diagnostics).toBeUndefined();
    } finally {
      await test.close();
    }
  });

  it('asks again only for the messages a fetch left out', async () => {
    const test = await startServer([mail(1), mail(2), mail(3)]);
    try {
      await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
      expect(test.commands.filter((command) => /^UID FETCH/i.test(command))).toHaveLength(1);
    } finally {
      await test.close();
    }
  });

  it.each([
    { reply: 'NO', refusal: {} },
    { reply: 'NO [UNAVAILABLE]', refusal: { code: 'UNAVAILABLE' } },
    { reply: 'NO after the messages it can read', refusal: { always: true } },
  ])('leaves out a message the server refuses to fetch with $reply', async ({ refusal }) => {
    const test = await startServer([mail(1), mail(2, { unread: 'content' }), mail(3)], refusal);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
      expect(page.items.map((item) => item.subject)).toEqual(['Message 3', 'Message 1']);
      expect(page.exhausted).toBe(false);
      expect(page.nextPageToken).toBeUndefined();
      expect(page.diagnostics).toEqual([expect.objectContaining({ code: 'message_unavailable', severity: 'warning' })]);
    } finally {
      await test.close();
    }
  });

  it.each(['content', 'all'] as const)(
    'leaves out a refused message when the page asks for it alone: %s',
    async (unread) => {
      const test = await startServer([mail(1), mail(2, { unread, flags: ['\\Flagged'] }), mail(3)]);
      try {
        const page = await test.provider.listMessages({ folder: 'inbox', starred: true }, { pageSize: 10 });
        expect(page.items).toEqual([]);
        expect(page.exhausted).toBe(false);
        expect(page.diagnostics).toContainEqual(expect.objectContaining({ code: 'message_unavailable' }));
      } finally {
        await test.close();
      }
    },
  );

  // Nothing tells one refused message from a server that can't read any.
  it.each([1, 5])('fails the page when the server refuses all %i messages of the folder', async (count) => {
    const test = await startServer(
      Array.from({ length: count }, (_, index) => mail(index + 1, { unread: 'content' })),
      { code: 'UNAVAILABLE' },
    );
    try {
      await expect(test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 })).rejects.toMatchObject({
        code: 'provider_unavailable',
        failure: { provider: 'imap', phase: 'fetch', reason: 'server_no', responseCode: 'UNAVAILABLE' },
      });
    } finally {
      await test.close();
    }
  });

  it.each([{ always: true }, { always: false }])(
    'fails the page when the server stops reading mail partway through it: %o',
    async ({ always }) => {
      const test = await startServer([mail(1), mail(2), mail(3)], { always, downAfter: 1 });
      try {
        await expect(test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 })).rejects.toMatchObject({
          code: 'provider_unavailable',
          failure: { provider: 'imap', phase: 'fetch', reason: 'server_no' },
        });
      } finally {
        await test.close();
      }
    },
  );

  it.each([
    { sent: 'only its flags', unread: 'content', partial: /FLAGS/g },
    { sent: 'everything but its flags', unread: 'flags', partial: undefined },
    { sent: 'its headers without its flags', unread: 'flags', partial: /INTERNALDATE|BODY\S*\[.*\]/g },
  ] as const)('leaves out a message when the server sends $sent and refuses the rest', async ({ unread, partial }) => {
    const refused = mail(2, { unread, flags: ['\\Seen', '\\Flagged'], ...(partial ? { partial } : {}) });
    const test = await startServer([mail(1), refused, mail(3)], { always: true });
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
      expect(page.items.map((item) => item.subject)).toEqual(['Message 3', 'Message 1']);
      expect(page.exhausted).toBe(false);
      expect(page.diagnostics).toEqual([expect.objectContaining({ code: 'message_unavailable' })]);
    } finally {
      await test.close();
    }
  });

  // The server ends a fetch in OK when it sent another message, so nothing says it left one out.
  it.each([
    { first: 'all', second: 'structure', listed: ['Message 5', 'Message 4', 'Message 3', 'Message 1'] },
    { first: 'flags', second: 'date', listed: ['Message 5', 'Message 3', 'Message 1'] },
  ] as const)(
    'warns about a message left out next to another it can not fully read: $first, $second',
    async ({ first, second, listed }) => {
      const flags = ['\\Seen', '\\Flagged'];
      const test = await startServer([
        mail(1),
        mail(2, { unread: first, flags }),
        mail(3),
        mail(4, { unread: second }),
        mail(5),
      ]);
      try {
        const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
        expect(page.items.map((item) => item.subject)).toEqual(listed);
        expect(page.exhausted).toBe(false);
        expect(page.diagnostics).toEqual([expect.objectContaining({ code: 'message_unavailable' })]);
      } finally {
        await test.close();
      }
    },
  );

  it('leaves out a message the server refuses the INTERNALDATE of', async () => {
    const test = await startServer([mail(1), mail(2, { unread: 'date' }), mail(3)]);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
      expect(page.items.map((item) => item.subject)).toEqual(['Message 3', 'Message 1']);
      expect(page.exhausted).toBe(false);
      expect(page.diagnostics).toEqual([expect.objectContaining({ code: 'message_unavailable' })]);
    } finally {
      await test.close();
    }
  });

  it('does not guess about attachments when the server sends headers and refuses the BODYSTRUCTURE', async () => {
    const refused = mail(2, { unread: 'structure', partial: /FLAGS|INTERNALDATE|BODY\S*\[.*\]/g });
    const test = await startServer([mail(1), refused, mail(3)], { always: true });
    try {
      const page = await test.provider.listMessages({ folder: 'inbox', hasAttachment: true }, { pageSize: 10 });
      expect(page.items).toEqual([]);
      expect(page.exhausted).toBe(false);
      expect(page.diagnostics).toEqual([expect.objectContaining({ code: 'message_unavailable' })]);
    } finally {
      await test.close();
    }
  });

  it.each(['content', 'flags', 'all'] as const)(
    'fails a page soon when the server refuses that of every message: %s',
    async (unread) => {
      const test = await startServer(Array.from({ length: 30 }, (_, index) => mail(index + 1, { unread })));
      try {
        await expect(test.provider.listMessages({ folder: 'inbox' }, { pageSize: 9 })).rejects.toMatchObject({
          code: 'provider_unavailable',
          failure: { provider: 'imap', phase: 'fetch', reason: 'server_no' },
        });
        expect(test.commands.filter((command) => /^(UID )?FETCH/i.test(command)).length).toBeLessThan(20);
      } finally {
        await test.close();
      }
    },
  );

  it('leaves out a message the server refuses even the UID of', async () => {
    const test = await startServer([mail(1), mail(2, { unread: 'all' }), mail(3)]);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
      expect(page.items.map((item) => item.subject)).toEqual(['Message 3', 'Message 1']);
      expect(page.exhausted).toBe(false);
      expect(page.diagnostics).toEqual([expect.objectContaining({ code: 'message_unavailable' })]);
    } finally {
      await test.close();
    }
  });

  it('lists a message the server refuses only the BODYSTRUCTURE of, next to one it refuses to fetch', async () => {
    const test = await startServer(
      [mail(1), mail(2, { unread: 'structure', flags: ['\\Seen', '\\Flagged'] }), mail(3, { unread: 'content' })],
      { always: true },
    );
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
      expect(page.items.map((item) => item.subject)).toEqual(['Message 2', 'Message 1']);
      expect(page.items[0]!.flags).toMatchObject({ read: true, starred: true });
      expect(page.diagnostics).toEqual([expect.objectContaining({ code: 'message_unavailable' })]);
    } finally {
      await test.close();
    }
  });

  it('fails the page when the server refuses every message on it', async () => {
    const test = await startServer(Array.from({ length: 20 }, (_, index) => mail(index + 1, { unread: 'content' })));
    try {
      await expect(test.provider.listMessages({ folder: 'inbox' }, { pageSize: 20 })).rejects.toMatchObject({
        code: 'provider_unavailable',
        failure: { provider: 'imap', phase: 'fetch', reason: 'server_no' },
      });
      expect(test.commands.filter((command) => /^UID FETCH/i.test(command))).toHaveLength(1);
    } finally {
      await test.close();
    }
  });

  it('fails the page when the server asks for fewer commands', async () => {
    const test = await startServer([mail(1), mail(2, { unread: 'content' }), mail(3)], { code: 'LIMIT' });
    try {
      await expect(test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 })).rejects.toMatchObject({
        failure: { phase: 'fetch', reason: 'server_no', responseCode: 'LIMIT' },
      });
    } finally {
      await test.close();
    }
  });

  it('reports a refused read of one message as a refusal, so the caller can try again', async () => {
    const mailbox = [mail(1), mail(2)];
    const test = await startServer(mailbox);
    try {
      const page = await test.provider.listMessages({ folder: 'inbox' }, { pageSize: 10 });
      mailbox[1]!.unread = 'content';
      await expect(test.provider.getMessage(page.items[0]!.id)).rejects.toMatchObject({
        code: 'provider_unavailable',
        failure: { provider: 'imap', reason: 'server_no' },
      });
      expect(test.store.rows.has(page.items[0]!.id)).toBe(true);
    } finally {
      await test.close();
    }
  });
});
