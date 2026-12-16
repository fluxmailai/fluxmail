// Shared setup for the tests that run against GreenMail. Each test file signs in as its own
// GreenMail user, so files that run at the same time never see each other's mail or folders.
import { ImapFlow } from 'imapflow';
import { ImapProvider } from '../src/imapProvider.js';
import type { ImapCredentials, ImapMessageLocation, ImapStateStore } from '../src/types.js';

export class MemoryStore implements ImapStateStore {
  rows = new Map<string, ImapMessageLocation>();

  async findById(id: string) {
    return this.rows.get(id);
  }

  async findByLocation(path: string, uidValidity: string, uid: number) {
    return [...this.rows.values()].find(
      (row) => row.mailboxPath === path && row.uidValidity === uidValidity && row.uid === uid,
    );
  }

  async findByDraftId(draftId: string) {
    return [...this.rows.values()].find((row) => row.draftId === draftId);
  }

  async listByThreadId(threadId: string) {
    return [...this.rows.values()].filter((row) => row.threadId === threadId);
  }

  async save(row: ImapMessageLocation) {
    this.rows.set(row.id, row);
  }

  async remove(id: string) {
    this.rows.delete(id);
  }

  async invalidateMailbox(path: string, uidValidity: string) {
    for (const [id, row] of this.rows) {
      if (row.mailboxPath === path && row.uidValidity !== uidValidity) this.rows.delete(id);
    }
  }
}

export const host = process.env.GREENMAIL_HOST;

// Without GreenMail these tests skip, which is fine on a laptop. CI sets GREENMAIL_HOST only where it
// starts GreenMail, so a skip there means the setup broke and the tests never ran.
if (process.env.GITHUB_ACTIONS === 'true' && !host)
  throw new Error('GREENMAIL_HOST is not set, so CI would skip the GreenMail integration tests.');
const imapPort = Number(process.env.GREENMAIL_IMAPS_PORT ?? 3993);
const smtpsPort = Number(process.env.GREENMAIL_SMTPS_PORT ?? 3465);
const smtpPort = Number(process.env.GREENMAIL_SMTP_PORT ?? 3025);
// Apple Mail stores an accented name with combining accents, which most clients don't send.
export const composedFolder = 'Réunions';
export const decomposedFolder = 'Comptabilité'.normalize('NFD');
const folders = ['Sent', 'Drafts', 'Trash', 'Archive', 'Spam', 'Vanishing', composedFolder, decomposedFolder];
export const overrides = { sent: 'Sent', drafts: 'Drafts', trash: 'Trash', archive: 'Archive', spam: 'Spam' } as const;

/**
 * Helpers for one GreenMail user. The users are created when GreenMail starts: see
 * .github/actions/greenmail/action.yml.
 */
export function greenMailAccount(user: string, password: string) {
  const address = `${user}@localhost`;

  function credentials(options: { saveSent?: boolean; smtpSecurity?: 'tls' | 'starttls' } = {}): ImapCredentials {
    const smtpSecurity = options.smtpSecurity ?? 'tls';
    return {
      imap: { host: host!, port: imapPort, security: 'tls', user, password },
      smtp: {
        host: host!,
        port: smtpSecurity === 'tls' ? smtpsPort : smtpPort,
        security: smtpSecurity,
        user,
        password,
      },
      saveSent: options.saveSent ?? true,
      folderOverrides: overrides,
    };
  }

  function makeProvider(store = new MemoryStore(), custom = credentials()): ImapProvider {
    return new ImapProvider({
      accountId: `acct_greenmail_${user}`,
      email: address,
      displayName: 'Green Mail',
      credentials: custom,
      store,
    });
  }

  async function adminClient(): Promise<ImapFlow> {
    const client = new ImapFlow({
      host: host!,
      port: imapPort,
      secure: true,
      auth: { user, pass: password },
      logger: false,
    });
    await client.connect();
    return client;
  }

  /** Waits until GreenMail accepts the user's login, then creates the folders the tests use. */
  async function prepare(provider: ImapProvider) {
    let connected = false;
    for (let attempt = 0; attempt < 20 && !connected; attempt++) {
      try {
        await provider.testConnection();
        connected = true;
      } catch (error) {
        if (attempt === 19) throw error;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    const client = await adminClient();
    try {
      const existing = new Set((await client.list()).map((folder) => folder.path));
      for (const folder of folders) {
        if (!existing.has(folder)) await client.mailboxCreate(folder);
      }
    } finally {
      await client.logout();
    }
  }

  return { address, credentials, makeProvider, adminClient, prepare };
}

export async function waitForMessage(provider: ImapProvider, folder: string, subject: string) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const message = (await provider.listMessages({ folder, subject })).items[0];
    if (message) return message;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${subject} in ${folder}`);
}
