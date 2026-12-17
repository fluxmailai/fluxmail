import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { EmailError } from '@fluxmail/core';
import {
  captureOperation,
  createTelemetry,
  failureProperties,
  installTelemetryStreamEndHandler,
  isTelemetryEnabled,
  publishTelemetryId,
  searchDiagnosticProperties,
  invalidArgumentTelemetryProperties,
  setTelemetryEnabled,
  telemetryDisabled,
  telemetryDisabledInAnyEnvironment,
  telemetryOptedOut,
} from '../src/telemetry.js';
import { connectionFailureKind } from '../src/accounts/telemetry.js';

type TelemetryRecord = Record<string, unknown>;

describe('telemetry', () => {
  it.each([
    ['request_timeout', 0, false, 'client_timeout'],
    ['provider_unavailable', 503, false, 'provider_error'],
    ['invalid_request', 400, false, 'validation_error'],
    ['internal', undefined, true, 'transport_error'],
    ['internal', 502, false, 'server_error'],
    ['request_failed', 404, false, 'http_error'],
  ] as const)('maps $0 to a bounded connection failure category', (code, status, transportError, expected) => {
    expect(connectionFailureKind(code, status, transportError)).toBe(expected);
  });

  it.each([
    { productSurface: 'mcp', operation: 'send_email', errorCode: 'internal' },
    { productSurface: 'mcp', operation: 'send_email', errorCode: 'provider_unavailable' },
    { productSurface: 'cli', operation: 'emails send', errorCode: 'request_timeout' },
    { productSurface: 'cli', operation: 'emails send', errorCode: 'uncertain' },
    { productSurface: 'mcp', operation: 'send_email', errorCode: 'account_failure' },
    { productSurface: 'rest', operation: 'sendMessage', errorCode: 'account_failure' },
  ] as const)(
    'reports $productSurface $errorCode as a sanitized self-hosted exception',
    async ({ productSurface, operation: operationName, errorCode }) => {
      const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
      const capture = vi.fn();
      const telemetry = createTelemetry({ dataDir, env: {}, client: { capture, shutdown: async () => undefined } });
      const operation = {
        productSurface,
        operation: operationName,
        outcome: 'error' as const,
        errorCode,
        durationMs: 5,
        properties: { deployment_type: 'cloud' },
        error: new Error('private@example.com password=secret'),
        input: { body: 'Private message body', recipient: 'private@example.com' },
      };
      captureOperation(telemetry, operation);
      await telemetry.shutdown();
      expect(capture).toHaveBeenCalledTimes(2);
      const exception = capture.mock.calls[1][0];
      expect(exception).toMatchObject({
        event: '$exception',
        properties: {
          deployment_type: 'self_hosted',
          product_surface: productSurface,
          operation: operationName,
          error_code: errorCode,
          $exception_list: [
            { type: 'FluxmailOperationError', value: errorCode, mechanism: { handled: true, synthetic: true } },
          ],
          $exception_fingerprint: `fluxmail:self_hosted:${productSurface}:${operationName}:${errorCode}`,
        },
      });
      expect(JSON.stringify(capture.mock.calls)).not.toMatch(/private@example|password=|secret|Private message/);
    },
  );
  it('counts a failure that keeps repeating instead of sending every event', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
    const capture = vi.fn();
    const now = vi.spyOn(Date, 'now');
    const failedSend = {
      productSurface: 'cli' as const,
      operation: 'emails send',
      outcome: 'error' as const,
      errorCode: 'uncertain',
      durationMs: 30,
      error: new Error('private@example.com password=secret'),
    };
    try {
      now.mockReturnValue(1_800_000_000_000);
      // Each retry of a command is a new process with its own telemetry client and the same data directory.
      for (let index = 0; index < 40; index++) {
        const telemetry = createTelemetry({ dataDir, env: {}, client: { capture, shutdown: async () => undefined } });
        captureOperation(telemetry, failedSend);
        captureOperation(telemetry, { ...failedSend, outcome: 'success', errorCode: undefined, error: undefined });
        await telemetry.shutdown();
      }
      const events = () => capture.mock.calls.map(([call]) => call as { event: string; properties: TelemetryRecord });
      const failures = () => events().filter((call) => call.properties.outcome === 'error');
      expect(failures()).toHaveLength(10);
      expect(events().filter((call) => call.event === '$exception')).toHaveLength(10);
      // Successes are never held back.
      expect(events().filter((call) => call.properties.outcome === 'success')).toHaveLength(40);
      expect(failures().some((call) => 'repeats_suppressed' in call.properties)).toBe(false);

      now.mockReturnValue(1_800_000_000_000 + 61 * 60_000);
      const later = createTelemetry({ dataDir, env: {}, client: { capture, shutdown: async () => undefined } });
      captureOperation(later, failedSend);
      await later.shutdown();
      expect(failures()).toHaveLength(11);
      expect(failures()[10]!.properties).toMatchObject({
        operation: 'emails send',
        error_code: 'uncertain',
        repeats_suppressed: 30,
      });
      expect(readFileSync(path.join(dataDir, 'telemetry.repeats.json'), 'utf8')).not.toMatch(/private@|secret/);
      expect(JSON.stringify(capture.mock.calls)).not.toMatch(/private@example|password=|secret/);
    } finally {
      now.mockRestore();
    }
  });
  it('does not count failures while telemetry is off', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
    const capture = vi.fn();
    const telemetry = createTelemetry({
      dataDir,
      env: { FLUXMAIL_TELEMETRY: 'off' },
      client: { capture, shutdown: async () => undefined },
    });
    captureOperation(telemetry, {
      productSurface: 'cli',
      operation: 'emails send',
      outcome: 'error',
      errorCode: 'uncertain',
      durationMs: 5,
    });
    await telemetry.shutdown();
    expect(capture).not.toHaveBeenCalled();
    expect(existsSync(path.join(dataDir, 'telemetry.repeats.json'))).toBe(false);
  });
  it('deletes held-back failure counts when telemetry is turned off', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
    const file = path.join(dataDir, 'telemetry.repeats.json');
    const held = { 'cli:emails send:uncertain': { start: Date.now(), sent: 10, suppressed: 4 } };

    writeFileSync(file, JSON.stringify(held));
    setTelemetryEnabled(dataDir, false);
    expect(existsSync(file)).toBe(false);

    // An environment opt-out never runs the command, so the next operation deletes the counts instead.
    setTelemetryEnabled(dataDir, true);
    writeFileSync(file, JSON.stringify(held));
    const capture = vi.fn();
    const telemetry = createTelemetry({
      dataDir,
      env: { DO_NOT_TRACK: '1' },
      client: { capture, shutdown: async () => undefined },
    });
    captureOperation(telemetry, { productSurface: 'cli', operation: 'status', outcome: 'success', durationMs: 5 });
    await telemetry.shutdown();
    expect(capture).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(false);
  });
  it('prunes a stale count on the next operation, and again about once an hour in a long-running process', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
    const file = path.join(dataDir, 'telemetry.repeats.json');
    const capture = vi.fn();
    const now = vi.spyOn(Date, 'now');
    const day = 24 * 60 * 60_000;
    const start = 1_800_000_000_000;
    const success = { productSurface: 'mcp' as const, operation: 'list_emails', outcome: 'success' as const };
    try {
      now.mockReturnValue(start);
      const telemetry = createTelemetry({ dataDir, env: {}, client: { capture, shutdown: async () => undefined } });
      writeFileSync(
        file,
        JSON.stringify({
          'cli:emails send:uncertain': { start: start - 31 * day, sent: 10, suppressed: 4 },
          'mcp:send_email:uncertain': { start: start - 29 * day - 30 * 60_000, sent: 10, suppressed: 2 },
        }),
      );
      captureOperation(telemetry, { ...success, durationMs: 5 });
      expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')))).toEqual(['mcp:send_email:uncertain']);

      // The remaining count passes 30 days while the server keeps running without that failure.
      now.mockReturnValue(start + day - 60_000);
      captureOperation(telemetry, { ...success, durationMs: 5 });
      expect(existsSync(file)).toBe(false);
      await telemetry.shutdown();
      expect(capture.mock.calls.some(([call]) => 'repeats_suppressed' in call.properties)).toBe(false);
    } finally {
      now.mockRestore();
    }
  });
  it('leaves the counts file alone after telemetry shuts down', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
    const file = path.join(dataDir, 'telemetry.repeats.json');
    const telemetry = createTelemetry({
      dataDir,
      env: {},
      client: { capture: vi.fn(), shutdown: async () => undefined },
    });
    await telemetry.shutdown();
    writeFileSync(file, JSON.stringify({ 'cli:emails send:uncertain': { start: 1, sent: 10, suppressed: 4 } }));
    captureOperation(telemetry, { productSurface: 'mcp', operation: 'list_emails', outcome: 'success', durationMs: 5 });
    expect(existsSync(file)).toBe(true);
  });
  it('keeps a replayed uncertain delivery out of error tracking but still counts it', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
    const capture = vi.fn();
    const telemetry = createTelemetry({ dataDir, env: {}, client: { capture, shutdown: async () => undefined } });
    captureOperation(telemetry, {
      productSurface: 'cli',
      operation: 'emails send',
      outcome: 'error',
      errorCode: 'uncertain',
      durationMs: 5,
      properties: { replayed: true },
    });
    await telemetry.shutdown();
    expect(capture).toHaveBeenCalledOnce();
    expect(capture.mock.calls[0][0]).toMatchObject({
      event: 'operation completed',
      properties: { operation: 'emails send', outcome: 'error', error_code: 'uncertain', replayed: true },
    });
  });
  it.each(['permission_denied', 'invalid_request', 'not_found', 'rate_limited', 'idempotency_in_progress'])(
    'keeps expected %s failures out of error tracking',
    async (errorCode) => {
      const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
      const capture = vi.fn();
      const telemetry = createTelemetry({ dataDir, env: {}, client: { capture, shutdown: async () => undefined } });
      captureOperation(telemetry, {
        productSurface: 'rest',
        operation: 'listMessages',
        outcome: 'error',
        errorCode,
        durationMs: 5,
      });
      await telemetry.shutdown();
      expect(capture).toHaveBeenCalledOnce();
      expect(capture.mock.calls[0][0].event).toBe('operation completed');
    },
  );
  it.each(['success', 'error'] as const)(
    'labels %s operations as self-hosted without adding private data',
    async (outcome) => {
      const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
      const capture = vi.fn();
      const telemetry = createTelemetry({ dataDir, env: {}, client: { capture, shutdown: async () => undefined } });
      captureOperation(telemetry, {
        productSurface: 'rest',
        operation: 'listMessages',
        outcome,
        durationMs: 5,
        properties: { deployment_type: 'cloud' },
      });
      await telemetry.shutdown();
      expect(capture).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'operation completed',
          properties: expect.objectContaining({
            deployment_type: 'self_hosted',
            product_surface: 'rest',
            outcome,
          }),
        }),
      );
      const properties = capture.mock.calls[0][0].properties;
      expect(Object.keys(properties).sort()).toEqual(
        [
          '$process_person_profile',
          'arch',
          'deployment_type',
          'duration_ms',
          'fluxmail_version',
          'node_version',
          'operation',
          'outcome',
          'platform',
          'product_surface',
        ].sort(),
      );
    },
  );
  it('adds allowlisted provider failure detail to the operation and its exception', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
    const capture = vi.fn();
    const telemetry = createTelemetry({ dataDir, env: {}, client: { capture, shutdown: async () => undefined } });
    const error = new EmailError(
      'provider_unavailable',
      'connect ECONNREFUSED imap.private.example:993 for private@example.com',
      { host: 'imap.private.example' },
      { provider: 'imap', reason: 'connection_refused', phase: 'connect', ioCode: 'ECONNREFUSED' },
    );
    captureOperation(telemetry, {
      productSurface: 'mcp',
      operation: 'list_folders',
      outcome: 'error',
      errorCode: 'provider_unavailable',
      error,
      durationMs: 5,
    });
    await telemetry.shutdown();

    const detail = {
      provider: 'imap',
      failure_reason: 'connection_refused',
      failure_phase: 'connect',
      io_code: 'ECONNREFUSED',
    };
    expect(capture.mock.calls[0][0]).toMatchObject({ event: 'operation completed', properties: detail });
    expect(capture.mock.calls[1][0]).toMatchObject({ event: '$exception', properties: detail });
    expect(capture.mock.calls[0][0].properties).not.toHaveProperty('provider_http_status');
    expect(JSON.stringify(capture.mock.calls)).not.toMatch(/private\.example|private@example/);
  });

  it.each([
    { reason: 'connection_refused', ioCode: 'ECONNREFUSED' },
    { reason: 'host_not_found', ioCode: 'ENOTFOUND' },
    { reason: 'tls_mismatch', ioCode: undefined },
    { reason: 'tls_untrusted', ioCode: 'DEPTH_ZERO_SELF_SIGNED_CERT' },
    { reason: 'tls_error', ioCode: 'ERR_TLS_CERT_ALTNAME_INVALID' },
  ] as const)(
    'records a new mailbox check that failed on its server settings ($reason) without an exception',
    async ({ reason, ioCode }) => {
      const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
      const capture = vi.fn();
      const telemetry = createTelemetry({ dataDir, env: {}, client: { capture, shutdown: async () => undefined } });
      const error = new EmailError(
        'provider_unavailable',
        'IMAP/SMTP operation failed: connect imap.private.example:993 for private@example.com password=secret',
        undefined,
        { provider: 'imap', phase: 'connect', reason, ...(ioCode ? { ioCode } : {}) },
      );
      captureOperation(telemetry, {
        productSurface: 'cli',
        operation: 'accounts add',
        outcome: 'error',
        errorCode: 'provider_unavailable',
        error,
        durationMs: 5,
        properties: { connection_stage: 'provider_check', connection_flow: 'imap_credentials' },
      });
      await telemetry.shutdown();

      expect(capture).toHaveBeenCalledOnce();
      expect(capture.mock.calls[0][0]).toMatchObject({
        event: 'operation completed',
        properties: {
          operation: 'accounts add',
          outcome: 'error',
          error_code: 'provider_unavailable',
          connection_stage: 'provider_check',
          failure_reason: reason,
          ...(ioCode ? { io_code: ioCode } : {}),
        },
      });
      expect(JSON.stringify(capture.mock.calls)).not.toMatch(/private\.example|private@example|secret/);
    },
  );

  it.each([
    {
      name: 'a temporary DNS failure',
      stage: 'provider_check',
      failure: { reason: 'host_not_found', ioCode: 'EAI_AGAIN' },
    },
    { name: 'a server timeout', stage: 'provider_check', failure: { reason: 'connection_timeout' } },
    {
      name: 'an expired certificate',
      stage: 'provider_check',
      failure: { reason: 'tls_error', ioCode: 'CERT_HAS_EXPIRED' },
    },
    { name: 'a check that ran out of time', stage: 'provider_check', failure: { reason: 'request_timeout' } },
    { name: 'a refused connection after setup', stage: undefined, failure: { reason: 'connection_refused' } },
  ] as const)('still reports $name as an exception', async ({ stage, failure }) => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
    const capture = vi.fn();
    const telemetry = createTelemetry({ dataDir, env: {}, client: { capture, shutdown: async () => undefined } });
    captureOperation(telemetry, {
      productSurface: 'cli',
      operation: 'accounts add',
      outcome: 'error',
      errorCode: 'provider_unavailable',
      error: new EmailError('provider_unavailable', 'Unavailable.', undefined, { provider: 'imap', ...failure }),
      durationMs: 5,
      properties: stage ? { connection_stage: stage } : {},
    });
    await telemetry.shutdown();

    expect(capture).toHaveBeenCalledTimes(2);
    expect(capture.mock.calls[1][0]).toMatchObject({
      event: '$exception',
      properties: { operation: 'accounts add', failure_reason: failure.reason },
    });
  });

  it('reports a provider request timeout without the provider message', () => {
    const error = new EmailError(
      'provider_unavailable',
      'Microsoft Graph unavailable: private@example.com',
      undefined,
      {
        provider: 'outlook',
        phase: 'request',
        reason: 'request_timeout',
      },
    );
    const properties = failureProperties(error);
    expect(properties).toEqual({ provider: 'outlook', failure_reason: 'request_timeout', failure_phase: 'request' });
    expect(JSON.stringify(properties)).not.toContain('private@example.com');
  });

  it("reports an IMAP reply's response code without the server's text", () => {
    const error = new EmailError(
      'provider_unavailable',
      'IMAP/SMTP operation failed: Command failed (NO: SELECT Server error for private@example.com)',
      undefined,
      { provider: 'imap', phase: 'select', reason: 'server_no', responseCode: 'UNAVAILABLE' },
    );
    const properties = failureProperties(error);
    expect(properties).toEqual({
      provider: 'imap',
      failure_reason: 'server_no',
      failure_phase: 'select',
      response_code: 'UNAVAILABLE',
    });
    expect(JSON.stringify(properties)).not.toContain('private@example.com');
  });

  it('drops provider failure values that are not on the allowlists', () => {
    const error = {
      failure: {
        provider: 'imap.private.example',
        reason: 'private reason',
        phase: 'private phase',
        httpStatus: 9_999,
        ioCode: 'EPRIVATE',
        responseCode: 'Server error for private@example.com',
      },
    };
    expect(failureProperties(error)).toEqual({
      provider: undefined,
      failure_reason: undefined,
      failure_phase: undefined,
      provider_http_status: undefined,
      io_code: 'other',
      response_code: 'other',
    });
    expect(failureProperties(new Error('private'))).toEqual({});
  });

  it('reports provider failure detail only on failed operations', () => {
    const capture = vi.fn();
    captureOperation(
      { capture, shutdown: async () => undefined },
      {
        productSurface: 'rest',
        operation: 'listFolders',
        outcome: 'success',
        durationMs: 1,
        error: new EmailError('provider_unavailable', 'private', undefined, { provider: 'gmail', httpStatus: 503 }),
      },
    );
    expect(capture).toHaveBeenCalledWith('operation completed', {
      product_surface: 'rest',
      operation: 'listFolders',
      outcome: 'success',
      duration_ms: 1,
    });
  });

  it('reports only the code of the first rejected search diagnostic', () => {
    const diagnostics = [
      { code: 'possible_operator_typo', severity: 'warning', message: 'private warning', suggestion: 'is:private' },
      { code: 'unsupported_folder', severity: 'error', message: 'No folder private-folder', start: 0, end: 17 },
    ];
    const capture = vi.fn();
    captureOperation(
      { capture, shutdown: async () => undefined },
      {
        productSurface: 'rest',
        operation: 'searchMessages',
        outcome: 'error',
        errorCode: 'invalid_request',
        durationMs: 1,
        error: new EmailError('invalid_request', 'No folder private-folder', { diagnostics }),
      },
    );
    expect(capture).toHaveBeenCalledWith('operation completed', {
      product_surface: 'rest',
      operation: 'searchMessages',
      outcome: 'error',
      error_code: 'invalid_request',
      duration_ms: 1,
      search_diagnostic: 'unsupported_folder',
    });
    expect(JSON.stringify(capture.mock.calls)).not.toContain('private');

    expect(
      searchDiagnosticProperties({ data: { diagnostics: [{ code: 'private_code', severity: 'error' }] } }),
    ).toEqual({ search_diagnostic: 'other' });
    expect(searchDiagnosticProperties({ data: { diagnostics: [diagnostics[0]] } })).toEqual({});
    expect(searchDiagnosticProperties({ data: { diagnostics: 'private' } })).toEqual({});
    expect(searchDiagnosticProperties(new Error('private'))).toEqual({});
  });

  it('adds only schema-derived rejected-argument properties to error events', () => {
    const capture = vi.fn();
    const inputSchema = { type: 'object', properties: { messageId: { type: 'string' } } };
    const error = {
      invalidArguments: {
        inputSchema,
        issues: [{ code: 'unrecognized_keys', path: [], keys: ['private@example.com'] }],
        input: { 'private@example.com': 'private subject' },
      },
    };
    captureOperation(
      { capture, shutdown: async () => undefined },
      {
        productSurface: 'mcp',
        operation: 'get_email',
        outcome: 'error',
        errorCode: 'invalid_request',
        error,
        durationMs: 1,
      },
    );
    expect(capture).toHaveBeenCalledWith(
      'operation completed',
      expect.objectContaining({
        invalid_argument: 'unrecognized_key',
        invalid_reason: 'unknown_field',
        invalid_argument_count: 1,
      }),
    );
    expect(JSON.stringify(capture.mock.calls)).not.toContain('private');
    expect(
      invalidArgumentTelemetryProperties({
        invalidArguments: { inputSchema, issues: [{ code: 'invalid_type', path: ['messageId'] }], input: {} },
      }),
    ).toEqual({ invalid_argument: 'messageId', invalid_reason: 'missing', invalid_argument_count: 1 });
    expect(invalidArgumentTelemetryProperties({ invalidArguments: { inputSchema, issues: 'x', input: {} } })).toEqual(
      {},
    );
    expect(invalidArgumentTelemetryProperties(new Error('private'))).toEqual({});
  });

  it('uses one operation event and protects its common properties from overrides', () => {
    const capture = vi.fn();
    captureOperation(
      { capture, shutdown: async () => undefined },
      {
        productSurface: 'mcp',
        operation: 'search_emails',
        outcome: 'success',
        durationMs: 1.6,
        transport: 'stdio',
        properties: {
          product_surface: 'private',
          operation: 'private',
          outcome: 'error',
          duration_ms: 9_999,
          error_code: 'private',
          transport: 'private',
          scheduled: false,
        },
      },
    );

    expect(capture).toHaveBeenCalledWith('operation completed', {
      product_surface: 'mcp',
      operation: 'search_emails',
      outcome: 'success',
      duration_ms: 2,
      transport: 'stdio',
      scheduled: false,
    });
  });

  it('does not let an injected telemetry client break an operation', () => {
    expect(() =>
      captureOperation(
        {
          capture: () => {
            throw new Error('analytics unavailable');
          },
          shutdown: async () => undefined,
        },
        { productSurface: 'rest', operation: 'getStatus', outcome: 'success', durationMs: 1 },
      ),
    ).not.toThrow();
  });

  it('uses the ID published by another process during concurrent initialization', () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
    const file = path.join(dataDir, 'telemetry.id');
    const firstCandidate = path.join(dataDir, 'first.tmp');
    const secondCandidate = path.join(dataDir, 'second.tmp');
    const firstId = '1'.repeat(32);
    const secondId = '2'.repeat(32);
    writeFileSync(firstCandidate, `${firstId}\n`, { mode: 0o600 });
    writeFileSync(secondCandidate, `${secondId}\n`, { mode: 0o600 });

    expect(publishTelemetryId(file, firstCandidate, firstId)).toBe(firstId);
    expect(publishTelemetryId(file, secondCandidate, secondId)).toBe(firstId);
    expect(readFileSync(file, 'utf8').trim()).toBe(firstId);
  });

  it('uses a stable anonymous installation id and common package properties', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
    const capture = vi.fn();
    const shutdown = vi.fn().mockResolvedValue(undefined);
    const telemetry = createTelemetry({
      dataDir,
      env: {},
      client: { capture, shutdown },
    });

    telemetry.capture('mcp tool called', {
      tool: 'search_emails',
      $process_person_profile: true,
      platform: 'overridden',
      deployment_type: 'cloud',
    });
    await telemetry.shutdown();

    const telemetryId = readFileSync(path.join(dataDir, 'telemetry.id'), 'utf8').trim();
    expect(telemetryId).toMatch(/^[a-f0-9]{32}$/);
    expect(capture).toHaveBeenCalledWith({
      distinctId: telemetryId,
      event: 'mcp tool called',
      disableGeoip: true,
      properties: expect.objectContaining({
        $process_person_profile: false,
        deployment_type: 'self_hosted',
        fluxmail_version: expect.any(String),
        node_version: process.versions.node,
        platform: process.platform,
        arch: process.arch,
        tool: 'search_emails',
      }),
    });
    expect(shutdown).toHaveBeenCalledOnce();
  });

  it.each([
    [{ FLUXMAIL_TELEMETRY: '0' }, true],
    [{ FLUXMAIL_TELEMETRY: 'false' }, true],
    [{ DO_NOT_TRACK: '1' }, true],
    [{ DO_NOT_TRACK: 'true' }, true],
    [{ DO_NOT_TRACK: 'no' }, false],
    [{ DO_NOT_TRACK: 'off' }, false],
    [{ FLUXMAIL_TELEMETRY: '1' }, false],
    [{}, false],
  ] as const)('reads opt-out settings from the environment', (env, expected) => {
    expect(telemetryDisabled(env)).toBe(expected);
  });

  it('separates explicit preferences from test-environment suppression', () => {
    expect(telemetryOptedOut({ NODE_ENV: 'test' })).toBe(false);
    expect(telemetryDisabled({ NODE_ENV: 'test' })).toBe(true);
  });

  it('keeps an opt-out when configuration sources disagree', () => {
    expect(telemetryDisabledInAnyEnvironment({ FLUXMAIL_TELEMETRY: '0' }, { FLUXMAIL_TELEMETRY: '1' })).toBe(true);
    expect(telemetryDisabledInAnyEnvironment({ DO_NOT_TRACK: '1' }, { DO_NOT_TRACK: '0' })).toBe(true);
    expect(telemetryDisabledInAnyEnvironment({ FLUXMAIL_TELEMETRY: '1' }, { DO_NOT_TRACK: '0' })).toBe(false);
  });

  it('does not initialize a client after opt-out', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
    const capture = vi.fn();
    const shutdown = vi.fn().mockResolvedValue(undefined);
    const telemetry = createTelemetry({
      dataDir,
      env: { FLUXMAIL_TELEMETRY: '0' },
      client: { capture, shutdown },
    });

    telemetry.capture('cli command used', { command: 'status' });
    await telemetry.shutdown();

    expect(capture).not.toHaveBeenCalled();
    expect(shutdown).not.toHaveBeenCalled();
  });

  it('starts an existing telemetry instance after the installation is re-enabled', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
    const capture = vi.fn();
    const shutdown = vi.fn().mockResolvedValue(undefined);
    const telemetry = createTelemetry({
      dataDir,
      env: {},
      client: { capture, shutdown },
    });

    setTelemetryEnabled(dataDir, false);
    telemetry.capture('mcp tool called');
    expect(capture).not.toHaveBeenCalled();

    setTelemetryEnabled(dataDir, true);
    telemetry.capture('mcp tool called');
    await telemetry.shutdown();

    expect(capture).toHaveBeenCalledOnce();
    expect(shutdown).toHaveBeenCalledWith(1_000);
  });

  it('batches events until shutdown', async () => {
    let requests = 0;
    const endpoint = createServer((request, response) => {
      request.resume();
      request.once('end', () => {
        requests += 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
      });
    });
    await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
    const address = endpoint.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP test server');

    try {
      const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
      const telemetry = createTelemetry({
        dataDir,
        env: { FLUXMAIL_POSTHOG_HOST: `http://127.0.0.1:${address.port}` },
      });

      telemetry.capture('mcp tool called', { tool: 'search_emails' });
      telemetry.capture('mcp tool called', { tool: 'get_email' });
      expect(requests).toBe(0);

      await telemetry.shutdown();
      expect(requests).toBe(1);
    } finally {
      await new Promise<void>((resolve, reject) => {
        endpoint.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('flushes queued events when a stdio stream ends', async () => {
    let requests = 0;
    const endpoint = createServer((request, response) => {
      request.resume();
      request.once('end', () => {
        requests += 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
      });
    });
    await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
    const address = endpoint.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP test server');

    try {
      const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
      const telemetry = createTelemetry({
        dataDir,
        env: { FLUXMAIL_POSTHOG_HOST: `http://127.0.0.1:${address.port}` },
      });
      const stdin = new PassThrough();
      installTelemetryStreamEndHandler(stdin, () => telemetry.shutdown());

      telemetry.capture('mcp tool called', { tool: 'search_emails' });
      stdin.resume();
      stdin.end();

      await vi.waitFor(() => expect(requests).toBe(1));
    } finally {
      await new Promise<void>((resolve, reject) => {
        endpoint.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('waits for an active MCP call before flushing on stdio EOF', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
    const capture = vi.fn();
    const shutdown = vi.fn().mockResolvedValue(undefined);
    const telemetry = createTelemetry({ dataDir, env: {}, client: { capture, shutdown } });
    const stdin = new PassThrough();
    installTelemetryStreamEndHandler(stdin, () => telemetry.shutdown());

    const finishActivity = telemetry.beginActivity!();
    stdin.resume();
    stdin.end();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(shutdown).not.toHaveBeenCalled();
    telemetry.capture('mcp tool called', { tool: 'get_email' });
    finishActivity();

    await vi.waitFor(() => expect(shutdown).toHaveBeenCalledOnce());
    expect(capture).toHaveBeenCalledOnce();
  });

  it('bounds shutdown when the analytics endpoint does not respond', async () => {
    const endpoint = createServer();
    await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
    const address = endpoint.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP test server');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
      const telemetry = createTelemetry({
        dataDir,
        env: { FLUXMAIL_POSTHOG_HOST: `http://127.0.0.1:${address.port}` },
      });
      const startedAt = performance.now();

      telemetry.capture('cli command used', { command: 'status' });
      await telemetry.shutdown();

      expect(performance.now() - startedAt).toBeLessThan(2_000);
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
      endpoint.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        endpoint.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it('stops an existing client when the installation opts out', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
    const capture = vi.fn();
    const shutdown = vi.fn().mockResolvedValue(undefined);
    const telemetry = createTelemetry({
      dataDir,
      env: {},
      client: { capture, shutdown },
    });

    telemetry.capture('mcp tool called');
    setTelemetryEnabled(dataDir, false);
    telemetry.capture('mcp tool called');
    await telemetry.shutdown();

    expect(capture).toHaveBeenCalledOnce();
  });

  it('stores a CLI opt-out that takes precedence over environment settings', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
    const capture = vi.fn();
    const shutdown = vi.fn().mockResolvedValue(undefined);

    setTelemetryEnabled(dataDir, false);
    expect(isTelemetryEnabled(dataDir, { FLUXMAIL_TELEMETRY: '1' })).toBe(false);

    const disabled = createTelemetry({
      dataDir,
      env: { FLUXMAIL_TELEMETRY: '1' },
      client: { capture, shutdown },
    });
    disabled.capture('cli command used');
    await disabled.shutdown();
    expect(capture).not.toHaveBeenCalled();
    expect(existsSync(path.join(dataDir, 'telemetry.id'))).toBe(false);

    setTelemetryEnabled(dataDir, true);
    expect(isTelemetryEnabled(dataDir, {})).toBe(true);
  });

  it('does not read telemetry settings from legacy config.env files', () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-telemetry-'));
    writeFileSync(path.join(dataDir, 'config.env'), 'FLUXMAIL_TELEMETRY=0\n', { mode: 0o600 });

    expect(isTelemetryEnabled(dataDir, { FLUXMAIL_TELEMETRY: '1' })).toBe(true);
  });
});
