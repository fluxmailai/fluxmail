import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EmailError } from '@fluxmail/core';
import { ImapProvider } from '@fluxmail/provider-imap';
import { setupInitialAdmin } from '../src/auth.js';
import { createCliProgram } from '../src/cli.js';
import {
  InstanceClient,
  credentialPath,
  instanceConfigPath,
  instanceResponseError,
  loadInstanceConfig,
  resolveInstance,
  resolveStdioInstance,
  saveLocalInstance,
  saveRemoteInstance,
  saveSessionToken,
  currentRequestDeadlineMs,
  setRequestDeadlineMs,
  useInstance,
  validateRemoteServerUrl,
} from '../src/cliInstances.js';
import { IMAP_CONNECTION_TEST_TIMEOUT_MS } from '../src/accounts/registry.js';
import { cloudFetch } from '../src/cliCloudAuth.js';
import { RestMailBackend } from '../src/cliMailBackend.js';
import { createContext } from '../src/context.js';
import { SEARCH_HARD_DEADLINE_MS } from '../src/service/emailService.js';
import { failureProperties, getTelemetry } from '../src/telemetry.js';

const { appDeps } = vi.hoisted(() => ({ appDeps: [] as Array<{ telemetry?: unknown; logger?: unknown }> }));

vi.mock('../src/http/app.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/http/app.js')>();
  return {
    ...actual,
    createApp: (deps: Parameters<typeof actual.createApp>[0]) => {
      appDeps.push(deps);
      return actual.createApp(deps);
    },
  };
});

function privateMode(filePath: string): number {
  return statSync(filePath).mode & 0o777;
}

describe('CLI instance profiles', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('stores profile metadata separately from owner-readable session credentials', () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-cli-instances-'));
    vi.stubEnv('FLUXMAIL_DATA_DIR', dataDir);
    saveLocalInstance('local');
    saveRemoteInstance('work', 'https://mail.example.com/');
    saveSessionToken('work', 'fms_secret');

    expect(loadInstanceConfig()).toMatchObject({
      active: 'local',
      instances: { local: { kind: 'local' }, work: { kind: 'remote', serverUrl: 'https://mail.example.com' } },
    });
    expect(resolveInstance('work')).toMatchObject({ name: 'work', token: 'fms_secret' });
    expect(instanceConfigPath()).not.toBe(credentialPath());
    expect(privateMode(instanceConfigPath())).toBe(0o600);
    expect(privateMode(credentialPath())).toBe(0o600);
    expect(privateMode(path.dirname(credentialPath()))).toBe(0o700);
  });

  it('requires HTTPS except for loopback servers', () => {
    expect(validateRemoteServerUrl('https://mail.example.com/path/?ignored=yes#hash')).toBe(
      'https://mail.example.com/path',
    );
    expect(validateRemoteServerUrl('http://127.0.0.1:8977')).toBe('http://127.0.0.1:8977');
    expect(() => validateRemoteServerUrl('http://mail.example.com')).toThrow(/require HTTPS/);
    expect(() => validateRemoteServerUrl('https://user:password@mail.example.com')).toThrow(
      /cannot contain credentials/,
    );
  });

  it('keeps stdio on the local session when the CLI switches to a remote instance', () => {
    vi.stubEnv('FLUXMAIL_DATA_DIR', mkdtempSync(path.join(tmpdir(), 'fluxmail-stdio-instance-')));
    saveLocalInstance();
    saveSessionToken('local', 'fms_private_local_session');
    saveRemoteInstance('work', 'https://private.example.com');
    saveSessionToken('work', 'fms_private_remote_session');
    useInstance('work');

    expect(resolveInstance().name).toBe('work');
    expect(resolveStdioInstance()).toMatchObject({ name: 'local', token: 'fms_private_local_session' });
    expect(resolveInstance().name).toBe('work');
    expect(() => resolveStdioInstance('work')).toThrow(/requires a local instance/);
  });

  it('preserves an active named local profile and explicit local selections for stdio', () => {
    vi.stubEnv('FLUXMAIL_DATA_DIR', mkdtempSync(path.join(tmpdir(), 'fluxmail-stdio-instance-')));
    saveLocalInstance();
    saveSessionToken('local', 'fms_private_local_session');
    saveLocalInstance('personal');
    saveSessionToken('personal', 'fms_private_personal_session');

    expect(resolveStdioInstance()).toMatchObject({ name: 'personal', token: 'fms_private_personal_session' });
    expect(resolveStdioInstance('local')).toMatchObject({ name: 'local', token: 'fms_private_local_session' });
    expect(() => resolveStdioInstance('missing')).toThrow(/No CLI instance/);
  });

  it('does not use remote credentials or create a local profile for stdio', () => {
    vi.stubEnv('FLUXMAIL_DATA_DIR', mkdtempSync(path.join(tmpdir(), 'fluxmail-stdio-instance-')));
    expect(() => resolveStdioInstance()).toThrow(/No CLI instance is configured/);
    saveRemoteInstance('work', 'https://private.example.com');
    saveSessionToken('work', 'fms_private_remote_session');

    expect(() => resolveStdioInstance()).toThrow(/requires a local instance/);
    expect(loadInstanceConfig().instances.local).toBeUndefined();
  });

  it.each(['work', undefined, 'missing'])('finds a sole named local profile when active is %s', (active) => {
    vi.stubEnv('FLUXMAIL_DATA_DIR', mkdtempSync(path.join(tmpdir(), 'fluxmail-stdio-instance-')));
    saveLocalInstance('personal');
    saveSessionToken('personal', 'fms_private_personal_session');
    saveRemoteInstance('work', 'https://private.example.com');
    saveSessionToken('work', 'fms_private_remote_session');
    const config = loadInstanceConfig();
    config.active = active;
    writeFileSync(instanceConfigPath(), JSON.stringify(config));
    const before = readFileSync(instanceConfigPath(), 'utf8');

    expect(resolveStdioInstance()).toMatchObject({ name: 'personal', token: 'fms_private_personal_session' });
    expect(readFileSync(instanceConfigPath(), 'utf8')).toBe(before);
    expect(() => resolveStdioInstance('work')).toThrow(/requires a local instance/);
    expect(() => resolveStdioInstance('missing')).toThrow(/No CLI instance/);
  });

  it('requires an explicit choice between named local profiles when a remote is active', () => {
    vi.stubEnv('FLUXMAIL_DATA_DIR', mkdtempSync(path.join(tmpdir(), 'fluxmail-stdio-instance-')));
    saveLocalInstance('personal');
    saveLocalInstance('other');
    saveRemoteInstance('work', 'https://private.example.com');
    useInstance('work');

    expect(() => resolveStdioInstance()).toThrow(/Multiple local CLI profiles.*--instance/);
    expect(resolveStdioInstance('personal').name).toBe('personal');
    expect(resolveInstance().name).toBe('work');
  });

  it('refuses to forward a session through a remote redirect', async () => {
    const fetchMock = vi.fn(
      async (_input: URL, _init: RequestInit) =>
        new Response(null, { status: 302, headers: { location: 'https://other.example.com/api/v1/me' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const client = new InstanceClient('work', { kind: 'remote', serverUrl: 'https://mail.example.com' }, 'fms_secret');

    await expect(client.request('/api/v1/me')).rejects.toMatchObject({ code: 'permission_denied' });
    expect(fetchMock).toHaveBeenCalledWith(
      new URL('https://mail.example.com/api/v1/me'),
      expect.objectContaining({ redirect: 'manual' }),
    );
    const request = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(new Headers(request.headers).get('authorization')).toBe('Bearer fms_secret');
  });

  it('reports a remote body that fails partway as an interrupted download', async () => {
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return controller.error(new TypeError('terminated'));
        sent = true;
        controller.enqueue(Buffer.from('%PDF'));
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 200, headers: { 'content-length': '10' } })),
    );
    const client = new InstanceClient('work', { kind: 'remote', serverUrl: 'https://mail.example.com' }, 'fms_secret');

    const response = await client.request('/api/v1/accounts/acct_1/messages/msg_1/attachments/att_1');
    await expect(response.arrayBuffer()).rejects.toMatchObject({
      code: 'provider_unavailable',
      message: 'The response stopped before it finished. Try again.',
    });
  });

  it('reports a remote JSON body that fails partway as interrupted, not invalid JSON', async () => {
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return controller.error(new TypeError('terminated'));
        sent = true;
        controller.enqueue(Buffer.from('{"data":['));
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 200 })),
    );
    const client = new InstanceClient('work', { kind: 'remote', serverUrl: 'https://mail.example.com' }, 'fms_secret');

    await expect(client.json('/api/v1/accounts')).rejects.toMatchObject({ code: 'provider_unavailable' });
  });

  it('reports the request deadline during a remote body read as a timeout', async () => {
    setRequestDeadlineMs(1_000);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: URL, init: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Buffer.from('%PDF'));
            init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true });
          },
        });
        return new Response(body, { status: 200 });
      }),
    );
    const client = new InstanceClient('work', { kind: 'remote', serverUrl: 'https://mail.example.com' }, 'fms_secret');

    try {
      const response = await client.request('/api/v1/accounts/acct_1/messages/msg_1/attachments/att_1');
      await expect(response.arrayBuffer()).rejects.toMatchObject({ code: 'request_timeout' });
    } finally {
      setRequestDeadlineMs(undefined);
    }
  });

  it('keeps a configured server path when building remote API URLs', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: { ok: true } })));
    vi.stubGlobal('fetch', fetchMock);
    const client = new InstanceClient(
      'work',
      { kind: 'remote', serverUrl: 'https://mail.example.com/fluxmail' },
      'fms_secret',
    );

    await expect(client.json('/api/v1/me')).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledWith(
      new URL('https://mail.example.com/fluxmail/api/v1/me'),
      expect.objectContaining({ redirect: 'manual' }),
    );
    await expect(client.request('/https://other.example.com/steal')).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('waits longer than each server limit by default, and uses --timeout for every request', () => {
    try {
      setRequestDeadlineMs(undefined);
      expect(currentRequestDeadlineMs()).toBe(45_000);
      expect(currentRequestDeadlineMs('cloud_tool')).toBe(105_000);
      // Each default must outlast the server limit it waits for, so the server's error reaches the user.
      expect(currentRequestDeadlineMs()).toBeGreaterThan(SEARCH_HARD_DEADLINE_MS);
      expect(currentRequestDeadlineMs()).toBeGreaterThan(IMAP_CONNECTION_TEST_TIMEOUT_MS);
      // Fluxmail Cloud stops a tool call at 90 seconds and drops a request at 115.
      expect(currentRequestDeadlineMs('cloud_tool')).toBeGreaterThan(90_000);
      expect(currentRequestDeadlineMs('cloud_tool')).toBeLessThan(115_000);
      setRequestDeadlineMs(20_000);
      expect(currentRequestDeadlineMs()).toBe(20_000);
      expect(currentRequestDeadlineMs('cloud_tool')).toBe(20_000);
      expect(() => setRequestDeadlineMs(500)).toThrow('--timeout must be between 1 and 300 seconds.');
    } finally {
      setRequestDeadlineMs(undefined);
    }
  });

  it('gives each request the deadline for what it carries', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    try {
      setRequestDeadlineMs(undefined);
      const mcp = new URL('https://cloud.fluxmail.ai/mcp');
      await cloudFetch('https://cloud.fluxmail.ai', 'cloud_tool')(mcp, { method: 'POST' });
      expect(timeout).toHaveBeenLastCalledWith(105_000);
      await cloudFetch('https://cloud.fluxmail.ai')(mcp, { method: 'POST' });
      expect(timeout).toHaveBeenLastCalledWith(45_000);
      const client = new InstanceClient(
        'work',
        { kind: 'remote', serverUrl: 'https://mail.example.com' },
        'fms_secret',
      );
      await client.request('/api/v1/accounts/connections', { method: 'POST' });
      expect(timeout).toHaveBeenLastCalledWith(45_000);

      setRequestDeadlineMs(20_000);
      await cloudFetch('https://cloud.fluxmail.ai', 'cloud_tool')(mcp, { method: 'POST' });
      expect(timeout).toHaveBeenLastCalledWith(20_000);
    } finally {
      setRequestDeadlineMs(undefined);
    }
  });

  it('can retain REST metadata and safe error codes', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: ['message'], meta: { nextPageToken: 'next' }, warnings: ['renew'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'idempotency_conflict', message: 'Use a new key.' } }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const client = new InstanceClient('work', { kind: 'remote', serverUrl: 'https://mail.example.com' }, 'fms_secret');

    await expect(client.jsonEnvelope('/api/v1/messages')).resolves.toEqual({
      data: ['message'],
      meta: { nextPageToken: 'next' },
      warnings: ['renew'],
    });
    await expect(client.jsonEnvelope('/api/v1/send')).rejects.toMatchObject({
      code: 'idempotency_conflict',
      status: 409,
      message: 'Use a new key.',
    });
  });

  it('preserves existing REST request ids and validates setup diagnostic ids', () => {
    expect(instanceResponseError('rate_limited', 'Try later.', 429, undefined, 'request-123')).toMatchObject({
      requestId: 'request-123',
    });
    expect(
      instanceResponseError('provider_unavailable', 'Unavailable.', 503, undefined, 'request-123', 'provider_check'),
    ).toMatchObject({ requestId: undefined, connectionStage: 'provider_check' });
  });

  it('closes IMAP providers after a local request', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-cli-local-cleanup-'));
    vi.stubEnv('FLUXMAIL_DATA_DIR', dataDir);
    vi.stubEnv('FLUXMAIL_ENCRYPTION_KEY', '66'.repeat(32));
    vi.stubEnv('FLUXMAIL_TELEMETRY', '0');
    const setupContext = createContext();
    const setup = await setupInitialAdmin(setupContext.db, {
      name: 'Local Owner',
      email: 'local@example.com',
      password: 'River42!',
    });
    const account = setupContext.registry.addImapAccount(
      'local@example.com',
      {
        imap: { host: 'imap.example.com', port: 993, security: 'tls', user: 'local', password: 'private' },
        smtp: { host: 'smtp.example.com', port: 465, security: 'tls', user: 'local', password: 'private' },
        saveSent: false,
      },
      undefined,
      setup.member.id,
    );
    (setupContext.db as unknown as { $client: { close(): void } }).$client.close();
    vi.spyOn(ImapProvider.prototype, 'listMessages').mockResolvedValue({ items: [] });
    const close = vi.spyOn(ImapProvider.prototype, 'close').mockResolvedValue();
    const client = new InstanceClient('local', { kind: 'local' }, setup.session.token);

    await expect(
      client.json(`/api/v1/accounts/${encodeURIComponent(account.id)}/messages?folder=inbox&pageSize=100`),
    ).resolves.toEqual([]);

    expect(close).toHaveBeenCalledOnce();
  });

  it('times out a local request without closing its in-flight provider', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-cli-local-timeout-'));
    vi.stubEnv('FLUXMAIL_DATA_DIR', dataDir);
    vi.stubEnv('FLUXMAIL_ENCRYPTION_KEY', '88'.repeat(32));
    vi.stubEnv('FLUXMAIL_TELEMETRY', '0');
    const setupContext = createContext();
    const setup = await setupInitialAdmin(setupContext.db, {
      name: 'Local Owner',
      email: 'local@example.com',
      password: 'River42!',
    });
    const account = setupContext.registry.addImapAccount(
      'local@example.com',
      {
        imap: { host: 'imap.example.com', port: 993, security: 'tls', user: 'local', password: 'private' },
        smtp: { host: 'smtp.example.com', port: 465, security: 'tls', user: 'local', password: 'private' },
        saveSent: false,
      },
      undefined,
      setup.member.id,
    );
    (setupContext.db as unknown as { $client: { close(): void } }).$client.close();
    let release!: () => void;
    const pending = new Promise<{ items: [] }>((resolve) => {
      release = () => resolve({ items: [] });
    });
    vi.spyOn(ImapProvider.prototype, 'listMessages').mockImplementation(() => pending);
    const close = vi.spyOn(ImapProvider.prototype, 'close').mockResolvedValue();
    const client = new InstanceClient('local', { kind: 'local' }, setup.session.token);
    setRequestDeadlineMs(1_000);
    try {
      await expect(
        client.request(`/api/v1/accounts/${encodeURIComponent(account.id)}/messages?folder=inbox&pageSize=100`),
      ).rejects.toMatchObject({ code: 'request_timeout' });
      expect(close).not.toHaveBeenCalled();
      release();
      await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    } finally {
      release();
      setRequestDeadlineMs(undefined);
    }
  });

  /** A local instance whose IMAP send waits until the test settles it. */
  async function slowLocalSend(seed: string) {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-cli-local-send-'));
    vi.stubEnv('FLUXMAIL_DATA_DIR', dataDir);
    vi.stubEnv('FLUXMAIL_ENCRYPTION_KEY', seed.repeat(32));
    vi.stubEnv('FLUXMAIL_TELEMETRY', '0');
    const setupContext = createContext();
    const setup = await setupInitialAdmin(setupContext.db, {
      name: 'Local Owner',
      email: 'local@example.com',
      password: 'River42!',
    });
    const account = setupContext.registry.addImapAccount(
      'local@example.com',
      {
        imap: { host: 'imap.example.com', port: 993, security: 'tls', user: 'local', password: 'private' },
        smtp: { host: 'smtp.example.com', port: 465, security: 'tls', user: 'local', password: 'private' },
        saveSent: false,
      },
      undefined,
      setup.member.id,
    );
    (setupContext.db as unknown as { $client: { close(): void } }).$client.close();
    let settle!: (outcome: 'sent' | 'dropped') => void;
    const pending = new Promise<{ id: string; threadId: string }>((resolve, reject) => {
      settle = (outcome) =>
        outcome === 'sent'
          ? resolve({ id: 'im_sent', threadId: 'ith_sent' })
          : reject(new EmailError('provider_unavailable', 'The connection closed after the message data.'));
    });
    const send = vi.spyOn(ImapProvider.prototype, 'send').mockImplementation(() => pending);
    vi.spyOn(ImapProvider.prototype, 'close').mockResolvedValue();
    const client = new InstanceClient('local', { kind: 'local' }, setup.session.token);
    const deliver = () =>
      client.jsonEnvelope<{ status: string }>(
        `/api/v1/accounts/${encodeURIComponent(account.id)}/send`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': 'slow-send' },
          body: JSON.stringify({
            to: [{ email: 'friend@example.com' }],
            subject: 'Slow',
            body: { text: 'Still sending' },
          }),
        },
        true,
        { delivery: true },
      );
    return { send, settle, deliver };
  }

  it.each([
    ['sent', 'succeeded'],
    ['dropped', 'uncertain'],
  ] as const)('waits past the default deadline for a local send that ends %s', async (outcome, status) => {
    const { send, settle, deliver } = await slowLocalSend(outcome === 'sent' ? '99' : 'aa');
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(1_000));
    try {
      const result = deliver();
      let settled = false;
      void result.finally(() => (settled = true)).catch(() => undefined);
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(settled).toBe(false);
      settle(outcome);
      await expect(result).resolves.toMatchObject({ data: { status } });
    } finally {
      settle('sent');
    }
  });

  it('stops waiting for a local send at a --timeout the user set', async () => {
    const { send, settle, deliver } = await slowLocalSend('bb');
    setRequestDeadlineMs(1_000);
    try {
      const result = deliver();
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      await expect(result).rejects.toMatchObject({ code: 'request_timeout' });
    } finally {
      settle('sent');
      setRequestDeadlineMs(undefined);
    }
  });

  it('marks sends and forwards as deliveries and nothing else', async () => {
    const jsonEnvelope = vi
      .spyOn(InstanceClient.prototype, 'jsonEnvelope')
      .mockResolvedValue({ data: { status: 'succeeded' } });
    const mail = new RestMailBackend(new InstanceClient('local', { kind: 'local' }, 'fms_secret'));

    await mail.send('acct_1', { subject: 'Hi' }, 'key-1');
    await mail.forward('acct_1', 'msg_1', { to: [] }, 'key-2');
    await mail.previewSend('acct_1', { subject: 'Hi' });
    await mail.deliveryStatus('acct_1', 'dop_1');

    expect(jsonEnvelope.mock.calls.map((call) => call[3])).toEqual([
      { delivery: true },
      { delivery: true },
      undefined,
      undefined,
    ]);
  });

  it('records a local request in process so one action is not counted twice', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-cli-local-telemetry-'));
    vi.stubEnv('FLUXMAIL_DATA_DIR', dataDir);
    vi.stubEnv('FLUXMAIL_ENCRYPTION_KEY', '77'.repeat(32));
    vi.stubEnv('FLUXMAIL_TELEMETRY', '0');
    const setupContext = createContext();
    const setup = await setupInitialAdmin(setupContext.db, {
      name: 'Local Owner',
      email: 'local@example.com',
      password: 'River42!',
    });
    (setupContext.db as unknown as { $client: { close(): void } }).$client.close();
    const client = new InstanceClient('local', { kind: 'local' }, setup.session.token);
    appDeps.length = 0;

    const response = await client.request('/api/v1/me');

    expect(response.status).toBe(200);
    expect(appDeps).toHaveLength(1);
    expect(appDeps[0]!.telemetry).toBeDefined();
    expect(appDeps[0]!.telemetry).not.toBe(getTelemetry(dataDir));
    // The CLI command reports the outcome; local logs still record REST failures.
    expect(appDeps[0]!.logger).toBeDefined();
  });

  it('passes provider failure detail from a local request to the CLI error', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-cli-local-failure-'));
    vi.stubEnv('FLUXMAIL_DATA_DIR', dataDir);
    vi.stubEnv('FLUXMAIL_ENCRYPTION_KEY', '99'.repeat(32));
    vi.stubEnv('FLUXMAIL_TELEMETRY', '0');
    const setupContext = createContext();
    const setup = await setupInitialAdmin(setupContext.db, {
      name: 'Local Owner',
      email: 'local@example.com',
      password: 'River42!',
    });
    const account = setupContext.registry.addImapAccount(
      'local@example.com',
      {
        imap: { host: 'imap.private.example', port: 993, security: 'tls', user: 'local', password: 'private' },
        smtp: { host: 'smtp.private.example', port: 465, security: 'tls', user: 'local', password: 'private' },
        saveSent: false,
      },
      undefined,
      setup.member.id,
    );
    (setupContext.db as unknown as { $client: { close(): void } }).$client.close();
    vi.spyOn(ImapProvider.prototype, 'listFolders').mockRejectedValue(
      new EmailError('provider_unavailable', 'connect ECONNREFUSED imap.private.example:993', undefined, {
        phase: 'connect',
        reason: 'connection_refused',
        ioCode: 'ECONNREFUSED',
      }),
    );
    vi.spyOn(ImapProvider.prototype, 'close').mockResolvedValue();
    const client = new InstanceClient('local', { kind: 'local' }, setup.session.token);

    const error = await client.json(`/api/v1/accounts/${encodeURIComponent(account.id)}/folders`).catch((e) => e);

    expect(error).toMatchObject({ code: 'provider_unavailable' });
    expect(failureProperties(error)).toEqual({
      provider: 'imap',
      failure_reason: 'connection_refused',
      failure_phase: 'connect',
      provider_http_status: undefined,
      io_code: 'ECONNREFUSED',
    });
    expect(JSON.stringify(failureProperties(error))).not.toContain('private.example');
  });

  it('reports why a local IMAP connection check failed on the accounts add event', async () => {
    const previousExitCode = process.exitCode;
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-cli-local-connect-failure-'));
    vi.stubEnv('FLUXMAIL_DATA_DIR', dataDir);
    vi.stubEnv('FLUXMAIL_ENCRYPTION_KEY', 'ab'.repeat(32));
    vi.stubEnv('FLUXMAIL_TELEMETRY', '0');
    vi.stubEnv('FLUXMAIL_IMAP_PASSWORD_FOR_TEST', 'private-imap-password');
    const setupContext = createContext();
    const setup = await setupInitialAdmin(setupContext.db, {
      name: 'Local Owner',
      email: 'local@example.com',
      password: 'River42!',
    });
    (setupContext.db as unknown as { $client: { close(): void } }).$client.close();
    saveLocalInstance('local');
    saveSessionToken('local', setup.session.token);
    vi.spyOn(ImapProvider.prototype, 'testConnection').mockRejectedValue(
      new EmailError('provider_unavailable', 'connect ECONNREFUSED imap.private.example:993', undefined, {
        provider: 'imap',
        phase: 'connect',
        reason: 'connection_refused',
        ioCode: 'ECONNREFUSED',
      }),
    );
    vi.spyOn(ImapProvider.prototype, 'close').mockResolvedValue();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const capture = vi.fn();
    const telemetry = { capture, shutdown: vi.fn().mockResolvedValue(undefined) };

    try {
      await createCliProgram({ telemetry }).parseAsync([
        'node',
        'fluxmail',
        '--instance',
        'local',
        'accounts',
        'add',
        'imap',
        '--email',
        'private-mailbox@example.com',
        '--imap-host',
        'imap.private.example',
        '--smtp-host',
        'smtp.private.example',
        '--imap-password-env',
        'FLUXMAIL_IMAP_PASSWORD_FOR_TEST',
      ]);

      expect(capture).toHaveBeenCalledWith(
        'operation completed',
        expect.objectContaining({
          product_surface: 'cli',
          operation: 'accounts add',
          outcome: 'error',
          error_code: 'provider_unavailable',
          connection_stage: 'provider_check',
          provider: 'imap',
          failure_reason: 'connection_refused',
          failure_phase: 'connect',
          io_code: 'ECONNREFUSED',
        }),
      );
      const captured = JSON.stringify(capture.mock.calls);
      expect(captured).not.toMatch(/private\.example|private-mailbox|private-imap-password/);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it.each([
    ['a stream error', new TypeError('terminated'), undefined],
    [
      'a provider error',
      new EmailError('provider_unavailable', 'connection reset by imap.private.example', undefined, {
        phase: 'fetch',
        reason: 'connection_reset',
      }),
      'connection_reset',
    ],
  ])('reports a local streamed download that fails partway after %s', async (_case, cause, reason) => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-cli-local-stream-'));
    vi.stubEnv('FLUXMAIL_DATA_DIR', dataDir);
    vi.stubEnv('FLUXMAIL_ENCRYPTION_KEY', '98'.repeat(32));
    vi.stubEnv('FLUXMAIL_TELEMETRY', '0');
    const setupContext = createContext();
    const setup = await setupInitialAdmin(setupContext.db, {
      name: 'Local Owner',
      email: 'local@example.com',
      password: 'River42!',
    });
    const account = setupContext.registry.addImapAccount(
      'local@example.com',
      {
        imap: { host: 'imap.private.example', port: 993, security: 'tls', user: 'local', password: 'private' },
        smtp: { host: 'smtp.private.example', port: 465, security: 'tls', user: 'local', password: 'private' },
        saveSent: false,
      },
      undefined,
      setup.member.id,
    );
    (setupContext.db as unknown as { $client: { close(): void } }).$client.close();
    vi.spyOn(ImapProvider.prototype, 'getAttachmentStream').mockImplementation(async () => {
      let sent = false;
      return {
        meta: { id: 'att_1', filename: 'private.pdf', mimeType: 'application/pdf', sizeBytes: 10 },
        byteLength: 10,
        content: new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) return controller.error(cause);
            sent = true;
            controller.enqueue(Buffer.from('%PDF'));
          },
        }),
      };
    });
    vi.spyOn(ImapProvider.prototype, 'close').mockResolvedValue();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = new InstanceClient('local', { kind: 'local' }, setup.session.token);

    const error = await client
      .request(`/api/v1/accounts/${encodeURIComponent(account.id)}/messages/msg_1/attachments/att_1`)
      .catch((e: unknown) => e);
    vi.mocked(console.error).mockRestore();

    expect(error).toBeInstanceOf(EmailError);
    expect(error).toMatchObject({ code: 'provider_unavailable' });
    expect((error as Error).message).toBe('The response stopped before it finished. Try again.');
    if (reason) expect(failureProperties(error)).toMatchObject({ failure_reason: reason, failure_phase: 'fetch' });
    expect(JSON.stringify({ error, failure: failureProperties(error) })).not.toMatch(/private\.example|private\.pdf/);
  });

  it('reports local provider failure detail for partial batch failures and attachment downloads', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-cli-local-partial-'));
    vi.stubEnv('FLUXMAIL_DATA_DIR', dataDir);
    vi.stubEnv('FLUXMAIL_ENCRYPTION_KEY', 'aa'.repeat(32));
    vi.stubEnv('FLUXMAIL_TELEMETRY', '0');
    const setupContext = createContext();
    const setup = await setupInitialAdmin(setupContext.db, {
      name: 'Local Owner',
      email: 'local@example.com',
      password: 'River42!',
    });
    const account = setupContext.registry.addImapAccount(
      'local@example.com',
      {
        imap: { host: 'imap.private.example', port: 993, security: 'tls', user: 'local', password: 'private' },
        smtp: { host: 'smtp.private.example', port: 465, security: 'tls', user: 'local', password: 'private' },
        saveSent: false,
      },
      undefined,
      setup.member.id,
    );
    (setupContext.db as unknown as { $client: { close(): void } }).$client.close();
    saveLocalInstance('local');
    saveSessionToken('local', setup.session.token);
    const refused = () =>
      new EmailError('provider_unavailable', 'connect ECONNREFUSED imap.private.example:993', undefined, {
        phase: 'connect',
        reason: 'connection_refused',
        ioCode: 'ECONNREFUSED',
      });
    const listMessages = vi.spyOn(ImapProvider.prototype, 'listMessages').mockRejectedValue(refused());
    const getAttachment = vi.spyOn(ImapProvider.prototype, 'getAttachmentStream').mockRejectedValue(refused());
    const close = vi.spyOn(ImapProvider.prototype, 'close').mockResolvedValue();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const capture = vi.fn();
    const telemetry = { capture, shutdown: vi.fn().mockResolvedValue(undefined) };
    const detail = {
      provider: 'imap',
      failure_reason: 'connection_refused',
      failure_phase: 'connect',
      io_code: 'ECONNREFUSED',
    };
    const cli = (args: string[]) =>
      createCliProgram({ telemetry }).parseAsync(['node', 'fluxmail', '--instance', 'local', ...args]);

    try {
      await cli(['emails', 'search-batch', 'subject:private', '--account', account.id]);
      await cli([
        '--mail-account',
        account.id,
        'attachments',
        'download',
        'msg_private',
        'att_private',
        '--output',
        path.join(dataDir, 'private.txt'),
      ]);
    } finally {
      process.exitCode = undefined;
      listMessages.mockRestore();
      getAttachment.mockRestore();
      close.mockRestore();
      vi.mocked(console.log).mockRestore();
      vi.mocked(console.error).mockRestore();
    }

    expect(capture).toHaveBeenCalledWith(
      'operation completed',
      expect.objectContaining({
        product_surface: 'cli',
        operation: 'emails search-batch',
        outcome: 'error',
        error_code: 'partial_failure',
        ...detail,
      }),
    );
    expect(capture).toHaveBeenCalledWith(
      'operation completed',
      expect.objectContaining({
        product_surface: 'cli',
        operation: 'attachments download',
        outcome: 'error',
        error_code: 'provider_unavailable',
        ...detail,
      }),
    );
    expect(JSON.stringify(capture.mock.calls)).not.toMatch(/private\.example|subject:private|msg_private|att_private/);
  });
});
