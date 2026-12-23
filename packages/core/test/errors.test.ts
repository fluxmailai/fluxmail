import { describe, expect, it } from 'vitest';
import {
  beforeSending,
  EmailError,
  isDefiniteDeliveryFailure,
  networkFailure,
  sendingRequest,
  wasUnsent,
} from '../src/errors.js';

describe('networkFailure', () => {
  it.each([
    ['ECONNREFUSED', 'connection_refused'],
    ['ENOTFOUND', 'host_not_found'],
    ['ETIMEDOUT', 'connection_timeout'],
    ['EPIPE', 'connection_reset'],
    ['ENETUNREACH', 'network_unreachable'],
    ['CERT_HAS_EXPIRED', 'tls_error'],
    ['ERR_SSL_UNSUPPORTED_PROTOCOL', 'tls_version'],
    ['ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION', 'tls_version'],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', 'tls_untrusted'],
    ['SELF_SIGNED_CERT_IN_CHAIN', 'tls_untrusted'],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'tls_untrusted'],
    ['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'tls_untrusted'],
  ])('classifies %s', (code, reason) => {
    expect(networkFailure(Object.assign(new Error('private host'), { code }))).toEqual({ reason, ioCode: code });
  });

  it('reads the TLS code that Nodemailer moves to originalCode', () => {
    const error = Object.assign(new Error('self-signed certificate'), {
      code: 'ESOCKET',
      originalCode: 'DEPTH_ZERO_SELF_SIGNED_CERT',
    });
    expect(networkFailure(error)).toEqual({ reason: 'tls_untrusted', ioCode: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  });

  it('finds a code on a wrapped cause', () => {
    const error = new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ECONNRESET' }) });
    expect(networkFailure(error)).toEqual({ reason: 'connection_reset', ioCode: 'ECONNRESET' });
  });

  it('ignores codes that are not on the allowlist', () => {
    expect(networkFailure(Object.assign(new Error('x'), { code: 'EPRIVATE' }))).toBeUndefined();
    expect(networkFailure('ECONNREFUSED')).toBeUndefined();
  });

  it('classifies a fetch timeout', () => {
    const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    expect(networkFailure(timeout)).toEqual({ reason: 'request_timeout' });
    expect(networkFailure(new Error('request failed', { cause: timeout }))).toEqual({ reason: 'request_timeout' });
  });

  it('prefers a network code over a timeout on the same chain', () => {
    const error = new DOMException('timed out', 'TimeoutError') as DOMException & { cause?: unknown };
    error.cause = Object.assign(new Error('x'), { code: 'ECONNRESET' });
    expect(networkFailure(error)).toEqual({ reason: 'connection_reset', ioCode: 'ECONNRESET' });
  });

  it('does not treat a cancelled request as a timeout', () => {
    expect(networkFailure(new DOMException('This operation was aborted', 'AbortError'))).toBeUndefined();
  });
});

describe('isDefiniteDeliveryFailure', () => {
  it('treats rejected requests as definite and provider failures as uncertain', () => {
    expect(isDefiniteDeliveryFailure(new EmailError('rate_limited', 'x'))).toBe(true);
    expect(isDefiniteDeliveryFailure(new EmailError('provider_unavailable', 'x'))).toBe(false);
    expect(isDefiniteDeliveryFailure(new Error('socket closed'))).toBe(false);
  });
});

describe('unsent messages', () => {
  const failed = (run: Promise<unknown>) => run.catch((error: unknown) => error);

  it('marks a failure before sending, and keeps the error itself', async () => {
    const cause = new EmailError('provider_unavailable', 'x');
    const error = await failed(beforeSending(() => Promise.reject(cause)));
    expect(error).toBe(cause);
    expect(wasUnsent(error)).toBe(true);
    expect(wasUnsent(new EmailError('provider_unavailable', 'x'))).toBe(false);
    await expect(beforeSending(async () => 'ready')).resolves.toBe('ready');
  });

  it.each([
    [{ phase: 'token_refresh', reason: 'connection_reset' }, true],
    [{ phase: 'request', reason: 'host_not_found' }, true],
    [{ phase: 'request', reason: 'connection_refused' }, true],
    [{ phase: 'request', reason: 'connection_reset' }, false],
    [{ phase: 'request', reason: 'connection_timeout' }, false],
    [{ phase: 'request', reason: 'network_unreachable' }, false],
    [{ phase: 'request', reason: 'http_error', httpStatus: 503 }, false],
    [undefined, false],
  ] as const)('reads a sending request that failed with %o as unsent: %s', async (failure, unsent) => {
    const error = await failed(
      sendingRequest(() => Promise.reject(new EmailError('provider_unavailable', 'x', undefined, failure))),
    );
    expect(wasUnsent(error)).toBe(unsent);
  });

  it('leaves an unrecognized error from a sending request unmarked', async () => {
    expect(wasUnsent(await failed(sendingRequest(() => Promise.reject(new Error('socket closed')))))).toBe(false);
    expect(wasUnsent(undefined)).toBe(false);
  });
});
