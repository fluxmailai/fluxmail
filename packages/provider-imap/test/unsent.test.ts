import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { wasUnsent } from '@fluxmail/core';
import { ImapProvider } from '../src/imapProvider.js';
import type { ImapMessageLocation, ImapStateStore } from '../src/types.js';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
});

/** Where the SMTP server closes the connection. */
type ClosesAt = 'connect' | 'sign-in' | 'recipient' | 'mid-message' | 'after-message' | 'never';

/** An SMTP server that closes the connection at one step, and records each message it received in full. */
async function smtpServer(closesAt: ClosesAt): Promise<{ port: number; received: string[] }> {
  const received: string[] = [];
  const server = createServer((socket: Socket) => {
    socket.on('error', () => undefined);
    if (closesAt === 'connect') return socket.destroy();
    socket.write('220 test ESMTP\r\n');
    let inMessage = false;
    let buffered = '';
    socket.on('data', (chunk) => {
      buffered += chunk.toString();
      if (inMessage) {
        if (closesAt === 'mid-message') return socket.destroy();
        if (!buffered.includes('\r\n.\r\n')) return;
        received.push(buffered);
        if (closesAt === 'after-message') return socket.destroy();
        inMessage = false;
        buffered = '';
        return socket.write('250 accepted\r\n');
      }
      while (buffered.includes('\r\n')) {
        const line = buffered.slice(0, buffered.indexOf('\r\n'));
        buffered = buffered.slice(line.length + 2);
        const command = line.split(/[ :]/)[0]!.toUpperCase();
        if (command === 'EHLO') socket.write('250-test\r\n250 AUTH PLAIN\r\n');
        else if (command === 'AUTH' && closesAt === 'sign-in') return socket.destroy();
        else if (command === 'AUTH') socket.write('235 signed in\r\n');
        else if (command === 'RCPT' && closesAt === 'recipient') return socket.destroy();
        else if (command === 'DATA') {
          inMessage = true;
          return socket.write('354 go ahead\r\n');
        } else socket.write('250 ok\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { port: (server.address() as AddressInfo).port, received };
}

const draft: ImapMessageLocation = {
  id: 'im_1',
  accountId: 'a1',
  mailboxPath: 'Drafts',
  uidValidity: '1',
  uid: 1,
  threadId: 't1',
  draftId: 'draft_1',
};

function providerFor(port: number, imapFactory: () => ImapFlow = () => ({}) as ImapFlow) {
  return new ImapProvider({
    accountId: 'a1',
    email: 'me@example.com',
    credentials: {
      imap: { host: '127.0.0.1', port: 1, security: 'tls', user: 'me', password: 'secret' },
      smtp: { host: '127.0.0.1', port, security: 'starttls', user: 'me', password: 'secret' },
      saveSent: false,
    },
    store: { findByDraftId: async () => draft } as unknown as ImapStateStore,
    imapFactory,
    smtpFactory: () =>
      nodemailer.createTransport({
        host: '127.0.0.1',
        port,
        secure: false,
        ignoreTLS: true,
        auth: { user: 'me', pass: 'secret' },
      }),
  });
}

const message = { to: [{ email: 'you@example.com' }], subject: 'Hello', body: { text: 'Body' } };
async function failureOf(sending: Promise<unknown>): Promise<unknown> {
  let sent: unknown;
  try {
    sent = await sending;
  } catch (error) {
    return error;
  }
  throw new Error(`The send should fail, but returned ${JSON.stringify(sent)}.`);
}

describe('ImapProvider sends that fail', () => {
  it.each(['connect', 'sign-in'] as const)('marks a send as unsent when SMTP closes at %s', async (closesAt) => {
    const { port, received } = await smtpServer(closesAt);
    const error = await failureOf(providerFor(port).send(message));
    expect(error).toMatchObject({ code: 'provider_unavailable', failure: { phase: 'smtp' } });
    expect(wasUnsent(error)).toBe(true);
    expect(received).toEqual([]);
  });

  it('marks a send as unsent when nothing listens on the SMTP port', async () => {
    const { port } = await smtpServer('never');
    await new Promise((resolve) => servers.pop()!.close(resolve));
    const error = await failureOf(providerFor(port).send(message));
    expect(error).toMatchObject({ code: 'provider_unavailable', failure: { reason: 'connection_refused' } });
    expect(wasUnsent(error)).toBe(true);
  });

  // Nodemailer has started to read the message at each of these, so what the server has is unknown.
  it.each([
    ['recipient', 0],
    ['mid-message', 0],
    ['after-message', 1],
  ] as const)('leaves the outcome unknown when SMTP closes at %s', async (closesAt, delivered) => {
    const { port, received } = await smtpServer(closesAt);
    const error = await failureOf(providerFor(port).send(message));
    expect(error).toMatchObject({ code: 'provider_unavailable' });
    expect(wasUnsent(error)).toBe(false);
    expect(received).toHaveLength(delivered);
  });

  it('marks a draft that could not be read as unsent, without connecting to SMTP', async () => {
    const { port, received } = await smtpServer('never');
    const imap = {
      connect: vi.fn().mockRejectedValue(Object.assign(new Error('socket closed'), { code: 'ECONNRESET' })),
      close: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
    };
    const error = await failureOf(providerFor(port, () => imap as unknown as ImapFlow).send({ draftId: 'draft_1' }));
    expect(error).toMatchObject({ code: 'provider_unavailable' });
    expect(wasUnsent(error)).toBe(true);
    expect(received).toEqual([]);
  });

  it('delivers when nothing fails', async () => {
    const { port, received } = await smtpServer('never');
    await expect(providerFor(port).send(message)).resolves.toMatchObject({ id: expect.any(String) });
    expect(received).toHaveLength(1);
  });
});
