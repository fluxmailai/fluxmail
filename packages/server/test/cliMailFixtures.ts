// Shared setup for the CLI mail process tests: a provider fake behind the real HTTP app, and a
// runner for the CLI in a child process.
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import type { Account, DraftInput, EmailProvider, Message } from '@fluxmail/core';
import { GMAIL_CAPABILITIES } from '@fluxmail/provider-gmail';
import { vi } from 'vitest';
import type { FluxmailConfig } from '../src/config.js';
import type { AccountRegistry } from '../src/accounts/registry.js';
import { createApp } from '../src/http/app.js';
import { EmailService } from '../src/service/emailService.js';
import { createApiKey } from '../src/storage/apiKeys.js';
import { accounts, openDb } from '../src/storage/db.js';
import { addMember } from '../src/storage/members.js';
import { saveRemoteInstance, saveSessionToken } from '../src/cliInstances.js';
import { FULL_PERMISSION_POLICY, customPermissionPolicy } from '../src/permissions.js';

const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/cli.ts');

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export function runCli(
  dataDir: string,
  args: string[],
  input?: string,
  selection: { instance: string; account: string; encryptionKey?: string } = {
    instance: 'e2e',
    account: 'acct_e2e',
  },
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        cliPath,
        '--no-update-notifier',
        '--instance',
        selection.instance,
        '--mail-account',
        selection.account,
        ...args,
      ],
      {
        cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'),
        env: {
          ...process.env,
          FLUXMAIL_DATA_DIR: dataDir,
          FLUXMAIL_ENCRYPTION_KEY: selection.encryptionKey ?? '44'.repeat(32),
          FLUXMAIL_TELEMETRY: '0',
          NO_UPDATE_NOTIFIER: '1',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.once('error', reject);
    child.once('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

// Builds the fixture when the describe block is collected. Call `listen` in beforeAll and `close` in afterAll.
export function cliMailFixture() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-cli-mail-e2e-'));
  const db = openDb(':memory:');
  const member = addMember(db, {
    id: 'member_e2e',
    name: 'CLI E2E Owner',
    email: 'owner@example.com',
    role: 'admin',
  });
  const account: Account = {
    id: 'acct_e2e',
    provider: 'gmail',
    email: 'owner@example.com',
    status: 'active',
    capabilities: GMAIL_CAPABILITIES,
    ownerMemberId: member.id,
    sharedWithAll: false,
    grantedMemberIds: [],
  };
  db.insert(accounts)
    .values({
      id: account.id,
      provider: account.provider,
      email: account.email,
      status: account.status,
      createdAt: Date.now(),
      ownerMemberId: account.ownerMemberId,
      sharedWithAll: account.sharedWithAll,
    })
    .run();
  const draftMessage = (input: DraftInput): Message => ({
    id: 'msg_draft_e2e',
    threadId: 'thread_e2e',
    accountId: account.id,
    draftId: 'draft_e2e',
    to: input.to ?? [],
    subject: input.subject ?? '',
    date: '2026-07-18T12:00:00.000Z',
    body: input.body,
    attachments: [],
    flags: { read: true, starred: false, draft: true },
  });
  const provider: EmailProvider = {
    capabilities: account.capabilities,
    testConnection: vi.fn(async () => undefined),
    listMessages: vi.fn(async () => ({ items: [] })),
    getMessage: vi.fn(async () => draftMessage({ body: {} })),
    getThread: vi.fn(async () => ({ id: 'thread_e2e', subject: 'E2E', messages: [] })),
    listFolders: vi.fn(async () => [{ id: 'INBOX', name: 'Inbox', role: 'inbox' }] as const),
    listLabels: vi.fn(async () => [{ id: 'Label_e2e', name: 'E2E label' }]),
    createDraft: vi.fn(async (input) => draftMessage(input)),
    getDraft: vi.fn(async () => draftMessage({ body: {} })),
    updateDraft: vi.fn(async (_id, input) => draftMessage(input)),
    deleteDraft: vi.fn(async () => undefined),
    send: vi.fn(async () => ({ id: 'sent_e2e', threadId: 'thread_e2e' })),
    modify: vi.fn(async () => undefined),
    getAttachment: vi.fn(async () => ({
      meta: { id: 'att_e2e', filename: 'e2e.txt', mimeType: 'text/plain', sizeBytes: 3 },
      content: Buffer.from('e2e'),
    })),
  };
  const registry = {
    listAccounts: () => [account],
    getAccount: (accountId: string) => {
      if (accountId !== account.id) throw new Error(`Unexpected account ${accountId}`);
      return account;
    },
    getProvider: (accountId: string) => {
      if (accountId !== account.id) throw new Error(`Unexpected account ${accountId}`);
      return provider;
    },
    resolveAccountId: () => account.id,
    markStatus: vi.fn(),
  } as unknown as AccountRegistry;
  const config: FluxmailConfig = {
    dataDir,
    dbPath: ':memory:',
    encryptionKey: Buffer.alloc(32),
    port: 0,
    publicUrl: 'http://127.0.0.1',
    publicUrlConfigured: false,
    oauthPort: 8976,
    oauthHost: '127.0.0.1',
    maxAttachmentBytes: 1024,
    licenseServerUrl: 'https://license.invalid',
  };
  const service = new EmailService(registry, db);
  const server = serve({ fetch: createApp({ config, db, registry, service }).fetch, hostname: '127.0.0.1', port: 0 });

  async function listen() {
    if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address() as AddressInfo;
    const { key } = createApiKey(db, 'cli-e2e', member.id, FULL_PERMISSION_POLICY);
    const { key: composeKey } = createApiKey(
      db,
      'cli-e2e-compose',
      member.id,
      customPermissionPolicy(['mail.send', 'mail.drafts']),
      [account.id],
    );
    vi.stubEnv('FLUXMAIL_DATA_DIR', dataDir);
    saveRemoteInstance('e2e', `http://127.0.0.1:${address.port}`);
    saveSessionToken('e2e', key);
    saveRemoteInstance('e2e-compose', `http://127.0.0.1:${address.port}`);
    saveSessionToken('e2e-compose', composeKey);
    vi.unstubAllEnvs();
  }

  async function close() {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  }

  return { dataDir, account, provider, listen, close };
}
