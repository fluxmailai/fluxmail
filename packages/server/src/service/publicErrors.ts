import { EmailError, FolderNameError, isEmailError, type ProviderFailure } from '@fluxmail/core';

/** Validation produced by Fluxmail from caller input, safe to return to that caller. */
export class ClientInputError extends EmailError {
  // oxlint-disable-next-line no-useless-constructor -- It narrows the codes this error accepts.
  constructor(code: 'invalid_request', message: string, data?: Record<string, unknown>) {
    super(code, message, data);
  }
}

/**
 * A change to messages that the mailbox's folders rule out for every message. Fluxmail writes the message,
 * which names no folder, message or provider response.
 */
export class ModifyRejectionError extends EmailError {
  /** `failure` is the provider failure behind the rejection, kept for telemetry. */
  constructor(code: 'invalid_request' | 'unsupported_capability', message: string, failure?: ProviderFailure) {
    super(code, message, undefined, failure);
  }
}

/** Fixed support-service failures, with no remote response text or transport causes. */
export class FeedbackError extends EmailError {
  // oxlint-disable-next-line no-useless-constructor -- It narrows the codes this error accepts.
  constructor(
    code: 'invalid_request' | 'rate_limited' | 'provider_unavailable' | 'permission_denied',
    message: string,
  ) {
    super(code, message);
  }
}

/** A send from a confirmation card that no longer matches what the user approved. The message is fixed text. */
export class SendConfirmationError extends EmailError {
  constructor(message: string) {
    super('idempotency_conflict', message);
  }
}

/**
 * Why a send was refused over a confirmation card. For a send from the card: the same email was already
 * sent or is scheduled, the message changed after the preview, the card's key expired, or the message could
 * no longer be resolved. For a send made without the card: `repeated`, when a card just sent the same email.
 */
export type CardRefusal = 'sent' | 'scheduled' | 'changed' | 'expired' | 'unresolved' | 'repeated';

const cardRefusals = new WeakMap<object, CardRefusal>();

/** Tags the error a refused card send throws with its reason, for telemetry. */
export function asCardRefusal<E>(error: E, reason: CardRefusal): E {
  if (error && typeof error === 'object' && !cardRefusals.has(error)) cardRefusals.set(error, reason);
  return error;
}

/** The reason a card send was refused, when the error came from that check. */
export function cardRefusal(error: unknown): CardRefusal | undefined {
  return error && typeof error === 'object' ? cardRefusals.get(error) : undefined;
}

/** A capability check failure whose message names the missing capabilities and how to enable them. */
export class MissingCapabilityError extends EmailError {
  constructor(message: string, missingCapabilities: readonly string[]) {
    super('permission_denied', message, { missingCapabilities: [...missingCapabilities] });
  }
}

/** The local data directory has never been set up. The message gives the setup steps. */
export class SetupRequiredError extends EmailError {
  constructor(message: string) {
    super('invalid_request', message);
  }
}

const BYTES_PER_MEGABYTE = 1024 * 1024;

function sizeLabel(bytes: number): string {
  return bytes % BYTES_PER_MEGABYTE === 0 ? `${bytes / BYTES_PER_MEGABYTE} MB` : `${bytes} bytes`;
}

/** An attachment over the configured limit, with the limit in the message so the caller knows why. */
export function attachmentTooLarge(
  surface: 'MCP' | 'the REST API',
  maxBytes: number,
  sizeBytes?: number,
  alternative?: string,
) {
  return new ClientInputError(
    'invalid_request',
    `Attachment is too large to return through ${surface}, which returns attachments up to ${sizeLabel(maxBytes)}.` +
      (alternative ? ` ${alternative}` : ''),
    { ...(sizeBytes !== undefined ? { sizeBytes } : {}), maxBytes },
  );
}

/** Providers report an oversized attachment as a plain EmailError, which publicError would hide. */
export function isAttachmentSizeError(error: unknown): error is EmailError {
  return (
    isEmailError(error) &&
    !(error instanceof ClientInputError) &&
    error.code === 'invalid_request' &&
    typeof error.data?.maxBytes === 'number'
  );
}

const MESSAGES: Record<string, string> = {
  auth_expired: 'The account needs to be connected again.',
  rate_limited: 'The mail provider is rate limiting requests. Try again later.',
  not_found: 'The requested mail item was not found.',
  invalid_request: 'The mail provider rejected these arguments. Check them and any pageToken.',
  idempotency_conflict: 'This idempotency key belongs to a different delivery request.',
  provider_unavailable: 'The mail provider could not complete the request.',
  entitlement_exceeded: 'The current subscription does not allow this operation.',
  permission_denied: 'This credential cannot perform the operation.',
  unsupported_capability: 'The provider does not support this operation.',
  internal: 'The request could not be completed.',
};

const DELIVERY_MESSAGES: Record<string, string> = {
  canceled: 'The scheduled send was canceled.',
  expired:
    "An earlier try didn't send the scheduled message, and it is now a day or more past its time, so Fluxmail stopped trying. The message was not sent.",
  invalid_request: 'The mail provider rejected this message. Check its recipients and attachments.',
  not_found: 'The draft or original message was not found.',
};

/** Explains a failed or uncertain delivery operation from its stored status and error code. */
export function deliveryErrorMessage(status: string, code: string): string {
  if (status === 'uncertain')
    return "Fluxmail can't confirm whether the message was sent. Check Sent before sending again.";
  return DELIVERY_MESSAGES[code] ?? `${MESSAGES[code] ?? MESSAGES.internal!} The message was not sent.`;
}

const REQUEST_TIMEOUT_MESSAGE = 'The mail provider took too long to respond.';
const UNTRUSTED_CERTIFICATE_MESSAGE =
  "The mail server's certificate isn't trusted. See https://fluxmail.ai/docs/troubleshooting#the-mail-servers-certificate-isnt-trusted.";

/**
 * Every new connection fails until whoever runs the server renews the certificate. A wrong
 * clock or a network proxy would make every server's certificate look expired instead.
 */
const EXPIRED_CERTIFICATE_MESSAGE =
  "The mail server's certificate has expired, so Fluxmail can't connect to it. " +
  "Retrying won't help until whoever runs the server renews it. " +
  "If every mail server shows this error, check the computer's date and time and any network proxy.";

const MESSAGE_UNREADABLE_MESSAGE =
  "Fluxmail can't read this message because the mail server's reply for it is invalid. Trying again won't help. " +
  "Open the message in the mail provider's own app instead.";
const DRAFT_UNREADABLE_MESSAGE =
  "The draft was saved, but Fluxmail can't read it back because the mail server's reply for it is invalid. " +
  "Don't save it again. Open the draft in the mail provider's own app instead.";

function isSearchTimeout(error: unknown): error is EmailError {
  return isEmailError(error) && error.failure?.reason === 'search_timeout';
}

/** The mail server's replies for one message can't be parsed, so every retry fails the same way. */
function isMessageUnreadable(error: unknown): error is EmailError {
  return isEmailError(error) && error.code === 'provider_unavailable' && error.failure?.reason === 'message_unreadable';
}

function safeMessage(error: unknown, code: string): string {
  if (
    error instanceof ClientInputError ||
    error instanceof MissingCapabilityError ||
    error instanceof FeedbackError ||
    error instanceof SetupRequiredError ||
    error instanceof SendConfirmationError ||
    error instanceof ModifyRejectionError ||
    error instanceof FolderNameError
  )
    return error.message;
  if (code === 'provider_unavailable' && isEmailError(error) && error.failure?.reason === 'request_timeout') {
    return REQUEST_TIMEOUT_MESSAGE;
  }
  if (code === 'provider_unavailable' && isEmailError(error) && error.failure?.reason === 'tls_untrusted') {
    return UNTRUSTED_CERTIFICATE_MESSAGE;
  }
  // Gmail and Outlook renew their own certificates, so an expired one there is the computer's clock or a proxy.
  if (
    code === 'provider_unavailable' &&
    isEmailError(error) &&
    error.failure?.provider === 'imap' &&
    error.failure.ioCode === 'CERT_HAS_EXPIRED'
  ) {
    return EXPIRED_CERTIFICATE_MESSAGE;
  }
  if (isSearchTimeout(error)) return error.message;
  if (isMessageUnreadable(error))
    return error.data?.draftSaved === true ? DRAFT_UNREADABLE_MESSAGE : MESSAGE_UNREADABLE_MESSAGE;
  return MESSAGES[code] ?? MESSAGES.internal!;
}

export function publicError(
  error: unknown,
  requestId: string,
): {
  code: string;
  message: string;
  requestId: string;
  data?: Record<string, unknown>;
} {
  const code = isEmailError(error) ? error.code : 'internal';
  const retryAfterMs = isEmailError(error) ? error.data?.retryAfterMs : undefined;
  const unsupportedSearchOptions = isEmailError(error) ? error.data?.unsupportedSearchOptions : undefined;
  const diagnostics = error instanceof ClientInputError ? error.data?.diagnostics : undefined;
  const missingCapabilities = error instanceof MissingCapabilityError ? error.data?.missingCapabilities : undefined;
  const data = {
    ...(missingCapabilities !== undefined ? { missingCapabilities } : {}),
    ...(diagnostics !== undefined ? { diagnostics } : {}),
    ...(typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? { retryAfterMs } : {}),
    ...(Array.isArray(unsupportedSearchOptions) ? { unsupportedSearchOptions } : {}),
    ...(isSearchTimeout(error) ? { reason: 'search_timeout', exhausted: false } : {}),
    ...(isMessageUnreadable(error) ? { reason: 'message_unreadable' } : {}),
  };
  return {
    code,
    message: safeMessage(error, code),
    requestId,
    ...(Object.keys(data).length ? { data } : {}),
  };
}

/**
 * Where move_folder puts a folder: the parent folder it names, or null for the top level. A request names one
 * or the other, so leaving the destination out can't move a folder to the top level by accident.
 */
export function folderDestination(
  parent: string | null | undefined,
  topLevel: boolean | null | undefined,
): string | null {
  if (parent != null && topLevel) {
    throw new ClientInputError('invalid_request', 'Give either parent or topLevel: true, not both.');
  }
  if (parent != null) return parent;
  if (topLevel) return null;
  throw new ClientInputError(
    'invalid_request',
    'Give the destination folder as parent, or topLevel: true to move the folder to the top level.',
  );
}
