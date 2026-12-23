import type { Provider } from './types.js';

export type EmailErrorCode =
  | 'auth_expired'
  | 'rate_limited'
  | 'not_found'
  | 'invalid_request'
  | 'idempotency_conflict'
  | 'provider_unavailable'
  | 'entitlement_exceeded'
  | 'permission_denied'
  | 'unsupported_capability';

export const MAIL_PROVIDERS: readonly Provider[] = ['gmail', 'imap', 'outlook'];

/** Fixed causes for a provider failure. These are safe to report in telemetry. */
export const FAILURE_REASONS = [
  'search_timeout',
  'insufficient_scope',
  'connection_refused',
  'host_not_found',
  'network_unreachable',
  'connection_timeout',
  'connection_reset',
  'tls_mismatch',
  'tls_error',
  'server_no',
  'server_bad',
  'http_error',
  'invalid_response',
  'other',
  'request_timeout',
  'tls_version',
  'tls_untrusted',
  'message_unreadable',
] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

/** The step of a provider call that failed. */
export const FAILURE_PHASES = [
  'connect',
  'folders',
  'select',
  'search',
  'fetch',
  'smtp',
  'token_refresh',
  'request',
] as const;
export type FailurePhase = (typeof FAILURE_PHASES)[number];

/** Node and TLS error codes that describe a network failure without revealing its target. */
export const FAILURE_IO_CODES = [
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENETDOWN',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_UNSUPPORTED_PROTOCOL',
  'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION',
] as const;

/**
 * IMAP response codes (RFC 5530, plus THROTTLED, which some servers send) that
 * can explain a NO or BAD reply. Each is a fixed word, never the server's text.
 */
export const FAILURE_RESPONSE_CODES = [
  'UNAVAILABLE',
  'AUTHENTICATIONFAILED',
  'AUTHORIZATIONFAILED',
  'EXPIRED',
  'PRIVACYREQUIRED',
  'CONTACTADMIN',
  'NOPERM',
  'INUSE',
  'EXPUNGEISSUED',
  'CORRUPTION',
  'SERVERBUG',
  'CLIENTBUG',
  'CANNOT',
  'LIMIT',
  'OVERQUOTA',
  'ALREADYEXISTS',
  'NONEXISTENT',
  'THROTTLED',
] as const;
export type FailureResponseCode = (typeof FAILURE_RESPONSE_CODES)[number];

/**
 * Structured detail about a provider failure. Every field is an allowlisted
 * value, so it can be reported without the error message.
 */
export interface ProviderFailure {
  provider?: Provider;
  reason?: FailureReason;
  phase?: FailurePhase;
  httpStatus?: number;
  ioCode?: string;
  /** The response code in an IMAP server's NO or BAD reply, or `other` for a code not in the list. */
  responseCode?: FailureResponseCode | 'other';
}

export class EmailError extends Error {
  readonly code: EmailErrorCode;
  /** Machine-readable extras, e.g. { reauthUrl } for auth_expired. */
  readonly data?: Record<string, unknown>;
  /** Diagnostic detail filled in by the provider and the service as the error propagates. */
  failure?: ProviderFailure;

  constructor(code: EmailErrorCode, message: string, data?: Record<string, unknown>, failure?: ProviderFailure) {
    super(message);
    this.name = 'EmailError';
    this.code = code;
    this.data = data;
    if (failure) this.failure = failure;
  }
}

const IO_REASONS: Record<string, FailureReason> = {
  ECONNREFUSED: 'connection_refused',
  ECONNRESET: 'connection_reset',
  ECONNABORTED: 'connection_reset',
  EPIPE: 'connection_reset',
  ETIMEDOUT: 'connection_timeout',
  ENOTFOUND: 'host_not_found',
  EAI_AGAIN: 'host_not_found',
  EHOSTUNREACH: 'network_unreachable',
  EHOSTDOWN: 'network_unreachable',
  ENETUNREACH: 'network_unreachable',
  ENETDOWN: 'network_unreachable',
  ERR_SSL_UNSUPPORTED_PROTOCOL: 'tls_version',
  ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION: 'tls_version',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'tls_untrusted',
  SELF_SIGNED_CERT_IN_CHAIN: 'tls_untrusted',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'tls_untrusted',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'tls_untrusted',
};

/**
 * Classify a network or TLS failure from the error codes on an error and its
 * causes. A `TimeoutError`, such as the one `fetch` throws when an
 * `AbortSignal.timeout` fires, is a request timeout unless the same chain has a
 * recognized code. An `AbortError` is not, because the caller may have
 * cancelled the request. Returns undefined when nothing is recognized.
 */
export function networkFailure(error: unknown): Pick<ProviderFailure, 'reason' | 'ioCode'> | undefined {
  let current: unknown = error;
  let timedOut = false;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    // Nodemailer replaces a socket error's code with ESOCKET and keeps the original in originalCode.
    for (const code of [(current as { code?: unknown }).code, (current as { originalCode?: unknown }).originalCode]) {
      if (typeof code === 'string' && (FAILURE_IO_CODES as readonly string[]).includes(code)) {
        return { reason: IO_REASONS[code] ?? 'tls_error', ioCode: code };
      }
    }
    if ((current as { name?: unknown }).name === 'TimeoutError') timedOut = true;
    current = (current as { cause?: unknown }).cause;
  }
  return timedOut ? { reason: 'request_timeout' } : undefined;
}

/** A provider response is missing data Fluxmail needs. */
export function invalidResponseError(message: string): EmailError {
  return new EmailError('provider_unavailable', message, undefined, { reason: 'invalid_response' });
}

export function isEmailError(err: unknown): err is EmailError {
  return err instanceof EmailError;
}

/**
 * Whether an error proves a send or change was not applied, so the caller may retry or report
 * it as failed. Any other error leaves the outcome uncertain.
 */
export function isDefiniteDeliveryFailure(error: unknown): boolean {
  return (
    isEmailError(error) &&
    [
      'invalid_request',
      'not_found',
      'permission_denied',
      'unsupported_capability',
      'auth_expired',
      'rate_limited',
      'entitlement_exceeded',
    ].includes(error.code)
  );
}

const unsent = new WeakSet<object>();

/**
 * Marks an error as proof that a message was never handed to the mail provider, whatever its code. Mark
 * only failures that can't happen once the provider may have the message: an unmarked failure is reported
 * as uncertain, but a wrong mark could make someone send a delivered message twice.
 */
export function markUnsent<T>(error: T): T {
  if (typeof error === 'object' && error !== null) unsent.add(error);
  return error;
}

/** Whether `markUnsent` marked an error. */
export function wasUnsent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && unsent.has(error);
}

/** Runs the steps that come before a message is handed to the provider, and marks their failures as unsent. */
export async function beforeSending<T>(prepare: () => Promise<T>): Promise<T> {
  try {
    return await prepare();
  } catch (error) {
    throw markUnsent(error);
  }
}

/**
 * Runs the HTTP request that sends a message, and marks failures that happen before the request goes out:
 * renewing the access token, finding the server, or a refused connection. The request must only be repeated
 * after the provider rejected it, so that none of these can follow an attempt that may have been accepted.
 */
export async function sendingRequest<T>(send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (error) {
    const failure = isEmailError(error) ? error.failure : undefined;
    const neverRequested =
      failure?.phase === 'token_refresh' ||
      failure?.reason === 'host_not_found' ||
      failure?.reason === 'connection_refused';
    throw neverRequested ? markUnsent(error) : error;
  }
}
