import {
  assertSearchCapabilities,
  buildForwardBody,
  buildReplyBody,
  isValidTimeZone,
  quotedImages,
  computeReplyRecipients,
  EmailError,
  formatAddressList,
  forwardSubject,
  isEmailError,
  normalizeEmailQuery,
  parseSingleAddress,
  replySubject,
  selectReplySender,
  beforeSending,
  type Account,
  type AttachmentInput,
  type AttachmentSource,
  type AttachmentStream,
  bufferStream,
  isAttachmentReference,
  type AttachmentMeta,
  type DraftInput,
  type EmailAddress,
  type EmailQuery,
  type Folder,
  type RenamedFolder,
  type GetMessageOpts,
  type Label,
  type Message,
  type MessageBody,
  type Provider,
  type MessageSearchPage,
  type ModifyAction,
  type PageOpts,
  type PortableEmailQuery,
  type SendResult,
  type SendAsIdentity,
  type Thread,
} from '@fluxmail/core';
import { createHmac, randomBytes } from 'node:crypto';
import {
  isSendConfirmationKey,
  issueSendConfirmationKey,
  readSendConfirmationKey,
  repeatsCardSend,
  SEND_CONFIRMATION_REPEAT_MESSAGE,
  SEND_CONFIRMATION_REPEAT_WINDOW_MS,
  sendConfirmationContentHash,
  sendConfirmationKeyContentHash,
  sendConfirmationMatchHash,
} from '@fluxmail/core/mcp';
import { INVALID_SEARCH_PAGE_TOKEN_MESSAGE, SearchCursorCodec } from '@fluxmail/core/search-cursor';
import type { AccountRegistry } from '../accounts/registry.js';
import { assertWithinQuota, checkLicenseState, type Entitlements } from '../licensing/entitlements.js';
import type { FluxmailDb } from '../storage/db.js';
import { SqliteImapStateStore } from '../storage/imapState.js';
import { listMembers } from '../storage/members.js';
import type { Principal } from '../auth.js';
import { canAccessAccount, canAdminister, canSeeAccountMetadata } from '../authorization.js';
import { hasCapability } from '../permissions.js';
import {
  cancelScheduledSend,
  countPending,
  createScheduledSend,
  findActiveByDraft,
  findPendingByDraft,
  getScheduledSend,
  listScheduledSends,
  markSent,
  updateActiveSummary,
  type ScheduledSendRow,
  type ScheduledSendStatus,
} from '../storage/scheduledSends.js';
import {
  DeliveryCoordinator,
  deliveryFailure,
  isDefiniteDeliveryFailure,
  refuseBeforeSend,
  wasRefusedBeforeSend,
  type DeliveryOperation,
} from './deliveryCoordinator.js';
import {
  asCardRefusal,
  ClientInputError,
  isAttachmentSizeError,
  MissingCapabilityError,
  SendConfirmationError,
} from './publicErrors.js';
import { rejectForFolders, rejectTrashedSource } from './modifyRejections.js';
import { logFailure, type Logger } from '../logging.js';
import { noteOperationProvider, noteSearchPage } from '../operationTiming.js';
import { tagInvalidRequest } from '../telemetry.js';
import { DEFAULT_MAX_ATTACHMENT_BYTES } from '../config.js';
import { listConfiguredSendAs, replaceConfiguredSendAs, type ConfiguredSendAsInput } from '../storage/sendAs.js';

export interface SendInput extends Omit<DraftInput, 'attachments'> {
  /** Attachment content, or references to attachments in the same mailbox that the service copies in. */
  attachments?: AttachmentSource[];
  /** With replyToMessageId: compute recipients from the original (reply-all semantics). */
  replyAll?: boolean;
  /** With replyToMessageId: IANA time zone for the quoted message's date, overriding the configured one. */
  timeZone?: string;
  /** With replyToMessageId: false leaves the original message out of the reply. */
  quoteOriginal?: boolean;
}

/** The parts of a resolved message a delivery's match digest covers. */
type MatchedMessage = Pick<DraftInput, 'to' | 'cc' | 'bcc' | 'subject'>;

/** A message resolved for sending: a saved draft as it is stored, or new content with everything filled in. */
type ResolvedMessage = { saved: Message } | { draft: DraftInput; subject: string };

/**
 * Called with a send's resolved message before it goes out or is saved to send later. `contentHash` is the
 * hash a card gives it, left out for a forward. `sendAt` is a schedule's time.
 */
type OnResolved = (message: MatchedMessage, contentHash?: () => string, sendAt?: number) => void;

/** A sent message, and the message it replied to or forwarded, which is marked once the send is recorded. */
interface SentMessage {
  result: SendResult;
  original?: { id: string; action: 'reply' | 'forward' };
}

/** What a schedule sends: new content, an existing draft, or a forward of another message. */
export type ScheduleInput = SendInput | { draftId: string } | { forward: ForwardInput };

export interface ForwardInput {
  messageId: string;
  to: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  /** Optional note placed above the forwarded content. */
  comment?: string;
  includeAttachments?: boolean;
  from?: string;
}

export interface ServiceStatus {
  accounts: Array<
    Pick<Account, 'id' | 'provider' | 'email' | 'status' | 'ownerMemberId'> & {
      error?: { code: string; message: string };
      warnings?: string[];
    }
  >;
  /** Instance-wide fields are only returned to administrators. */
  members?: { count: number };
  entitlements?: Entitlements;
  /** Renewal warning while the license is in grace or has lapsed. */
  licenseWarning?: string;
  providersAvailable: string[];
  /** IANA time zone for the date above the quoted message in replies. */
  timeZone: string;
  scheduled: { pending: number; nextSendAt?: string };
}

export interface ScheduledSendInfo {
  scheduleId: string;
  operationId?: string;
  accountId: string;
  draftId: string;
  /** ISO 8601 UTC. */
  sendAt: string;
  status: ScheduledSendStatus;
  attempts: number;
  subject?: string;
  to?: string;
  lastError?: string;
  sentMessageId?: string;
  sentThreadId?: string;
}

export interface BatchSearchAccount {
  accountId: string;
  pageToken?: string;
}

export interface BatchSearchInput {
  accounts: BatchSearchAccount[];
  query: PortableEmailQuery;
  pageSize?: number;
  includeSnippet?: boolean;
  includeSearchContext?: boolean;
}

export interface BatchSearchError {
  code: string;
  message: string;
  data?: Record<string, unknown>;
  exhausted: false;
}

export interface BatchSearchGroup {
  accountId: string;
  page?: MessageSearchPage;
  error?: BatchSearchError;
}

export interface BatchSearchResult {
  groups: BatchSearchGroup[];
  exhausted: boolean;
}

const BATCH_REJECTIONS_TO_RETRY = new Set(['invalid_request', 'not_found', 'unsupported_capability']);

export interface ModifyResult {
  action: ModifyAction;
  succeededIds: string[];
  failed: Array<{ messageId: string; code: string }>;
  uncertainIds: string[];
}

export interface SendPreview {
  accountId: string;
  from: string;
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
  subject: string;
  attachments: Array<{ filename: string; mimeType: string; sizeBytes: number }>;
  bodyTextChars: number;
  bodyHtmlChars: number;
}

const SCHEDULE_GRACE_MS = 60_000;
/** How long a preview waits for the sender's display name before showing the address alone. */
export const SENDER_NAME_TIMEOUT_MS = 2_000;
const SCHEDULE_MAX_HORIZON_MS = 365 * 24 * 3_600_000;
const SEARCH_SOFT_BUDGET_MS = 15_000;
export const SEARCH_HARD_DEADLINE_MS = 30_000;
const THREAD_SEARCH_BUDGET_MS = 25_000;
const BATCH_SEARCH_CONCURRENCY = 3;
const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_ATTACHMENTS = 20;

function bodyBytes(body: MessageBody): number {
  return Buffer.byteLength(body.text ?? '', 'utf8') + Buffer.byteLength(body.html ?? '', 'utf8');
}

function searchTimeoutError(provider?: Provider): EmailError {
  return new EmailError(
    'provider_unavailable',
    'The search took too long. Try a narrower search, such as a date range or one folder.',
    { reason: 'search_timeout', exhausted: false },
    { ...(provider ? { provider } : {}), phase: 'search', reason: 'search_timeout' },
  );
}

const batchErrorCauses = new WeakMap<BatchSearchError, unknown>();

/** The error behind the first failed batch group, for telemetry. It is never part of the response. */
export function batchFailureCause(groups: BatchSearchGroup[]): unknown {
  const failed = groups.find((group) => group.error)?.error;
  return failed ? batchErrorCauses.get(failed) : undefined;
}

const modifyFailureCauses = new WeakMap<ModifyResult, unknown>();

/**
 * The telemetry error code and cause for a modify result with failed or uncertain messages.
 * Messages the provider rejected with one shared code report that code. Uncertain changes
 * and mixed rejections report `account_failure`. The cause is never part of the response.
 */
export function modifyFailure(result: ModifyResult): { errorCode: string; cause: unknown } | undefined {
  if (!result.failed.length && !result.uncertainIds.length) return undefined;
  const codes = new Set(result.failed.map(({ code }) => code));
  return {
    errorCode: !result.uncertainIds.length && codes.size === 1 ? result.failed[0]!.code : 'account_failure',
    cause: modifyFailureCauses.get(result),
  };
}

function batchError(error: unknown): BatchSearchError {
  const result = batchErrorResult(error);
  batchErrorCauses.set(result, error);
  return result;
}

function batchErrorResult(error: unknown): BatchSearchError {
  if (isEmailError(error)) {
    return {
      code: error.code,
      message: error.message,
      ...(error.data ? { data: error.data } : {}),
      exhausted: false,
    };
  }
  return {
    code: 'provider_unavailable',
    message: 'The email provider could not complete the search.',
    exhausted: false,
  };
}

/** Parse and validate a sendAt timestamp; returns epoch ms. */
export function resolveSendAt(sendAtIso: string, now = Date.now()): number {
  // Require an ISO 8601 shape: Date.parse alone is lenient enough to accept junk.
  const sendAt = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(sendAtIso) ? Date.parse(sendAtIso) : NaN;
  if (Number.isNaN(sendAt)) {
    throw new ClientInputError('invalid_request', `Could not parse sendAt: "${sendAtIso}" (expected ISO 8601)`);
  }
  if (sendAt < now - SCHEDULE_GRACE_MS) {
    throw new ClientInputError('invalid_request', 'sendAt is in the past; leave it out to send now');
  }
  if (sendAt > now + SCHEDULE_MAX_HORIZON_MS) {
    throw new ClientInputError('invalid_request', 'sendAt is more than a year away');
  }
  return sendAt;
}

function toScheduledInfo(row: ScheduledSendRow): ScheduledSendInfo {
  return {
    scheduleId: row.id,
    accountId: row.accountId,
    draftId: row.draftId,
    sendAt: new Date(row.sendAt).toISOString(),
    status: row.status,
    attempts: row.attempts,
    ...(row.subject !== null ? { subject: row.subject } : {}),
    ...(row.toRecipients !== null ? { to: row.toRecipients } : {}),
    ...(row.lastError !== null ? { lastError: row.lastError } : {}),
    ...(row.sentMessageId !== null ? { sentMessageId: row.sentMessageId } : {}),
    ...(row.sentThreadId !== null ? { sentThreadId: row.sentThreadId } : {}),
  };
}

/** How a draft change was requested. */
export interface DraftChangeOptions {
  /** Whether the caller may send mail. Defaults to the principal's permissions, or true without one. */
  canSend?: boolean;
}

/** What a schedule row records about its draft. */
type ScheduledDraft = Pick<Message, 'draftId'> & Partial<Pick<Message, 'subject' | 'to'>>;

/**
 * Saves a message to send later as a draft. A mail server can stop answering after it saved the draft, while the
 * provider reads the draft back. The schedule needs only the draft's ID, and the scheduler reads the draft when it
 * sends it, so that draft is scheduled instead of failing and leaving it unscheduled. A draft whose reply can't be
 * parsed would fail again when it is sent, so that error stands.
 */
async function scheduledDraft(
  p: Pick<ReturnType<AccountRegistry['getProvider']>, 'createDraft'>,
  draft: DraftInput,
  subject: string | undefined,
): Promise<ScheduledDraft> {
  try {
    return await p.createDraft(draft);
  } catch (error) {
    const draftId = isEmailError(error) && error.data?.draftSaved === true ? error.data.draftId : undefined;
    if (
      typeof draftId !== 'string' ||
      !isEmailError(error) ||
      error.code !== 'provider_unavailable' ||
      error.failure?.reason === 'message_unreadable'
    )
      throw error;
    return { draftId, ...(subject !== undefined ? { subject } : {}), ...(draft.to ? { to: draft.to } : {}) };
  }
}

/**
 * All business logic lives here: account routing, reply/forward computation,
 * entitlement enforcement, auth-failure bookkeeping. MCP tools (and the future
 * REST API / CLI) are thin wrappers over this service.
 */
export class EmailService {
  /** Wired to SendScheduler.wake() in long-lived processes; a no-op for one-shot CLI commands. */
  onScheduleChanged: () => void = () => {};

  private readonly cursorSecret: Buffer;
  private readonly cursorCodec: SearchCursorCodec;

  constructor(
    private readonly registry: AccountRegistry,
    private readonly db: FluxmailDb,
    private readonly principal?: Principal,
    cursorSecret?: Buffer,
    private readonly maxAttachmentBytes = DEFAULT_MAX_ATTACHMENT_BYTES,
    /** IANA time zone for dates written into mail, such as quoted-reply lines. Defaults to UTC. */
    private readonly timeZone?: string,
    private readonly logger?: Logger,
  ) {
    this.cursorSecret = cursorSecret ?? randomBytes(32);
    this.cursorCodec = new SearchCursorCodec(this.cursorSecret, {
      invalidCursor: () =>
        tagInvalidRequest(new ClientInputError('invalid_request', INVALID_SEARCH_PAGE_TOKEN_MESSAGE), 'page_token'),
    });
  }

  /**
   * A view restricted to a member's mailbox grants and optional connection
   * allowlist. Internal background workers use the default service instead.
   */
  withPrincipal(principal: Principal): EmailService {
    const scoped = new EmailService(
      this.registry,
      this.db,
      principal,
      this.cursorSecret,
      this.maxAttachmentBytes,
      this.timeZone,
      this.logger,
    );
    scoped.onScheduleChanged = () => this.onScheduleChanged();
    return scoped;
  }

  /** Internal background work only. HTTP, MCP, and CLI requests always use withPrincipal(). */
  private isInternal(): boolean {
    return this.principal === undefined;
  }

  private canAccess(account: Account): boolean {
    return this.principal ? canAccessAccount(this.principal, account) : true;
  }

  private accessibleAccounts(): Account[] {
    const all = this.registry.listAccounts();
    return all.filter((a) => this.canAccess(a));
  }

  private metadataAccounts(): Account[] {
    return this.principal
      ? this.registry.listAccounts().filter((account) => canSeeAccountMetadata(this.principal!, account))
      : this.registry.listAccounts();
  }

  /**
   * Resolve an account id within the current scope. A member connection defaults
   * to its sole accessible mailbox and can never reach another member's mailbox;
   * inaccessible ids surface as not_found so a key cannot probe for their existence.
   */
  private resolveScopedAccountId(accountId?: string): string {
    if (accountId !== undefined) {
      const account = this.registry.getAccount(accountId);
      if (!this.canAccess(account)) {
        throw new EmailError('not_found', `No account with id "${accountId}"`);
      }
      return account.id;
    }
    if (this.isInternal()) return this.registry.resolveAccountId();
    const accessible = this.accessibleAccounts();
    if (accessible.length === 0) {
      throw tagInvalidRequest(
        new ClientInputError('invalid_request', 'No email accounts are available for this member.'),
        'no_accounts',
      );
    }
    if (accessible.length > 1) {
      throw tagInvalidRequest(
        new ClientInputError(
          'invalid_request',
          `Multiple accounts are available; specify accountId. Available: ${accessible
            .map((a) => `${a.id} (${a.email})`)
            .join(', ')}`,
        ),
        'account_required',
      );
    }
    return accessible[0]!.id;
  }

  /** Verify mailbox access without making a provider call. */
  assertAccountAccess(accountId: string): void {
    this.resolveScopedAccountId(accountId);
  }

  /** Route a call to the right provider, recording auth failures on the account. */
  private async withProvider<T>(
    accountId: string | undefined,
    fn: (provider: ReturnType<AccountRegistry['getProvider']>, resolvedId: string, account: Account) => Promise<T>,
  ): Promise<T> {
    const resolvedId = this.resolveScopedAccountId(accountId);
    const account = this.registry.getAccount(resolvedId);
    if (account.status === 'disabled') {
      throw tagInvalidRequest(
        new ClientInputError('invalid_request', `Account ${resolvedId} is disabled`),
        'account_disabled',
      );
    }
    noteOperationProvider(account.provider);
    try {
      const provider = await beforeSending(async () => this.registry.getProvider(resolvedId));
      const result = await fn(provider, resolvedId, account);
      if (account.status === 'auth_error') this.registry.markStatus(resolvedId, 'active');
      return result;
    } catch (err) {
      if (isEmailError(err)) err.failure = { provider: account.provider, ...err.failure };
      if (isEmailError(err) && err.code === 'auth_expired') {
        this.registry.markStatus(resolvedId, 'auth_error');
      }
      throw err;
    }
  }

  listAccounts(): Account[] {
    return this.metadataAccounts();
  }

  async status(): Promise<ServiceStatus> {
    const accessibleAccounts = this.accessibleAccounts();
    const errors = new Map<string, { code: string; message: string }>();
    const warnings = new Map<string, string[]>();
    await Promise.all(
      accessibleAccounts
        .filter((account) => account.status !== 'disabled')
        .map(async (account) => {
          try {
            await this.registry.getProvider(account.id).testConnection();
            const provider = this.registry.getProvider(account.id) as ReturnType<AccountRegistry['getProvider']> & {
              getFolderWarnings?: () => Promise<Array<{ message: string }>>;
            };
            if (provider.getFolderWarnings) {
              const folderWarnings = await provider.getFolderWarnings();
              if (folderWarnings.length)
                warnings.set(
                  account.id,
                  folderWarnings.map((warning) => warning.message),
                );
            }
            if (account.status === 'auth_error') this.registry.markStatus(account.id, 'active');
          } catch (err) {
            if (isEmailError(err) && err.code === 'auth_expired') {
              this.registry.markStatus(account.id, 'auth_error');
            }
            errors.set(
              account.id,
              isEmailError(err)
                ? { code: err.code, message: err.message }
                : { code: 'internal', message: err instanceof Error ? err.message : String(err) },
            );
          }
        }),
    );

    const canReadMembers = this.principal === undefined || canAdminister(this.principal, 'admin.members');
    const canReadLicense = this.principal === undefined || canAdminister(this.principal, 'admin.license');
    const license = canReadLicense ? checkLicenseState(this.db) : undefined;
    return {
      // Re-read so statuses reflect any markStatus writes from the live checks above.
      accounts: this.metadataAccounts().map(({ id, provider, email, status, ownerMemberId }) => ({
        id,
        provider,
        email,
        status,
        ownerMemberId,
        ...(errors.has(id) ? { error: errors.get(id)! } : {}),
        ...(warnings.has(id) ? { warnings: warnings.get(id)! } : {}),
      })),
      ...(canReadMembers ? { members: { count: listMembers(this.db).length } } : {}),
      ...(license
        ? {
            entitlements: license.entitlements,
            ...(license.warning ? { licenseWarning: license.warning } : {}),
          }
        : {}),
      providersAvailable: ['gmail', 'outlook', 'imap'],
      timeZone: this.timeZone ?? 'UTC',
      scheduled: this.scheduledStatus(),
    };
  }

  /**
   * Gate for MCP tool calls: throws once the instance is over the entitled
   * caps, after a lapse or once a cap reduction's grace period ends; returns a
   * warning to attach to results while a grace period runs or after a lapse.
   */
  enforceQuota(): string | undefined {
    if (!this.isInternal() && (!this.principal || !canAdminister(this.principal, 'admin.license'))) {
      const state = checkLicenseState(this.db);
      if (state.blocked) {
        throw new EmailError(
          'entitlement_exceeded',
          'This Fluxmail instance is over its plan limits. Ask an administrator to ' +
            (state.entitlements.licensed ? 'upgrade the plan' : 'renew the license') +
            ' or reduce usage.',
        );
      }
      // License dates and renewal state are instance administration details.
      return undefined;
    }
    return assertWithinQuota(this.db).warning;
  }

  private scheduledStatus(): ServiceStatus['scheduled'] {
    if (this.isInternal()) {
      const { pending, nextSendAt } = countPending(this.db);
      return {
        pending,
        ...(nextSendAt !== undefined ? { nextSendAt: new Date(nextSendAt).toISOString() } : {}),
      };
    }
    const accessible = new Set(this.accessibleAccounts().map((account) => account.id));
    const active = listScheduledSends(this.db).filter(
      (row) => accessible.has(row.accountId) && (row.status === 'pending' || row.status === 'sending'),
    );
    const nextSendAt = active.length ? Math.min(...active.map((row) => row.sendAt)) : undefined;
    return {
      pending: active.length,
      ...(nextSendAt !== undefined ? { nextSendAt: new Date(nextSendAt).toISOString() } : {}),
    };
  }

  listFolders(accountId?: string): Promise<Folder[]> {
    return this.withProvider(accountId, (p) => p.listFolders());
  }

  /** Creates a folder, or returns the existing one with that name. */
  createFolder(accountId: string | undefined, name: string): Promise<Folder> {
    return this.withProvider(accountId, (p) => {
      if (!p.createFolder) {
        throw new EmailError('unsupported_capability', 'This mailbox does not support creating folders.');
      }
      return p.createFolder(name);
    });
  }

  /** Deletes an empty folder and returns it as it was listed. */
  deleteFolder(accountId: string | undefined, folder: string): Promise<Folder> {
    return this.withProvider(accountId, (p) => {
      if (!p.deleteFolder) {
        throw new EmailError('unsupported_capability', 'This mailbox does not support deleting folders.');
      }
      return p.deleteFolder(folder);
    });
  }

  /** Moves a folder under another folder, or to the top level when parent is null. */
  moveFolder(accountId: string | undefined, folder: string, parent: string | null): Promise<RenamedFolder> {
    return this.withProvider(accountId, (p) => {
      if (!p.moveFolder) {
        throw new EmailError('unsupported_capability', 'This mailbox does not support moving folders.');
      }
      return p.moveFolder(folder, parent);
    });
  }

  /** Renames a folder in place and returns it as it is listed now, with the folder as it was. */
  renameFolder(accountId: string | undefined, folder: string, name: string): Promise<RenamedFolder> {
    return this.withProvider(accountId, (p) => {
      if (!p.renameFolder) {
        throw new EmailError('unsupported_capability', 'This mailbox does not support renaming folders.');
      }
      return p.renameFolder(folder, name);
    });
  }

  listLabels(accountId?: string): Promise<Label[]> {
    return this.withProvider(accountId, (p) => p.listLabels());
  }

  /** Creates a label or Outlook category, or returns the existing one with that name. */
  createLabel(accountId: string | undefined, name: string): Promise<Label> {
    return this.withProvider(accountId, (p) => {
      if (!p.createLabel) throw new EmailError('unsupported_capability', "This mailbox doesn't have labels.");
      return p.createLabel(name);
    });
  }

  /** Deletes a label or Outlook category and returns it as it was listed. */
  deleteLabel(accountId: string | undefined, label: string): Promise<Label> {
    return this.withProvider(accountId, (p) => {
      if (!p.deleteLabel) throw new EmailError('unsupported_capability', "This mailbox doesn't have labels.");
      return p.deleteLabel(label);
    });
  }

  listSendAs(accountId?: string): Promise<SendAsIdentity[]> {
    return this.withProvider(accountId, (provider, resolvedId, account) =>
      this.sendAsIdentities(provider, resolvedId, account),
    );
  }

  async replaceSendAs(accountId: string, identities: ConfiguredSendAsInput[]): Promise<SendAsIdentity[]> {
    if (!this.principal || !canAdminister(this.principal, 'admin.accounts')) {
      throw new EmailError('permission_denied', 'This operation requires admin.accounts.');
    }
    const account = this.registry.getAccount(accountId);
    if (!canSeeAccountMetadata(this.principal, account)) {
      throw new EmailError('not_found', `No account with id "${accountId}"`);
    }
    const resolvedId = account.id;
    if (account.provider === 'gmail') {
      throw new EmailError('unsupported_capability', 'Manage Gmail send-as addresses in Gmail.');
    }
    const seen = new Set<string>();
    const normalized = identities.map((identity) => {
      const parsed = parseSingleAddress(identity.email.trim());
      if (!parsed) throw new ClientInputError('invalid_request', `Could not parse sender address: "${identity.email}"`);
      const email = parsed.email;
      const key = email.toLowerCase();
      if (key === account.email.toLowerCase()) {
        throw new ClientInputError(
          'invalid_request',
          'Do not include the connected account address in configured aliases.',
        );
      }
      if (seen.has(key)) throw new ClientInputError('invalid_request', `Duplicate sender address: "${email}"`);
      seen.add(key);
      const name = identity.name?.trim();
      return { email, ...(name ? { name } : {}) };
    });
    replaceConfiguredSendAs(this.db, resolvedId, normalized);
    return [
      {
        email: account.email,
        ...(account.displayName ? { name: account.displayName } : {}),
        isPrimary: true,
        source: 'configured',
      },
      ...listConfiguredSendAs(this.db, resolvedId),
    ];
  }

  async listMessages(accountId: string | undefined, q: EmailQuery, page: PageOpts = {}): Promise<MessageSearchPage> {
    const normalized = normalizeEmailQuery(q);
    if (!normalized.success) {
      throw new ClientInputError('invalid_request', normalized.diagnostics.map((item) => item.message).join(' '), {
        diagnostics: normalized.diagnostics,
      });
    }
    const query = normalized.query;
    if (page.includeSearchContext && !query.text) {
      throw tagInvalidRequest(
        new ClientInputError('invalid_request', 'includeSearchContext requires a portable text query.'),
        'search_context_without_text',
      );
    }
    const pageSize = Math.min(Math.max(page.pageSize ?? 25, 1), 100);
    const ownsController = page.signal === undefined;
    const controller = ownsController ? new AbortController() : undefined;
    const signal = page.signal ?? controller!.signal;
    const startedAt = Date.now();
    const softDeadlineAt = page.softDeadlineAt ?? startedAt + SEARCH_SOFT_BUDGET_MS;
    const hardDeadlineAt = startedAt + SEARCH_HARD_DEADLINE_MS;
    let accountProvider: Provider | undefined;
    const timeout = ownsController
      ? setTimeout(
          () => controller!.abort(searchTimeoutError(accountProvider)),
          Math.max(0, hardDeadlineAt - Date.now()),
        )
      : undefined;
    let rejectOnAbort: (() => void) | undefined;
    try {
      const operation = this.withProvider(accountId, async (provider, resolvedId, account) => {
        accountProvider = account.provider;
        assertSearchCapabilities(provider.capabilities, query, { includeSearchContext: page.includeSearchContext });
        const providerToken = page.pageToken
          ? this.cursorCodec.decode(page.pageToken, {
              accountId: resolvedId,
              provider: account.provider,
              query,
              pageSize,
              ...(page.includeSearchContext !== undefined ? { includeSearchContext: page.includeSearchContext } : {}),
            })
          : undefined;
        const result = await provider
          .listMessages(query, {
            pageSize,
            ...(providerToken ? { pageToken: providerToken } : {}),
            ...(page.includeSnippet !== undefined ? { includeSnippet: page.includeSnippet } : {}),
            ...(page.includeSearchContext !== undefined ? { includeSearchContext: page.includeSearchContext } : {}),
            signal,
            softDeadlineAt,
          })
          .catch((error: unknown) => {
            // A provider that refuses a continued page without a query diagnostic or a failure of its
            // own, such as an IMAP folder that changed since the page was issued, refused its token.
            if (
              providerToken &&
              isEmailError(error) &&
              error.code === 'invalid_request' &&
              !error.failure &&
              !Array.isArray(error.data?.diagnostics)
            )
              tagInvalidRequest(error, 'page_token');
            throw error;
          });
        const exhausted = result.exhausted ?? (!result.nextPageToken && !result.incomplete);
        noteSearchPage({
          exhausted,
          ...(result.incompleteReason ? { incompleteReason: result.incompleteReason } : {}),
        });
        return {
          ...result,
          exhausted,
          ...(result.nextPageToken
            ? {
                nextPageToken: this.cursorCodec.encode({
                  accountId: resolvedId,
                  provider: account.provider,
                  query,
                  pageSize,
                  ...(page.includeSearchContext !== undefined
                    ? { includeSearchContext: page.includeSearchContext }
                    : {}),
                  providerToken: result.nextPageToken,
                }),
              }
            : { nextPageToken: undefined }),
        };
      });
      const aborted = new Promise<never>((_, reject) => {
        rejectOnAbort = () => reject(searchTimeoutError(accountProvider));
        signal.addEventListener('abort', rejectOnAbort, { once: true });
        if (signal.aborted) rejectOnAbort();
      });
      return await Promise.race([operation, aborted]);
    } catch (error) {
      if (signal.aborted) throw searchTimeoutError(accountProvider);
      throw error;
    } finally {
      if (timeout) clearTimeout(timeout);
      if (rejectOnAbort) signal.removeEventListener('abort', rejectOnAbort);
    }
  }

  async searchMessagesBatch(input: BatchSearchInput): Promise<BatchSearchResult> {
    if (input.accounts.length < 1 || input.accounts.length > 20) {
      throw tagInvalidRequest(
        new ClientInputError('invalid_request', 'Batch search requires between 1 and 20 accounts.'),
        'batch_accounts',
      );
    }
    const seen = new Set<string>();
    for (const account of input.accounts) {
      if (seen.has(account.accountId))
        throw tagInvalidRequest(
          new ClientInputError('invalid_request', 'Batch account IDs must be distinct.'),
          'batch_accounts',
        );
      seen.add(account.accountId);
    }
    const normalized = normalizeEmailQuery(input.query);
    if (!normalized.success) {
      throw new ClientInputError('invalid_request', normalized.diagnostics.map((item) => item.message).join(' '), {
        diagnostics: normalized.diagnostics,
      });
    }
    const pageSize = Math.min(Math.max(input.pageSize ?? 25, 1), 100);
    if (input.includeSearchContext && !normalized.query.text) {
      throw tagInvalidRequest(
        new ClientInputError('invalid_request', 'includeSearchContext requires a portable text query.'),
        'search_context_without_text',
      );
    }
    const controller = new AbortController();
    const startedAt = Date.now();
    const softDeadlineAt = startedAt + SEARCH_SOFT_BUDGET_MS;
    const timeout = setTimeout(() => controller.abort(searchTimeoutError()), SEARCH_HARD_DEADLINE_MS);
    const groups: BatchSearchGroup[] = [];
    let nextIndex = 0;
    const worker = async () => {
      for (;;) {
        const index = nextIndex++;
        if (index >= input.accounts.length) return;
        const account = input.accounts[index]!;
        if (controller.signal.aborted) {
          groups[index] = { accountId: account.accountId, error: batchError(searchTimeoutError()) };
          continue;
        }
        try {
          this.assertAccountAccess(account.accountId);
          const page = await this.listMessages(account.accountId, normalized.query, {
            pageSize,
            ...(account.pageToken ? { pageToken: account.pageToken } : {}),
            ...(input.includeSnippet !== undefined ? { includeSnippet: input.includeSnippet } : {}),
            ...(input.includeSearchContext !== undefined ? { includeSearchContext: input.includeSearchContext } : {}),
            signal: controller.signal,
            softDeadlineAt,
          });
          groups[index] = { accountId: account.accountId, page };
        } catch (error) {
          groups[index] = { accountId: account.accountId, error: batchError(error) };
        }
      }
    };
    try {
      await Promise.all(
        Array.from({ length: Math.min(BATCH_SEARCH_CONCURRENCY, input.accounts.length) }, () => worker()),
      );
    } finally {
      clearTimeout(timeout);
    }
    const exhausted = groups.every((group) => group.page?.exhausted === true);
    // A group that failed returned no page, so the batch as a whole did not run out of results.
    noteSearchPage({ exhausted });
    return { groups, exhausted };
  }

  getMessage(accountId: string | undefined, id: string, options?: GetMessageOpts): Promise<Message> {
    return this.withProvider(accountId, (p) => (options ? p.getMessage(id, options) : p.getMessage(id)));
  }

  /**
   * MCP clients commonly give up on a call after 60 seconds, so the search for a thread's messages in other
   * folders stops after a time budget and returns the messages it found. storedOnly loads only those, for a later
   * page of the same thread, and skipUnreadable leaves out a folder that can't be opened when the first page was
   * incomplete.
   */
  getThread(
    accountId: string | undefined,
    threadId: string,
    options: { storedOnly?: boolean; skipUnreadable?: boolean } = {},
  ): Promise<Thread> {
    return this.withProvider(accountId, (p) =>
      p.getThread(
        threadId,
        options.storedOnly
          ? { storedOnly: true, ...(options.skipUnreadable ? { skipUnreadable: true } : {}) }
          : { searchDeadlineAt: Date.now() + THREAD_SEARCH_BUDGET_MS },
      ),
    );
  }

  async createDraft(accountId: string | undefined, d: SendInput): Promise<Message> {
    this.assertMailContent(d);
    return this.withProvider(accountId, async (p, _id, account) => {
      return p.createDraft(await this.resolveRecipients(p, account, d));
    });
  }

  async updateDraft(
    accountId: string | undefined,
    draftId: string,
    d: SendInput,
    options: DraftChangeOptions = {},
  ): Promise<Message> {
    this.assertMailContent(d);
    // Checked before the provider runs, so a refusal isn't reported as a provider failure.
    const resolvedId = this.resolveScopedAccountId(accountId);
    this.assertScheduledDraftChangeable(resolvedId, draftId, options);
    const { updated, matched } = await this.withProvider(resolvedId, async (p, _id, account) => {
      const { draft, subject } = await this.resolveSend(p, account, d);
      return { updated: await p.updateDraft(draftId, draft), matched: { ...draft, subject } };
    });
    // A scheduled draft sends as edited, so the schedule shows its new subject and recipients, and a send
    // card compares against the new ones.
    updateActiveSummary(this.db, resolvedId, draftId, {
      subject: updated.subject ?? null,
      toRecipients: updated.to?.length ? formatAddressList(updated.to) : null,
    });
    // The draft is already changed, so a failure here is only logged, as for a send's digest.
    try {
      new DeliveryCoordinator(this.db).setDraftMatchHash(resolvedId, draftId, this.matchHash(matched));
    } catch (error) {
      logFailure(this.logger, 'mail.delivery_match_failed', error);
    }
    return updated;
  }

  /** Refuses a change to a draft this connection may not change, before the change does any work. */
  assertDraftChangeable(accountId: string | undefined, draftId: string, options: DraftChangeOptions = {}): void {
    this.assertScheduledDraftChangeable(this.resolveScopedAccountId(accountId), draftId, options);
  }

  async deleteDraft(accountId: string | undefined, draftId: string, options: DraftChangeOptions = {}): Promise<void> {
    const resolvedId = this.resolveScopedAccountId(accountId);
    this.assertScheduledDraftChangeable(resolvedId, draftId, options);
    try {
      await this.withProvider(resolvedId, (p) => p.deleteDraft(draftId));
    } catch (error) {
      // A draft the mailbox no longer has can't be sent either.
      if (error instanceof EmailError && error.code === 'not_found') this.cancelDraftSchedule(resolvedId, draftId);
      throw error;
    }
    this.cancelDraftSchedule(resolvedId, draftId);
  }

  /**
   * Cancels a deleted draft's pending schedule, so it doesn't fail when it comes due. A send already in progress
   * finishes or fails on its own. The draft is already gone, so a failure here is only logged.
   */
  private cancelDraftSchedule(accountId: string, draftId: string): void {
    try {
      const schedule = findPendingByDraft(this.db, accountId, draftId);
      if (!schedule || !cancelScheduledSend(this.db, schedule.id)) return;
      new DeliveryCoordinator(this.db).cancelScheduled(accountId, schedule.id);
      this.onScheduleChanged();
    } catch (error) {
      logFailure(this.logger, 'mail.schedule_cancel_failed', error);
    }
  }

  /**
   * A scheduled draft is sent later by the instance, so a connection that can't send may not change or
   * delete it while it waits: it could otherwise decide what goes out. Connections with mail.send can.
   */
  private assertScheduledDraftChangeable(accountId: string, draftId: string, options: DraftChangeOptions): void {
    const canSend = options.canSend ?? (this.principal ? hasCapability(this.principal.permissions, 'mail.send') : true);
    if (canSend) return;
    const schedule = findActiveByDraft(this.db, accountId, draftId);
    if (!schedule) return;
    throw new MissingCapabilityError(
      schedule.status === 'sending'
        ? 'This draft is being sent now, so changing it requires mail.send permission.'
        : 'This draft is scheduled to send, so changing it requires mail.send permission. Cancel the scheduled send first, then edit the draft.',
      ['mail.send'],
    );
  }

  getDraft(accountId: string | undefined, draftId: string): Promise<Message> {
    return this.withProvider(accountId, (p) => p.getDraft(draftId));
  }

  async previewSend(accountId: string | undefined, input: SendInput | { draftId: string }): Promise<SendPreview> {
    return (await this.previewSendWithBody(accountId, input)).preview;
  }

  /** The secret that signs send confirmation card keys, derived from the store's persistent secret. */
  private get confirmationSecret(): Buffer {
    return createHmac('sha256', this.cursorSecret).update('fluxmail send confirmation key').digest();
  }

  /** A card idempotency key bound to this preview's resolved message and time. */
  sendConfirmationKey(preview: SendPreview, body: MessageBody): string {
    return issueSendConfirmationKey(this.confirmationSecret, sendConfirmationContentHash({ ...preview, body }));
  }

  /**
   * Refuses a send from a confirmation card when the key is not one this server issued, the message no longer
   * matches the preview the user approved, or the same email was sent or scheduled from the mailbox after the
   * preview. A repeat of the card's own send passes, so the ledger returns its saved result.
   */
  async checkConfirmedSend(
    accountId: string | undefined,
    input: SendInput | { draftId: string },
    key: string,
  ): Promise<void> {
    const card = readSendConfirmationKey(this.confirmationSecret, key);
    if (!card) return;
    if (card === 'invalid') {
      throw asCardRefusal(
        new ClientInputError('invalid_request', 'This preview has expired. Ask for a new preview.'),
        'expired',
      );
    }
    const resolvedId = this.resolveScopedAccountId(accountId);
    if (!this.principal) throw new EmailError('permission_denied', 'A member session is required.');
    const coordinator = new DeliveryCoordinator(this.db);
    const { principalId, memberId } = this.principal;
    if (coordinator.findByKey(principalId, key)) return;
    const sent = () =>
      asCardRefusal(
        new SendConfirmationError('This email may have been sent already. Check your Sent folder.'),
        'sent',
      );
    let resolved: { preview: SendPreview; body: MessageBody };
    try {
      resolved = await this.previewSendWithBody(accountId, input);
    } catch (error) {
      // A draft that was sent is gone, so the message can't be compared: any later send counts. A schedule
      // that hasn't fired keeps its draft, so it doesn't explain the failure.
      if (coordinator.deliverySince(memberId, resolvedId, card.issuedAt, key) === 'sent') throw sent();
      throw asCardRefusal(error, 'unresolved');
    }
    if (sendConfirmationContentHash({ ...resolved.preview, body: resolved.body }) !== card.contentHash) {
      throw asCardRefusal(
        new SendConfirmationError('This email changed after the preview. Ask for a new preview.'),
        'changed',
      );
    }
    const overtaken = coordinator.deliverySince(memberId, resolvedId, card.issuedAt, key, {
      matchHash: this.matchHash(resolved.preview),
      ...('draftId' in input ? { draftId: input.draftId } : {}),
    });
    if (overtaken === 'scheduled') {
      throw asCardRefusal(
        new SendConfirmationError(
          'This email is already scheduled. To send it now, cancel the scheduled send and ask for a new preview.',
        ),
        'scheduled',
      );
    }
    if (overtaken) throw sent();
  }

  /**
   * Refuses a send made without the card when a card just sent the same email, so a user who clicked Send on
   * the card and then told the assistant to send doesn't send it twice. It runs once the send has claimed
   * its key and resolved its message, just before the message goes out or is saved to send later, so it sees
   * a card send that started in the meantime and reads nothing from the provider itself. A failure to read
   * the ledger must not stop the send.
   */
  private refuseCardRepeat(
    coordinator: DeliveryCoordinator,
    accountId: string,
    key: string,
    contentHash: (() => string) | undefined,
    sendsAt = Date.now(),
  ): void {
    // A card's own send is checked by `checkConfirmedSend`, and a forward is never what a card sent.
    if (!contentHash || isSendConfirmationKey(key)) return;
    let repeated: boolean;
    try {
      const cardSends = coordinator
        .sendsSince(this.principal!.memberId, accountId, sendsAt - SEND_CONFIRMATION_REPEAT_WINDOW_MS)
        .flatMap(({ key: sentKey, sentAt }) => {
          const sentHash = sendConfirmationKeyContentHash(sentKey);
          return sentHash ? [{ contentHash: sentHash, sentAt }] : [];
        });
      repeated = cardSends.length > 0 && repeatsCardSend(contentHash(), cardSends, sendsAt);
    } catch (error) {
      logFailure(this.logger, 'mail.card_repeat_check_failed', error);
      return;
    }
    if (repeated) throw refuseBeforeSend(new SendConfirmationError(SEND_CONFIRMATION_REPEAT_MESSAGE));
  }

  /**
   * Reports a delivery that `refuseCardRepeat` stopped. The delivery is recorded as failed, so a retry of its
   * key returns that, and this call tells the caller why. The error is made here, outside the provider call,
   * so it carries no provider.
   */
  private throwIfCardRepeat(operation: DeliveryOperation): void {
    if (wasRefusedBeforeSend(deliveryFailure(operation)?.cause)) {
      throw asCardRefusal(new SendConfirmationError(SEND_CONFIRMATION_REPEAT_MESSAGE), 'repeated');
    }
  }

  /** The preview a card shows for a resolved message, the body it sends, and so the hash the card gives it. */
  private shownMessage(
    resolvedId: string,
    account: Account,
    message: ResolvedMessage,
  ): { preview: SendPreview; body: MessageBody } {
    if ('saved' in message) {
      const draft = message.saved;
      return {
        preview: {
          accountId: resolvedId,
          from: draft.from?.email ?? account.email,
          to: draft.to,
          cc: draft.cc ?? [],
          bcc: draft.bcc ?? [],
          subject: draft.subject,
          attachments: (draft.attachments ?? []).map(({ filename, mimeType, sizeBytes }) => ({
            filename,
            mimeType,
            sizeBytes,
          })),
          bodyTextChars: draft.body?.text?.length ?? 0,
          bodyHtmlChars: draft.body?.html?.length ?? 0,
        },
        body: draft.body ?? {},
      };
    }
    const { draft: resolved, subject } = message;
    return {
      preview: {
        accountId: resolvedId,
        from: resolved.from ?? account.email,
        to: resolved.to ?? [],
        cc: resolved.cc ?? [],
        bcc: resolved.bcc ?? [],
        subject,
        attachments: (resolved.attachments ?? []).map(({ filename, mimeType, content }) => ({
          filename,
          mimeType,
          sizeBytes: Buffer.byteLength(content, 'base64'),
        })),
        bodyTextChars: resolved.body.text?.length ?? 0,
        bodyHtmlChars: resolved.body.html?.length ?? 0,
      },
      body: resolved.body,
    };
  }

  private contentHash(resolvedId: string, account: Account, message: ResolvedMessage): string {
    const shown = this.shownMessage(resolvedId, account, message);
    return sendConfirmationContentHash({ ...shown.preview, body: shown.body });
  }

  /**
   * Stores a delivery's match digest. A failure must not stop the send: a delivery without a digest counts
   * as the same email for every card issued before it, and a schedule without one also once it fires.
   */
  private recordMatch(coordinator: DeliveryCoordinator, key: string, message: MatchedMessage): void {
    try {
      coordinator.setMatchHash(this.principal!.principalId, key, this.matchHash(message));
    } catch (error) {
      logFailure(this.logger, 'mail.delivery_match_failed', error);
    }
  }

  /** The digest a delivery is matched by: who it goes to and its subject. */
  private matchHash(message: MatchedMessage): string {
    return sendConfirmationMatchHash(this.confirmationSecret, {
      to: message.to ?? [],
      cc: message.cc ?? [],
      bcc: message.bcc ?? [],
      subject: message.subject ?? '',
    });
  }

  /**
   * The preview and the body as it will be sent, including a quoted original. With `senderName`, also the
   * display name the From header will carry, left out when there is none or it can't be known.
   */
  previewSendWithBody(
    accountId: string | undefined,
    input: SendInput | { draftId: string },
    options: { senderName?: boolean } = {},
  ): Promise<{ preview: SendPreview; body: MessageBody; inlineImages: AttachmentInput[]; fromName?: string }> {
    return this.withProvider(accountId, async (provider, resolvedId, account) => {
      if ('draftId' in input) {
        const draft = await provider.getDraft(input.draftId);
        if (draft.from?.email && draft.from.email.toLowerCase() !== account.email.toLowerCase()) {
          await this.validateSender(provider, resolvedId, account, draft.from.email);
        }
        // Draft attachments carry no content, so the card shows their inline images as placeholders.
        // A saved draft is sent as stored, so it keeps the name it has.
        const fromName = options.senderName ? draft.from?.name : undefined;
        return {
          ...this.shownMessage(resolvedId, account, { saved: draft }),
          inlineImages: [],
          ...(fromName ? { fromName } : {}),
        };
      }
      this.assertMailContent(input);
      const { draft: resolved, subject } = await this.resolveSend(provider, account, input);
      const inlineImages = (resolved.attachments ?? []).filter((attachment) => attachment.contentId);
      const fromName = options.senderName ? await this.senderName(provider, resolved.from) : undefined;
      return {
        ...this.shownMessage(resolvedId, account, { draft: resolved, subject }),
        inlineImages,
        ...(fromName ? { fromName } : {}),
      };
    });
  }

  /**
   * The name a send from this address will carry. The name only decorates the preview, so a lookup that
   * fails or takes longer than SENDER_NAME_TIMEOUT_MS leaves it out instead of failing or holding the preview.
   */
  private async senderName(
    provider: ReturnType<AccountRegistry['getProvider']>,
    from: string | undefined,
  ): Promise<string | undefined> {
    if (!provider.senderName) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        provider.senderName(from),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), SENDER_NAME_TIMEOUT_MS);
        }),
      ]);
    } catch (error) {
      logFailure(this.logger, 'mail.sender_name_failed', error);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  getDelivery(accountId: string | undefined, operationId: string): DeliveryOperation {
    // Like a send, the lookup defaults to the only account this connection can use.
    const resolvedId = this.resolveScopedAccountId(accountId);
    if (!this.principal) throw new EmailError('permission_denied', 'A member session is required.');
    return new DeliveryCoordinator(this.db).get(
      this.principal.principalId,
      this.principal.memberId,
      resolvedId,
      operationId,
    );
  }

  async deliver(
    accountId: string | undefined,
    input: SendInput | { draftId: string },
    key: string,
    // Set for a send an assistant makes over MCP, which may repeat one its user just made from the card.
    options: { refuseCardRepeat?: boolean } = {},
  ): Promise<DeliveryOperation> {
    const resolvedId = this.resolveScopedAccountId(accountId);
    if (!this.principal) throw new EmailError('permission_denied', 'A member session is required.');
    let sent: SentMessage | undefined;
    const coordinator = new DeliveryCoordinator(this.db);
    const { principalId } = this.principal;
    const operation = await coordinator.run(
      {
        principalId,
        memberId: this.principal.memberId,
        accountId: resolvedId,
        key,
        kind: 'send',
        request: input,
      },
      async () =>
        (sent = await this.sendMessage(resolvedId, input, (message, contentHash) => {
          if (options.refuseCardRepeat) this.refuseCardRepeat(coordinator, resolvedId, key, contentHash);
          this.recordMatch(coordinator, key, message);
        })).result,
    );
    this.throwIfCardRepeat(operation);
    await this.markOriginal(resolvedId, sent);
    return operation;
  }

  async deliverForward(accountId: string | undefined, input: ForwardInput, key: string): Promise<DeliveryOperation> {
    const resolvedId = this.resolveScopedAccountId(accountId);
    if (!this.principal) throw new EmailError('permission_denied', 'A member session is required.');
    let sent: SentMessage | undefined;
    const coordinator = new DeliveryCoordinator(this.db);
    const { principalId } = this.principal;
    const operation = await coordinator.run(
      {
        principalId,
        memberId: this.principal.memberId,
        accountId: resolvedId,
        key,
        kind: 'forward',
        request: input,
      },
      async () =>
        (sent = await this.forwardMessage(resolvedId, input, (message) => this.recordMatch(coordinator, key, message)))
          .result,
    );
    await this.markOriginal(resolvedId, sent);
    return operation;
  }

  deliverScheduled(
    accountId: string,
    draftId: string,
    scheduleId: string,
    ownsClaim: () => boolean = () => true,
  ): Promise<DeliveryOperation> {
    return new DeliveryCoordinator(this.db).fireScheduled(
      accountId,
      draftId,
      scheduleId,
      () =>
        this.withProvider(accountId, async (provider, resolvedId, account) => {
          const draft = await provider.getDraft(draftId);
          if (draft.from?.email && draft.from.email.toLowerCase() !== account.email.toLowerCase()) {
            await this.validateSender(provider, resolvedId, account, draft.from.email);
          }
        }),
      () =>
        this.withProvider(accountId, async (provider, resolvedId) => {
          if (!ownsClaim()) throw new Error('Scheduled delivery claim is no longer owned.');
          const result = await provider.send({ draftId });
          const pending = findPendingByDraft(this.db, resolvedId, draftId);
          if (pending) {
            markSent(this.db, pending.id, result);
            this.onScheduleChanged();
          }
          return result;
        }),
      ownsClaim,
    );
  }

  scheduleDelivery(
    accountId: string | undefined,
    input: ScheduleInput,
    sendAt: string,
    key: string,
    // Set for a schedule an assistant makes over MCP, which may repeat a send its user just made from the card.
    options: { refuseCardRepeat?: boolean } = {},
  ): Promise<DeliveryOperation> {
    const resolvedId = this.resolveScopedAccountId(accountId);
    if (!this.principal) throw new EmailError('permission_denied', 'A member session is required.');
    let createdSchedule = false;
    const coordinator = new DeliveryCoordinator(this.db);
    const scheduled = coordinator
      .schedule(
        {
          principalId: this.principal.principalId,
          memberId: this.principal.memberId,
          accountId: resolvedId,
          key,
          request: { input, sendAt },
        },
        async () => {
          // Only a stored schedule sends its draft, so nothing goes out when creating one fails.
          const result = await beforeSending(() =>
            this.createSchedule(resolvedId, input, sendAt, (message, contentHash, sendTime) => {
              if (options.refuseCardRepeat) {
                this.refuseCardRepeat(coordinator, resolvedId, key, contentHash, sendTime);
              }
              this.recordMatch(coordinator, key, message);
            }),
          );
          createdSchedule = true;
          return result;
        },
      )
      .then((operation) => {
        this.throwIfCardRepeat(operation);
        return operation;
      });
    return scheduled.finally(() => {
      if (createdSchedule) this.onScheduleChanged();
    });
  }

  async send(accountId: string | undefined, input: SendInput | { draftId: string }): Promise<SendResult> {
    const sent = await this.sendMessage(accountId, input);
    await this.markOriginal(accountId, sent);
    return sent.result;
  }

  private async sendMessage(
    accountId: string | undefined,
    input: SendInput | { draftId: string },
    onResolved?: OnResolved,
  ): Promise<SentMessage> {
    if (!('draftId' in input)) this.assertMailContent(input);
    return this.withProvider(accountId, async (p, resolvedId, account) => {
      if ('draftId' in input) {
        const repliedTo = await beforeSending(async () => {
          const draft = await p.getDraft(input.draftId);
          if (draft.from?.email && draft.from.email.toLowerCase() !== account.email.toLowerCase()) {
            await this.validateSender(p, resolvedId, account, draft.from.email);
          }
          // Sending removes the draft, so find the message it replies to first.
          const original = await this.findRepliedMessage(p, input.draftId);
          onResolved?.(draft, () => this.contentHash(resolvedId, account, { saved: draft }));
          return original;
        });
        const result = await p.send({ draftId: input.draftId });
        // Sending a scheduled draft now supersedes its schedule.
        const pending = findPendingByDraft(this.db, resolvedId, input.draftId);
        if (pending) {
          markSent(this.db, pending.id, result);
          this.onScheduleChanged();
        }
        return { result, ...(repliedTo ? { original: { id: repliedTo, action: 'reply' as const } } : {}) };
      }
      const draft = await beforeSending(async () => {
        const { draft: resolved, subject } = await this.resolveSend(p, account, input);
        onResolved?.({ ...resolved, subject }, () =>
          this.contentHash(resolvedId, account, { draft: resolved, subject }),
        );
        return resolved;
      });
      const result = await p.send(draft);
      return {
        result,
        ...(input.replyToMessageId ? { original: { id: input.replyToMessageId, action: 'reply' as const } } : {}),
      };
    });
  }

  private async findRepliedMessage(
    p: ReturnType<AccountRegistry['getProvider']>,
    draftId: string,
  ): Promise<string | undefined> {
    try {
      return await p.findRepliedMessage?.(draftId);
    } catch (error) {
      logFailure(this.logger, 'mail.mark_replied_failed', error, { details: { action: 'reply' } });
      return undefined;
    }
  }

  /**
   * Marks the original answered or forwarded, as mail apps do. It runs after the send is recorded, and
   * the mail already went out, so a failure is only logged.
   */
  private async markOriginal(accountId: string | undefined, sent: SentMessage | undefined): Promise<void> {
    const original = sent?.original;
    if (!original) return;
    try {
      await this.withProvider(accountId, async (p) => {
        await p.markReplied?.(original.id, original.action);
      });
    } catch (error) {
      logFailure(this.logger, 'mail.mark_replied_failed', error, { details: { action: original.action } });
    }
  }

  /**
   * Draft-backed scheduled send: the content becomes a real provider draft
   * immediately; only the schedule (draft id + fire time) is stored locally.
   */
  async scheduleSend(
    accountId: string | undefined,
    input: SendInput | { draftId: string },
    sendAtIso: string,
  ): Promise<ScheduledSendInfo> {
    const scheduled = await this.createSchedule(accountId, input, sendAtIso);
    this.onScheduleChanged();
    return scheduled;
  }

  private async createSchedule(
    accountId: string | undefined,
    input: ScheduleInput,
    sendAtIso: string,
    onResolved?: OnResolved,
  ): Promise<ScheduledSendInfo> {
    if (!('draftId' in input) && !('forward' in input)) this.assertMailContent(input);
    const sendAt = resolveSendAt(sendAtIso);
    const { draft, resolvedId } = await this.withProvider(accountId, async (p, id, account) => {
      // The match digest comes from the message as resolved here, as a send computes it, and before the
      // provider saves the draft, which may not return every field.
      let message: ScheduledDraft;
      if ('draftId' in input) {
        const saved = await p.getDraft(input.draftId);
        message = saved;
        onResolved?.(saved, () => this.contentHash(id, account, { saved }), sendAt);
      } else if ('forward' in input) {
        // A scheduled forward is saved as a draft now, with the original's attachments, and sent later.
        const { draft: forward } = await this.forwardDraft(p, id, account, input.forward);
        onResolved?.(forward, undefined, sendAt);
        message = await scheduledDraft(p, forward, forward.subject);
      } else {
        const { draft: resolved, subject } = await this.resolveSend(p, account, input);
        if (!resolved.to?.length && !resolved.cc?.length && !resolved.bcc?.length) {
          throw new ClientInputError('invalid_request', 'Cannot schedule a message with no recipients');
        }
        onResolved?.(
          { ...resolved, subject },
          () => this.contentHash(id, account, { draft: resolved, subject }),
          sendAt,
        );
        message = await scheduledDraft(p, resolved, subject);
      }
      return { draft: message, resolvedId: id };
    });
    if (!draft.draftId) {
      throw new EmailError('provider_unavailable', 'Provider did not return a draft id');
    }
    const row = createScheduledSend(this.db, {
      accountId: resolvedId,
      draftId: draft.draftId,
      sendAt,
      ...(draft.subject !== undefined ? { subject: draft.subject } : {}),
      ...(draft.to?.length ? { toRecipients: formatAddressList(draft.to) } : {}),
    });
    return toScheduledInfo(row);
  }

  listScheduled(accountId?: string): ScheduledSendInfo[] {
    const coordinator = new DeliveryCoordinator(this.db);
    const withOperation = (row: ScheduledSendRow): ScheduledSendInfo => {
      const operationId = coordinator.findScheduled(row.accountId, row.id)?.operationId;
      return { ...toScheduledInfo(row), ...(operationId ? { operationId } : {}) };
    };
    if (accountId !== undefined) {
      return listScheduledSends(this.db, this.resolveScopedAccountId(accountId)).map(withOperation);
    }
    // Listing must work across accounts, but a member key only sees its own mailboxes'.
    const rows = listScheduledSends(this.db);
    if (this.isInternal()) return rows.map(withOperation);
    const accessible = new Set(this.accessibleAccounts().map((a) => a.id));
    return rows.filter((r) => accessible.has(r.accountId)).map(withOperation);
  }

  /** Cancels a pending schedule; the provider draft is kept. */
  cancelScheduled(scheduleId: string, accountId?: string): { scheduleId: string; draftId: string; draftKept: true } {
    const row = getScheduledSend(this.db, scheduleId);
    // A member key cannot see (or cancel) schedules on mailboxes it cannot reach.
    if (
      !row ||
      !this.canAccess(this.registry.getAccount(row.accountId)) ||
      (accountId !== undefined && this.resolveScopedAccountId(accountId) !== row.accountId)
    ) {
      throw new EmailError('not_found', `No scheduled send with id ${scheduleId}`);
    }
    if (row.status !== 'pending') {
      throw new ClientInputError('invalid_request', `Scheduled send ${scheduleId} is already ${row.status}`);
    }
    if (!cancelScheduledSend(this.db, scheduleId)) {
      throw new ClientInputError('invalid_request', `Scheduled send ${scheduleId} has already started sending`);
    }
    new DeliveryCoordinator(this.db).cancelScheduled(row.accountId, scheduleId);
    this.onScheduleChanged();
    return { scheduleId, draftId: row.draftId, draftKept: true };
  }

  /**
   * The attachments with each one named from the mailbox read in. A copy keeps the original's filename and type,
   * and the message's attachments together stay within the size limit.
   */
  private async copiedAttachments(
    p: ReturnType<AccountRegistry['getProvider']>,
    attachments: AttachmentSource[],
  ): Promise<AttachmentInput[]> {
    let total = attachments.reduce(
      (sum, item) => sum + (isAttachmentReference(item) ? 0 : Buffer.byteLength(item.content, 'base64')),
      0,
    );
    const copied: AttachmentInput[] = [];
    for (const item of attachments) {
      if (!isAttachmentReference(item)) {
        copied.push(item);
        continue;
      }
      let downloaded: Awaited<ReturnType<typeof p.getAttachment>>;
      try {
        downloaded = await p.getAttachment(item.messageId, item.attachmentId, {
          maxBytes: this.maxAttachmentBytes - total,
        });
      } catch (error) {
        if (isAttachmentSizeError(error)) {
          throw new ClientInputError('invalid_request', 'Combined attachments exceed the configured size limit.');
        }
        throw error;
      }
      total += downloaded.content.length;
      if (total > this.maxAttachmentBytes) {
        throw new ClientInputError('invalid_request', 'Combined attachments exceed the configured size limit.');
      }
      // A file, even one that was an inline image in its message: the new body doesn't show it, and mail apps
      // can hide an inline part nothing refers to.
      copied.push({
        filename: downloaded.meta.filename,
        mimeType: downloaded.meta.mimeType || 'application/octet-stream',
        content: downloaded.content.toString('base64'),
      });
    }
    return copied;
  }

  /**
   * Reply recipient computation (provider-agnostic): when replying without explicit
   * recipients, derive them from the original message: Reply-To/From for a plain
   * reply; plus original To/Cc (minus our own address) for reply-all.
   */
  private async resolveRecipients(
    p: ReturnType<AccountRegistry['getProvider']>,
    account: Account,
    input: SendInput,
  ): Promise<DraftInput> {
    return (await this.resolveSend(p, account, input)).draft;
  }

  /** The message as the provider will send it, and its subject: a reply without one gets the original's. */
  private async resolveSend(
    p: ReturnType<AccountRegistry['getProvider']>,
    account: Account,
    input: SendInput,
  ): Promise<{ draft: DraftInput; subject: string }> {
    const { replyAll, timeZone, quoteOriginal, attachments, ...fields } = input;
    if (timeZone !== undefined && !isValidTimeZone(timeZone)) {
      throw new ClientInputError(
        'invalid_request',
        'timeZone must be an IANA time zone name, such as America/New_York.',
      );
    }
    const draft: DraftInput = fields;
    if (attachments?.length) draft.attachments = await this.copiedAttachments(p, attachments);
    if (!draft.replyToMessageId) {
      if (draft.from) draft.from = (await this.validateSender(p, account.id, account, draft.from)).email;
      return { draft, subject: draft.subject ?? '' };
    }
    const original = await p.getMessage(draft.replyToMessageId);
    const identities = await this.sendAsIdentities(p, account.id, account);
    const requestedSender = draft.from;
    const selected =
      requestedSender !== undefined
        ? await this.validateSender(p, account.id, account, requestedSender, identities)
        : selectReplySender(original, identities);
    if (requestedSender !== undefined || !selected.isPrimary) draft.from = selected.email;
    else delete draft.from;
    if (quoteOriginal !== false) {
      draft.body = buildReplyBody(original, draft.body, {
        fits: (body) => bodyBytes(body) <= MAX_BODY_BYTES,
        timeZone: timeZone ?? this.timeZone,
      });
      const images = await this.quotedImages(p, original, draft.body.html, draft.attachments);
      if (images.length) draft.attachments = [...(draft.attachments ?? []), ...images];
    }
    if (!draft.to?.length) {
      const recipients = computeReplyRecipients(
        original,
        identities.map((identity) => identity.email),
        replyAll ?? false,
      );
      draft.to = recipients.to;
      if (recipients.cc.length && !draft.cc?.length) draft.cc = recipients.cc;
    }
    return { draft, subject: draft.subject ?? replySubject(original.subject) };
  }

  /**
   * The images the quoted original's HTML shows, within the message's attachment limits. An image that
   * doesn't fit, or that the provider fails to return, is left out so the message still goes out.
   */
  private quotedImages(
    p: ReturnType<AccountRegistry['getProvider']>,
    original: Message,
    html: string | undefined,
    attachments?: AttachmentInput[],
  ): Promise<AttachmentInput[]> {
    return quotedImages(original, html, {
      attachments,
      maxCount: MAX_ATTACHMENTS,
      maxBytes: this.maxAttachmentBytes,
      download: async (attachment, maxBytes) => {
        try {
          return (await p.getAttachment(original.id, attachment.id, { maxBytes })).content;
        } catch (error) {
          // An image larger than the provider reported is left out instead of failing the message.
          if (
            isEmailError(error) &&
            error.code === 'invalid_request' &&
            typeof (error.data as { maxBytes?: unknown } | undefined)?.maxBytes === 'number'
          )
            return undefined;
          if (!isEmailError(error)) throw error;
          logFailure(this.logger, 'mail.quoted_image_skipped', error);
          return undefined;
        }
      },
    });
  }

  private async sendAsIdentities(
    provider: ReturnType<AccountRegistry['getProvider']>,
    accountId: string,
    account: Account,
  ): Promise<SendAsIdentity[]> {
    if (provider.listSendAs) {
      const discovered = await provider.listSendAs();
      const primaryIndex = discovered.findIndex(
        (identity) => identity.email.toLowerCase() === account.email.toLowerCase(),
      );
      if (primaryIndex >= 0) {
        return discovered.map((identity, index) => ({ ...identity, isPrimary: index === primaryIndex }));
      }
      return [
        {
          email: account.email,
          ...(account.displayName ? { name: account.displayName } : {}),
          isPrimary: true,
          source: 'provider',
        },
        ...discovered.map((identity) => ({ ...identity, isPrimary: false })),
      ];
    }
    return [
      {
        email: account.email,
        ...(account.displayName ? { name: account.displayName } : {}),
        isPrimary: true,
        source: 'configured',
      },
      ...listConfiguredSendAs(this.db, accountId),
    ];
  }

  private async validateSender(
    provider: ReturnType<AccountRegistry['getProvider']>,
    accountId: string,
    account: Account,
    sender: string,
    known?: SendAsIdentity[],
  ): Promise<SendAsIdentity> {
    const parsed = parseSingleAddress(sender.trim());
    if (!parsed) throw new ClientInputError('invalid_request', `Could not parse sender address: "${sender}"`);
    if (parsed.email.toLowerCase() === account.email.toLowerCase()) {
      return {
        email: account.email,
        ...(account.displayName ? { name: account.displayName } : {}),
        isPrimary: true,
        source: account.provider === 'gmail' ? 'provider' : 'configured',
      };
    }
    const identity = (known ?? (await this.sendAsIdentities(provider, accountId, account))).find(
      (candidate) => candidate.email.toLowerCase() === parsed.email.toLowerCase(),
    );
    if (!identity) {
      // Gmail lists its own aliases. Outlook and IMAP servers don't, so an alias the mail app already sends
      // from still has to be added to Fluxmail.
      const fix =
        account.provider === 'gmail'
          ? 'Add and verify it in Gmail\'s "Send mail as" settings first.'
          : `If the mailbox can already send from it, an administrator can add it with "fluxmail accounts send-as add ${accountId} ${parsed.email}".`;
      throw new ClientInputError(
        'invalid_request',
        `Sender address "${parsed.email}" is not set up for this mailbox. ${fix}`,
      );
    }
    return identity;
  }

  async forward(accountId: string | undefined, input: ForwardInput): Promise<SendResult> {
    const sent = await this.forwardMessage(accountId, input);
    await this.markOriginal(accountId, sent);
    return sent.result;
  }

  private async forwardMessage(
    accountId: string | undefined,
    input: ForwardInput,
    onResolved?: (message: MatchedMessage) => void,
  ): Promise<SentMessage> {
    return this.withProvider(accountId, async (p, resolvedId, account) => {
      const { draft, original } = await beforeSending(async () => {
        const forward = await this.forwardDraft(p, resolvedId, account, input);
        onResolved?.(forward.draft);
        return forward;
      });
      return { result: await p.send(draft), original: { id: original.id, action: 'forward' as const } };
    });
  }

  /** The forward as a draft: quoted original, the original's attachments unless left out, and a Fwd: subject. */
  private async forwardDraft(
    p: ReturnType<AccountRegistry['getProvider']>,
    resolvedId: string,
    account: Account,
    input: ForwardInput,
  ): Promise<{ draft: DraftInput; original: Message }> {
    if (Buffer.byteLength(input.comment ?? '', 'utf8') > 1024 * 1024) {
      throw new ClientInputError('invalid_request', 'Forward comment exceeds the 1 MiB body limit.');
    }
    const original = await p.getMessage(input.messageId);
    const includeAttachments = input.includeAttachments ?? true;

    const attachments: AttachmentInput[] = [];
    if (includeAttachments) {
      const metadata = original.attachments ?? [];
      if (metadata.length > MAX_ATTACHMENTS)
        throw new ClientInputError('invalid_request', `A message may have at most ${MAX_ATTACHMENTS} attachments.`);
      if (metadata.reduce((total, item) => total + item.sizeBytes, 0) > this.maxAttachmentBytes) {
        throw new ClientInputError('invalid_request', 'Combined attachments exceed the configured size limit.');
      }
      for (const meta of metadata) {
        const { content } = await p.getAttachment(original.id, meta.id);
        attachments.push({
          filename: meta.filename,
          mimeType: meta.mimeType,
          content: content.toString('base64'),
          ...(meta.contentId ? { contentId: meta.contentId } : {}),
          ...(meta.disposition ? { disposition: meta.disposition } : {}),
        });
      }
    }

    const body = buildForwardBody(original, input.comment, { timeZone: this.timeZone });
    // Without its attachments, a forward still carries the images shown in the original's HTML.
    if (!includeAttachments) attachments.push(...(await this.quotedImages(p, original, body.html)));
    const draft: DraftInput = {
      ...(input.from ? { from: (await this.validateSender(p, resolvedId, account, input.from)).email } : {}),
      to: input.to,
      ...(input.cc?.length ? { cc: input.cc } : {}),
      ...(input.bcc?.length ? { bcc: input.bcc } : {}),
      subject: forwardSubject(original.subject),
      body,
      ...(attachments.length ? { attachments } : {}),
    };
    this.assertMailContent(draft);
    return { draft, original };
  }

  async modify(accountId: string | undefined, ids: string[], action: ModifyAction): Promise<ModifyResult> {
    const unique = [...new Set(ids)];
    if (unique.length < 1 || unique.length > 100) {
      throw new ClientInputError('invalid_request', 'Modify between 1 and 100 distinct messages.');
    }
    const resolvedId = this.resolveScopedAccountId(accountId);
    let authExpired = false;
    let cause: unknown;
    const result = await this.withProvider(resolvedId, async (provider, _id, account): Promise<ModifyResult> => {
      const recordCause = (error: unknown) => {
        if (isEmailError(error)) error.failure = { provider: account.provider, ...error.failure };
        cause = error;
      };
      // Changes these messages. A part of the call's messages never fails the whole change for reasons
      // only its own messages share.
      const change = async (unique: string[], part: boolean): Promise<ModifyResult> => {
        // Providers batch most actions, so try every message in one call first.
        if (unique.length > 1 && action !== 'delete') {
          try {
            await provider.modify(unique, action);
            return { action, succeededIds: unique, failed: [], uncertainIds: [] };
          } catch (error) {
            // Providers raise these rejections while checking the messages, before
            // changing any. Every action except delete is idempotent, so the messages
            // can be retried one at a time to learn which were rejected. After any
            // other failure the batch may have changed some messages already.
            await rejectForFolders(provider, action, error, account);
            if (!isEmailError(error) || !BATCH_REJECTIONS_TO_RETRY.has(error.code)) {
              authExpired = isEmailError(error) && error.code === 'auth_expired';
              recordCause(error);
              return { action, succeededIds: [], failed: [], uncertainIds: unique };
            }
            // An IMAP account refuses the whole batch, before it changes anything, when Fluxmail has no
            // location for one of its messages, and each IMAP change on its own lists the folders, opens
            // one and searches it again. So those messages fail as not found, and the rest change
            // together in one more call, as part of this one.
            const stored =
              error.code === 'not_found' && account.provider === 'imap'
                ? new SqliteImapStateStore(this.db, resolvedId).storedIds(unique)
                : undefined;
            if (stored && stored.size < unique.length) {
              const rest = stored.size
                ? await change(
                    unique.filter((id) => stored.has(id)),
                    true,
                  )
                : undefined;
              const failed = new Map(rest?.failed.map((failure) => [failure.messageId, failure.code]));
              if (cause === undefined) recordCause(error);
              return {
                action,
                succeededIds: rest?.succeededIds ?? [],
                failed: unique.flatMap((messageId) => {
                  const code = stored.has(messageId) ? failed.get(messageId) : 'not_found';
                  return code === undefined ? [] : [{ messageId, code }];
                }),
                uncertainIds: rest?.uncertainIds ?? [],
              };
            }
          }
        }
        const outcomes: Array<'succeeded' | { code: string } | 'uncertain'> = Array.from(
          { length: unique.length },
          () => 'uncertain',
        );
        const causes: unknown[] = [];
        let next = 0;
        const worker = async () => {
          for (;;) {
            const index = next++;
            if (index >= unique.length) return;
            try {
              await provider.modify([unique[index]!], action);
              outcomes[index] = 'succeeded';
            } catch (error) {
              // A single message had no batch call to check the folders after.
              if (unique.length === 1 && !part) await rejectForFolders(provider, action, error, account);
              causes[index] = error;
              outcomes[index] = isDefiniteDeliveryFailure(error)
                ? { code: isEmailError(error) ? error.code : 'internal' }
                : 'uncertain';
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(4, unique.length) }, () => worker()));
        if (!part && outcomes.every((outcome) => typeof outcome === 'object' && outcome.code === 'invalid_request')) {
          const first = causes[0];
          await rejectTrashedSource(provider, action, unique, isEmailError(first) ? first.failure : undefined);
        }
        // An uncertain change says more about the account than a rejected message.
        const uncertain = outcomes.indexOf('uncertain');
        const problem = uncertain !== -1 ? uncertain : outcomes.findIndex((outcome) => typeof outcome === 'object');
        if (problem !== -1) recordCause(causes[problem]);
        return {
          action,
          succeededIds: unique.filter((_, index) => outcomes[index] === 'succeeded'),
          failed: unique.flatMap((messageId, index) => {
            const outcome = outcomes[index];
            return typeof outcome === 'object' ? [{ messageId, code: outcome.code }] : [];
          }),
          uncertainIds: unique.filter((_, index) => outcomes[index] === 'uncertain'),
        };
      };
      return change(unique, false);
    });
    if (authExpired || result.failed.some(({ code }) => code === 'auth_expired')) {
      this.registry.markStatus(resolvedId, 'auth_error');
    }
    if (cause !== undefined) modifyFailureCauses.set(result, cause);
    return result;
  }

  getAttachment(
    accountId: string | undefined,
    messageId: string,
    attachmentId: string,
    maxBytes?: number,
  ): Promise<{ meta: AttachmentMeta; content: Buffer; accountId: string }> {
    return this.withProvider(accountId, async (p, resolvedId) => ({
      ...(await p.getAttachment(messageId, attachmentId, { maxBytes })),
      accountId: resolvedId,
    }));
  }

  /**
   * An attachment's content as a stream when the provider can stream it, otherwise read whole. Callers must read
   * the stream to its end or cancel it.
   */
  getAttachmentStream(
    accountId: string | undefined,
    messageId: string,
    attachmentId: string,
    maxBytes?: number,
  ): Promise<AttachmentStream & { accountId: string }> {
    return this.withProvider(accountId, async (p, resolvedId) => {
      if (p.getAttachmentStream) {
        return { ...(await p.getAttachmentStream(messageId, attachmentId, { maxBytes })), accountId: resolvedId };
      }
      const { meta, content } = await p.getAttachment(messageId, attachmentId, { maxBytes });
      return { meta, byteLength: content.length, content: bufferStream(content), accountId: resolvedId };
    });
  }

  private assertMailContent(input: SendInput | DraftInput): void {
    if (bodyBytes(input.body) > MAX_BODY_BYTES) {
      throw new ClientInputError('invalid_request', 'Text and HTML bodies together must be at most 1 MiB.');
    }
    const attachments = input.attachments ?? [];
    if (attachments.length > MAX_ATTACHMENTS)
      throw new ClientInputError('invalid_request', `A message may have at most ${MAX_ATTACHMENTS} attachments.`);
    let total = 0;
    for (const attachment of attachments) {
      // An attachment copied from the mailbox is counted once it is read.
      if (isAttachmentReference(attachment)) continue;
      const content = attachment.content;
      const paddingIndex = content.search(/[^A-Za-z0-9+/]/);
      const padding = paddingIndex === -1 ? '' : content.slice(paddingIndex);
      if (content.length % 4 !== 0 || (padding !== '' && padding !== '=' && padding !== '==')) {
        throw new ClientInputError('invalid_request', 'Attachment content must be base64.');
      }
      total += Buffer.byteLength(attachment.content, 'base64');
      if (total > this.maxAttachmentBytes) {
        throw new ClientInputError('invalid_request', 'Combined attachments exceed the configured size limit.');
      }
    }
  }
}
