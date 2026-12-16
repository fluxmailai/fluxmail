import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createContext } from '../src/context.js';
import { setupInitialAdmin } from '../src/auth.js';
import { saveLocalInstance, saveSessionToken } from '../src/cliInstances.js';
import { cliMailFixture, runCli } from './cliMailFixtures.js';

describe('CLI mail process integration', { timeout: 15_000 }, () => {
  const { dataDir, account, listen, close } = cliMailFixture();

  beforeAll(listen);

  afterAll(close);

  it('uses an explicit account ID with an API key that cannot read mail', async () => {
    const selection = { instance: 'e2e-compose', account: account.id };
    const listed = await runCli(dataDir, ['emails', 'list'], undefined, selection);
    expect(listed.status).toBe(4);
    expect(listed.stderr).toContain('"code":"permission_denied"');

    const drafted = await runCli(
      dataDir,
      ['drafts', 'create', '--to', 'recipient@example.com', '--body', 'restricted draft'],
      undefined,
      selection,
    );
    expect(drafted.status, drafted.stderr).toBe(0);

    const sent = await runCli(
      dataDir,
      [
        'emails',
        'send',
        '--to',
        'recipient@example.com',
        '--body',
        'restricted send',
        '--idempotency-key',
        'restricted-send',
      ],
      undefined,
      selection,
    );
    expect(sent.status, sent.stderr).toBe(0);
  });

  it('runs the local instance path through the real app and IMAP provider without connecting', async () => {
    const localDataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-cli-mail-local-'));
    vi.stubEnv('FLUXMAIL_DATA_DIR', localDataDir);
    vi.stubEnv('FLUXMAIL_ENCRYPTION_KEY', '55'.repeat(32));
    vi.stubEnv('FLUXMAIL_TELEMETRY', '0');
    const context = createContext();
    const setup = await setupInitialAdmin(context.db, {
      name: 'Local E2E Owner',
      email: 'local@example.com',
      password: 'River42!',
    });
    const localAccount = context.registry.addImapAccount(
      'local@example.com',
      {
        imap: { host: '127.0.0.1', port: 1, security: 'tls', user: 'local', password: 'private' },
        smtp: { host: '127.0.0.1', port: 1, security: 'tls', user: 'local', password: 'private' },
        saveSent: false,
      },
      undefined,
      setup.member.id,
    );
    saveLocalInstance('local');
    saveSessionToken('local', setup.session.token);
    vi.unstubAllEnvs();

    const labels = await runCli(localDataDir, ['labels', 'list'], undefined, {
      instance: 'local',
      account: localAccount.id,
      encryptionKey: '55'.repeat(32),
    });

    expect(labels.status).toBe(2);
    expect(labels.stderr).toContain('"code":"unsupported_capability"');
  });
});
