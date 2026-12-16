import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { ImapFlow } from 'imapflow';
import { ImapProvider } from '../src/imapProvider.js';
import type { ImapMessageLocation, ImapStateStore } from '../src/types.js';

class MemoryStore implements ImapStateStore {
  rows = new Map<string, ImapMessageLocation>([
    ['m1', { id: 'm1', accountId: 'a1', mailboxPath: 'INBOX', uidValidity: '1', uid: 1, threadId: 't1' }],
  ]);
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

/**
 * How the server answers a partial fetch of the PDF part.
 * - `octets`: as IMAP specifies, a window of the encoded part.
 * - `decoded`: a window of the decoded file, encoded again, so a window comes back longer than asked for. Its
 *   BODYSTRUCTURE gives the decoded size, as Yahoo's does.
 * - `empty`: the first window as specified, then an empty literal for every later one.
 * - `missing`: the first window as specified, then a reply with no body section for every later one.
 */
type Windows = 'octets' | 'decoded' | 'empty' | 'missing';

const wrapBase64 = (bytes: Buffer) => bytes.toString('base64').replace(/.{76}/g, '$&\r\n');

/** Quoted-printable with soft line breaks, as a mail app writes it. */
function quotedPrintable(bytes: Buffer): string {
  let out = '';
  let line = '';
  for (const byte of bytes) {
    const char =
      byte > 126 || byte === 61 || byte < 32
        ? `=${byte.toString(16).toUpperCase().padStart(2, '0')}`
        : String.fromCharCode(byte);
    if (line.length + char.length > 75) {
      out += `${line}=\r\n`;
      line = '';
    }
    line += char;
  }
  return out + line;
}

/** A server holding one message with a quoted-printable text part and a base64 PDF attachment. */
async function windowServer(pdf: Buffer, windows: Windows, options: { readAgain?: Buffer; text?: Buffer } = {}) {
  const sockets = new Set<Socket>();
  const fetches: string[] = [];
  const latin1 = options.text ?? Buffer.from('See the attached file.\r\n');
  const text = Buffer.from(quotedPrintable(latin1), 'latin1');
  const encoded = Buffer.from(wrapBase64(pdf));
  const pdfSize = windows === 'decoded' ? pdf.length + 2 : encoded.length;
  const structure =
    `(("TEXT" "PLAIN" ("CHARSET" "windows-1252") NIL NIL "QUOTED-PRINTABLE" ${windows === 'decoded' ? latin1.length + 2 : text.length} 1 NIL NIL NIL NIL)` +
    `("APPLICATION" "PDF" ("NAME" "plan.pdf") NIL NIL "BASE64" ${pdfSize} NIL ("ATTACHMENT" ("FILENAME" "plan.pdf")) NIL NIL)` +
    ` "MIXED" ("BOUNDARY" "synthetic") NIL NIL NIL)`;
  const mime: Record<string, string> = {
    '1': 'Content-Type: text/plain; charset=windows-1252\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n',
    '2': 'Content-Type: application/pdf; name="plan.pdf"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="plan.pdf"\r\n\r\n',
  };
  const literal = (value: Buffer) => Buffer.concat([Buffer.from(`{${value.length}}\r\n`), value]);
  const section = (part: string, start: number | undefined, length: number | undefined): Buffer => {
    if (part === '1') {
      if (start === undefined) return text;
      if (windows === 'decoded') return Buffer.from(quotedPrintable(latin1.subarray(start, start + length!)), 'latin1');
      return text.subarray(start, start + length!);
    }
    if (start === undefined) return encoded;
    // A window that holds the whole part, as Fluxmail asks for when it reads a part again.
    if (options.readAgain && start === 0 && length! >= 32 * 1024 * 1024)
      return Buffer.from(wrapBase64(options.readAgain));
    if (windows === 'decoded') {
      const slice = pdf.subarray(start, start + length!);
      return slice.length ? Buffer.from(wrapBase64(slice)) : Buffer.alloc(0);
    }
    return encoded.subarray(start, start + length!);
  };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setEncoding('latin1');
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
        if (command.startsWith('LIST')) {
          socket.write(`* LIST (\\HasNoChildren) "/" INBOX\r\n${tag} OK done\r\n`);
        } else if (command.startsWith('SELECT')) {
          socket.write(
            `* 1 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT 2] ok\r\n${tag} OK [READ-WRITE] done\r\n`,
          );
        } else if (command.includes('FETCH')) {
          fetches.push(command);
          const items: Buffer[] = [Buffer.from('UID 1')];
          if (command.includes('ENVELOPE')) {
            items.push(
              Buffer.from(
                ` FLAGS () ENVELOPE (NIL "Plan" NIL NIL NIL NIL NIL NIL NIL "<plan@example.test>") BODYSTRUCTURE ${structure}`,
              ),
            );
          } else if (command.includes('BODYSTRUCTURE')) {
            items.push(Buffer.from(` BODYSTRUCTURE ${structure}`));
          }
          if (command.includes('RFC822.SIZE')) items.push(Buffer.from(` RFC822.SIZE ${encoded.length + 1000}`));
          for (const match of command.matchAll(/BODY\.PEEK\[([^\]]*)\](?:<(\d+)\.(\d+)>)?/g)) {
            const name = match[1]!;
            const start = match[2] === undefined ? undefined : Number(match[2]);
            const length = match[3] === undefined ? undefined : Number(match[3]);
            if (name.endsWith('.MIME')) {
              items.push(Buffer.from(` BODY[${name}] `), literal(Buffer.from(mime[name.slice(0, -5)] ?? '')));
              continue;
            }
            if (name.startsWith('HEADER')) {
              items.push(
                Buffer.from(` BODY[${name}] `),
                literal(Buffer.from('Message-ID: <plan@example.test>\r\n\r\n')),
              );
              continue;
            }
            const later = start !== undefined && start > 0;
            if (later && windows === 'missing') continue;
            const content = later && windows === 'empty' ? Buffer.alloc(0) : section(name, start, length);
            items.push(Buffer.from(` BODY[${name}]${start === undefined ? '' : `<${start}>`} `), literal(content));
          }
          socket.write(Buffer.concat([Buffer.from('* 1 FETCH ('), ...items, Buffer.from(`)\r\n${tag} OK done\r\n`)]));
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
    store: new MemoryStore(),
    imapFactory: (options) => new ImapFlow({ ...options, doSTARTTLS: false, disableAutoIdle: true, logger: false }),
  });
  return {
    provider,
    fetches,
    async close() {
      await provider.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function readStream(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

describe('IMAP attachments read in partial fetch windows', () => {
  const sizes = [327_144, 70_000, 65_536];
  for (const windows of ['octets', 'decoded', 'empty', 'missing'] as const) {
    for (const size of sizes) {
      it(`reads a ${size}-byte attachment whole when the server answers windows as ${windows}`, async () => {
        const pdf = randomBytes(size);
        const test = await windowServer(pdf, windows);
        try {
          const read = await test.provider.getAttachment('m1', 'part:2');
          expect(read.content.length).toBe(size);
          expect(digest(read.content)).toBe(digest(pdf));
          const streamed = await test.provider.getAttachmentStream('m1', 'part:2');
          const content = await readStream(streamed.content);
          expect(content.length).toBe(size);
          expect(digest(content)).toBe(digest(pdf));
        } finally {
          await test.close();
        }
      });
    }
  }

  it('reads a long windows-1252 body whole when the server answers windows over the decoded text', async () => {
    const line = Buffer.from("Caf\xe9 au lait, s'il vous pla\xeet. ", 'latin1');
    const body = Buffer.concat(Array.from({ length: 3000 }, () => line));
    const test = await windowServer(randomBytes(1000), 'decoded', { text: body });
    try {
      const message = await test.provider.getMessage('m1');
      expect(message.body?.text).toBe(body.toString('latin1').trimEnd());
    } finally {
      await test.close();
    }
  });

  it('reads a Yahoo body whole when its first window ends in a space', async () => {
    const body = Buffer.alloc(100_000, 'a');
    body.fill(0xe9, 0, 1000);
    body.fill(' ', 65_530, 65_536);
    const test = await windowServer(randomBytes(1000), 'decoded', { text: body });
    try {
      const message = await test.provider.getMessage('m1');
      expect(message.body?.text).toBe(body.toString('latin1'));
    } finally {
      await test.close();
    }
  });

  it('reads a body whole when its first window cuts a quoted-printable escape', async () => {
    // A 77-byte first line, then 78-byte lines of 25 escapes, so the 64 KiB window ends after the "=E" of one.
    const body = Buffer.alloc(100_000, 0xe9);
    body.write('aa', 'latin1');
    for (const windows of ['empty', 'missing'] as const) {
      const test = await windowServer(randomBytes(1000), windows, { text: body });
      try {
        const message = await test.provider.getMessage('m1');
        expect(message.body?.text).toBe(body.toString('latin1'));
      } finally {
        await test.close();
      }
    }
  });

  it('reads an attachment once when the first download is whole', async () => {
    const pdf = randomBytes(327_144);
    const test = await windowServer(pdf, 'octets');
    try {
      await test.provider.getAttachment('m1', 'part:2');
      expect(test.fetches.filter((command) => /BODY\.PEEK\[2\]<0\./.test(command))).toHaveLength(1);
    } finally {
      await test.close();
    }
  });

  it('fails instead of joining two different reads of a part', async () => {
    const pdf = randomBytes(327_144);
    const test = await windowServer(pdf, 'decoded', { readAgain: randomBytes(327_144) });
    try {
      await expect(test.provider.getAttachment('m1', 'part:2')).rejects.toMatchObject({
        code: 'provider_unavailable',
        message: expect.stringContaining('returned different content for message part 2'),
      });
      const streamed = await test.provider.getAttachmentStream('m1', 'part:2');
      await expect(readStream(streamed.content)).rejects.toMatchObject({
        message: expect.stringContaining('returned different content for message part 2'),
      });
    } finally {
      await test.close();
    }
  });
});
