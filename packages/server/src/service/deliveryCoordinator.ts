import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gte, inArray, ne, or } from 'drizzle-orm';
import { EmailError, isDefiniteDeliveryFailure, isEmailError, wasUnsent, type SendResult } from '@fluxmail/core';
import { deliveryOperations, scheduledSends, type FluxmailDb } from '../storage/db.js';
import { ClientInputError, deliveryErrorMessage } from './publicErrors.js';

export type DeliveryKind = 'send' | 'forward' | 'scheduled';
export type DeliveryStatus = 'queued' | 'sending' | 'succeeded' | 'failed' | 'uncertain';

export interface DeliveryOperation {
  operationId: string;
  accountId: string;
  kind: DeliveryKind;
  status: DeliveryStatus;
  result?: SendResult;
  error?: { code: string; message: string };
  scheduleId?: string;
}

type Row = typeof deliveryOperations.$inferSelect;

const refusedBeforeSend = new WeakSet<object>();

/**
 * Marks the error of a delivery that Fluxmail refused before anything reached the provider. Such a
 * delivery is recorded as failed, whatever its error code, because nothing was sent.
 */
export function refuseBeforeSend<E extends object>(error: E): E {
  refusedBeforeSend.add(error);
  return error;
}

/** Whether an error was marked by `refuseBeforeSend`. */
export function wasRefusedBeforeSend(error: unknown): boolean {
  return typeof error === 'object' && error !== null && refusedBeforeSend.has(error);
}

/** Whether an error proves the message didn't go out. Any other error leaves the outcome uncertain. */
function wasNotSent(error: unknown): boolean {
  return isDefiniteDeliveryFailure(error) || wasRefusedBeforeSend(error) || wasUnsent(error);
}

/** How long after its last heartbeat a delivery still marked as going out has an unknown outcome. */
const STALE_SENDING_MS = 5 * 60_000;

/** The error behind a delivery that just failed, kept out of the operation clients see. */
const failureCauses = new WeakMap<DeliveryOperation, unknown>();

/**
 * The telemetry error code of a failed or uncertain delivery, with the error
 * behind it when this process attempted the delivery. Undefined otherwise.
 */
export function deliveryFailure(operation: DeliveryOperation): { errorCode: string; cause?: unknown } | undefined {
  if (operation.status !== 'failed' && operation.status !== 'uncertain') return undefined;
  return {
    errorCode: operation.status === 'uncertain' ? 'uncertain' : (operation.error?.code ?? 'internal'),
    cause: failureCauses.get(operation),
  };
}

/** Operations read back for a repeated idempotency key instead of started by this request. */
const replayedOperations = new WeakSet<DeliveryOperation>();

/**
 * Whether a send, forward or schedule request reused an idempotency key and got back the same
 * outcome an earlier request already returned, so nothing was attempted or newly learned this time.
 */
export function wasReplayed(operation: DeliveryOperation): boolean {
  return replayedOperations.has(operation);
}

/**
 * Marks a read-back as a replay when an earlier request already returned the status it read.
 * A row that was still `sending`, or a schedule that has since fired, carries an outcome no
 * request has reported yet, so it stays unmarked and its first read-back is counted.
 */
function replayed(operation: DeliveryOperation, alreadyReturned: boolean): DeliveryOperation {
  if (alreadyReturned) replayedOperations.add(operation);
  return operation;
}

/** Whether a stored status is an outcome the request that recorded it also returned. */
function isFinal(status: string): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'uncertain';
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function fromRow(row: Row): DeliveryOperation {
  return {
    operationId: row.id,
    accountId: row.accountId,
    kind: row.kind as DeliveryKind,
    status: row.status as DeliveryStatus,
    ...(row.resultJson ? { result: JSON.parse(row.resultJson) as SendResult } : {}),
    ...(row.errorCode
      ? { error: { code: row.errorCode, message: deliveryErrorMessage(row.status, row.errorCode) } }
      : {}),
    ...(row.scheduleId ? { scheduleId: row.scheduleId } : {}),
  };
}

export { isDefiniteDeliveryFailure };

function isPermanentScheduledPreflightFailure(error: unknown): boolean {
  return (
    isEmailError(error) &&
    (['invalid_request', 'not_found', 'permission_denied', 'unsupported_capability'].includes(error.code) ||
      error.failure?.reason === 'message_unreadable')
  );
}

/** Whether a scheduled message didn't go out, and sending it again later could work. */
function isRetryableUnsentFailure(error: unknown): boolean {
  if (isEmailError(error) && ['auth_expired', 'rate_limited', 'entitlement_exceeded'].includes(error.code)) return true;
  return wasUnsent(error) && !isPermanentScheduledPreflightFailure(error);
}

export class DeliveryCoordinator {
  constructor(private readonly db: FluxmailDb) {}

  /** Whether this principal already started a delivery with this idempotency key. */
  findByKey(principalId: string, key: string): boolean {
    return !!this.db
      .select({ id: deliveryOperations.id })
      .from(deliveryOperations)
      .where(and(eq(deliveryOperations.principalId, principalId), eq(deliveryOperations.idempotencyKey, key)))
      .get();
  }

  /**
   * The idempotency keys and start times of a member's sends from an account that started at or after a time
   * and succeeded or are still going out. A send still marked as going out long after its last heartbeat has
   * an unknown outcome, so it doesn't count. The caller picks out the ones a confirmation card made.
   */
  sendsSince(memberId: string, accountId: string, since: number): { key: string; sentAt: number }[] {
    return this.db
      .select({ key: deliveryOperations.idempotencyKey, sentAt: deliveryOperations.createdAt })
      .from(deliveryOperations)
      .where(
        and(
          eq(deliveryOperations.memberId, memberId),
          eq(deliveryOperations.accountId, accountId),
          eq(deliveryOperations.kind, 'send'),
          gte(deliveryOperations.createdAt, since),
          or(
            eq(deliveryOperations.status, 'succeeded'),
            and(
              eq(deliveryOperations.status, 'sending'),
              gte(deliveryOperations.updatedAt, Date.now() - STALE_SENDING_MS),
            ),
          ),
        ),
      )
      .all();
  }

  /** Records the digest of a delivery's recipients and subject once the message is resolved, before it is sent. */
  setMatchHash(principalId: string, key: string, matchHash: string): void {
    this.db
      .update(deliveryOperations)
      .set({ matchHash })
      .where(and(eq(deliveryOperations.principalId, principalId), eq(deliveryOperations.idempotencyKey, key)))
      .run();
  }

  /**
   * Replaces the match digest of a draft's waiting schedules when the draft is edited, since it sends as
   * edited. A schedule already sending keeps the digest of what it is sending.
   */
  setDraftMatchHash(accountId: string, draftId: string, matchHash: string): void {
    const waiting = this.db
      .select({ id: scheduledSends.id })
      .from(scheduledSends)
      .where(
        and(
          eq(scheduledSends.accountId, accountId),
          eq(scheduledSends.draftId, draftId),
          eq(scheduledSends.status, 'pending'),
        ),
      );
    this.db
      .update(deliveryOperations)
      .set({ matchHash })
      .where(and(eq(deliveryOperations.accountId, accountId), inArray(deliveryOperations.scheduleId, waiting)))
      .run();
  }

  /**
   * A delivery by a member from an account that a card issued at a time must yield to, other than one that
   * surely failed, a canceled schedule, or one with the given idempotency key. It is `scheduled` when every
   * match is a schedule that hasn't fired, and `sent` for any other match.
   *
   * A send or forward counts when it started at or after the time. A schedule counts while it waits to send,
   * whenever it was made, except a schedule of the card's own draft made before the time: sending that draft
   * replaces its schedule. A schedule also counts when it fired at or after the time, or is firing now. One
   * whose creation failed before a schedule was stored doesn't count, because nothing can send it.
   *
   * With a match hash, only a delivery of the same recipients and subject counts. One with no hash also
   * counts when it was made since the time, because its message isn't resolved yet, or when it is a schedule
   * that fired since then. A waiting schedule made earlier with no hash predates the hash and never counts.
   * Without a match hash, every delivery is the same email.
   */
  deliverySince(
    memberId: string,
    accountId: string,
    since: number,
    exceptKey: string,
    match: { matchHash?: string; draftId?: string } = {},
  ): 'sent' | 'scheduled' | undefined {
    const rows = this.db
      .select({
        kind: deliveryOperations.kind,
        status: deliveryOperations.status,
        scheduleId: deliveryOperations.scheduleId,
        matchHash: deliveryOperations.matchHash,
        createdAt: deliveryOperations.createdAt,
        updatedAt: deliveryOperations.updatedAt,
        scheduleStatus: scheduledSends.status,
        draftId: scheduledSends.draftId,
      })
      .from(deliveryOperations)
      .leftJoin(scheduledSends, eq(scheduledSends.id, deliveryOperations.scheduleId))
      .where(
        and(
          eq(deliveryOperations.memberId, memberId),
          eq(deliveryOperations.accountId, accountId),
          ne(deliveryOperations.status, 'failed'),
          ne(deliveryOperations.idempotencyKey, exceptKey),
          or(
            gte(deliveryOperations.createdAt, since),
            and(eq(deliveryOperations.kind, 'scheduled'), gte(deliveryOperations.updatedAt, since)),
            and(eq(deliveryOperations.kind, 'scheduled'), inArray(scheduledSends.status, ['pending', 'sending'])),
          ),
        ),
      )
      .all();
    const outcomes = rows.map((row): 'sent' | 'scheduled' | undefined => {
      const recent = row.createdAt >= since;
      let outcome: 'sent' | 'scheduled' | undefined;
      if (row.kind !== 'scheduled') outcome = recent ? 'sent' : undefined;
      // Without a schedule the row is still being created, or its creation failed and nothing can send it.
      // A creation still `sending` after STALE_SENDING_MS has stopped, as a status lookup reports.
      else if (!row.scheduleId) {
        const creating = row.status === 'sending' && Date.now() - row.updatedAt <= STALE_SENDING_MS;
        outcome = recent && creating ? 'scheduled' : undefined;
      } else if (row.scheduleStatus === 'pending') {
        outcome = recent || row.draftId !== match.draftId ? 'scheduled' : undefined;
      } else if (
        row.scheduleStatus === 'sending' ||
        ((row.scheduleStatus === 'sent' || row.scheduleStatus === 'uncertain') && row.updatedAt >= since)
      ) {
        outcome = 'sent';
      }
      if (!outcome || match.matchHash === undefined || row.matchHash === match.matchHash) return outcome;
      return row.matchHash === null && (recent || outcome === 'sent') ? outcome : undefined;
    });
    if (outcomes.includes('sent')) return 'sent';
    return outcomes.includes('scheduled') ? 'scheduled' : undefined;
  }

  /**
   * A delivery operation as a status lookup sees it. A send whose process stopped more than
   * STALE_SENDING_MS ago reads as `uncertain`, but only a repeated delivery request records that,
   * so the request that first returns the outcome is the one telemetry counts.
   */
  get(principalId: string, memberId: string, accountId: string, operationId: string): DeliveryOperation {
    return this.read(principalId, memberId, accountId, operationId, false);
  }

  /** The stored operation a repeated delivery request returns, recording a stopped send as `uncertain`. */
  private readBack(principalId: string, memberId: string, accountId: string, operationId: string): DeliveryOperation {
    return this.read(principalId, memberId, accountId, operationId, true);
  }

  private read(
    principalId: string,
    memberId: string,
    accountId: string,
    operationId: string,
    settle: boolean,
  ): DeliveryOperation {
    const row = this.db.select().from(deliveryOperations).where(eq(deliveryOperations.id, operationId)).get();
    if (
      !row ||
      row.accountId !== accountId ||
      (row.kind !== 'scheduled' && row.principalId !== principalId && row.memberId !== memberId)
    ) {
      throw new EmailError('not_found', 'Delivery operation not found.');
    }
    if (row.status === 'sending' && Date.now() - row.updatedAt > STALE_SENDING_MS) {
      if (!settle) return fromRow({ ...row, status: 'uncertain' });
      this.db
        .update(deliveryOperations)
        .set({ status: 'uncertain', updatedAt: Date.now() })
        .where(and(eq(deliveryOperations.id, row.id), eq(deliveryOperations.status, 'sending')))
        .run();
      return fromRow(this.db.select().from(deliveryOperations).where(eq(deliveryOperations.id, row.id)).get()!);
    }
    return fromRow(row);
  }

  findScheduled(accountId: string, scheduleId: string): DeliveryOperation | undefined {
    const row = this.db.select().from(deliveryOperations).where(eq(deliveryOperations.scheduleId, scheduleId)).get();
    return row?.accountId === accountId ? fromRow(row) : undefined;
  }

  cancelScheduled(accountId: string, scheduleId: string): void {
    const operation = this.findScheduled(accountId, scheduleId);
    if (!operation) return;
    this.db
      .update(deliveryOperations)
      .set({ status: 'failed', errorCode: 'canceled', updatedAt: Date.now() })
      .where(and(eq(deliveryOperations.id, operation.operationId), eq(deliveryOperations.status, 'queued')))
      .run();
  }

  /**
   * Fails a schedule that `token` claims and its delivery together, so neither is tried again. Returns false and
   * changes nothing when another worker owns the claim, or when the delivery's status shows that the message may
   * have gone out.
   */
  abandonScheduled(
    scheduleId: string,
    token: string,
    failure: { code: string; lastError: string; attempts: number },
  ): boolean {
    return this.db.transaction(
      (tx) => {
        const operation = tx
          .select({ id: deliveryOperations.id, status: deliveryOperations.status })
          .from(deliveryOperations)
          .where(eq(deliveryOperations.scheduleId, scheduleId))
          .get();
        if (operation && operation.status !== 'queued' && operation.status !== 'failed') return false;
        const abandoned = tx
          .update(scheduledSends)
          .set({
            status: 'failed',
            attempts: failure.attempts,
            lastError: failure.lastError,
            claimToken: null,
            claimUntil: null,
          })
          .where(
            and(
              eq(scheduledSends.id, scheduleId),
              eq(scheduledSends.claimToken, token),
              eq(scheduledSends.status, 'sending'),
            ),
          )
          .run();
        if (abandoned.changes === 0) return false;
        if (operation?.status === 'queued') {
          tx.update(deliveryOperations)
            .set({ status: 'failed', errorCode: failure.code, updatedAt: Date.now() })
            .where(eq(deliveryOperations.id, operation.id))
            .run();
        }
        return true;
      },
      { behavior: 'immediate' },
    );
  }

  queueScheduled(accountId: string, scheduleId: string, draftId: string): DeliveryOperation {
    const now = Date.now();
    const id = `dop_${randomBytes(12).toString('hex')}`;
    this.db
      .insert(deliveryOperations)
      .values({
        id,
        principalId: 'scheduler',
        idempotencyKey: scheduleId,
        requestHash: createHash('sha256')
          .update(canonical({ accountId, kind: 'scheduled', request: { draftId } }))
          .digest('hex'),
        accountId,
        kind: 'scheduled',
        status: 'queued',
        scheduleId,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return { operationId: id, accountId, kind: 'scheduled', status: 'queued', scheduleId };
  }

  async schedule(
    input: { principalId: string; memberId: string; accountId: string; key: string; request: unknown },
    create: () => Promise<{ scheduleId: string }>,
  ): Promise<DeliveryOperation> {
    if (!/^[\x21-\x7e]{1,255}$/.test(input.key)) {
      throw new ClientInputError(
        'invalid_request',
        'An idempotency key of 1 to 255 printable characters without spaces is required.',
      );
    }
    const hash = createHash('sha256')
      .update(canonical({ accountId: input.accountId, kind: 'scheduled', request: input.request }))
      .digest('hex');
    const id = `dop_${randomBytes(12).toString('hex')}`;
    const now = Date.now();
    const inserted = this.db
      .insert(deliveryOperations)
      .values({
        id,
        principalId: input.principalId,
        memberId: input.memberId,
        idempotencyKey: input.key,
        requestHash: hash,
        accountId: input.accountId,
        kind: 'scheduled',
        status: 'sending',
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .run();
    if (inserted.changes === 0) {
      const existing = this.db
        .select()
        .from(deliveryOperations)
        .where(
          and(eq(deliveryOperations.principalId, input.principalId), eq(deliveryOperations.idempotencyKey, input.key)),
        )
        .get();
      if (!existing || existing.requestHash !== hash) {
        throw new EmailError('idempotency_conflict', 'This idempotency key was used for a different delivery request.');
      }
      // The first request returned `queued`, or the final status a failed creation recorded. A schedule
      // that has since fired, or whose creation stopped while `sending`, has an outcome no request returned.
      const created = existing.status === 'queued' || (existing.scheduleId === null && isFinal(existing.status));
      const operation = this.readBack(input.principalId, input.memberId, input.accountId, existing.id);
      // A status that changed since the row was read, such as a schedule firing in between, is new.
      return replayed(operation, created && operation.status === existing.status);
    }
    let failure: unknown;
    try {
      const scheduled = await create();
      this.db
        .update(deliveryOperations)
        .set({ status: 'queued', scheduleId: scheduled.scheduleId, updatedAt: Date.now() })
        .where(eq(deliveryOperations.id, id))
        .run();
    } catch (error) {
      failure = error;
      this.db
        .update(deliveryOperations)
        .set({
          status: wasNotSent(error) ? 'failed' : 'uncertain',
          errorCode: isEmailError(error) ? error.code : 'internal',
          updatedAt: Date.now(),
        })
        .where(eq(deliveryOperations.id, id))
        .run();
    }
    return this.load(id, failure);
  }

  async fireScheduled(
    accountId: string,
    draftId: string,
    scheduleId: string,
    preflight: () => Promise<void>,
    deliver: () => Promise<SendResult>,
    ownsClaim: () => boolean = () => true,
  ): Promise<DeliveryOperation> {
    let row = this.db.select().from(deliveryOperations).where(eq(deliveryOperations.scheduleId, scheduleId)).get();
    if (!row) {
      this.queueScheduled(accountId, scheduleId, draftId);
      row = this.db.select().from(deliveryOperations).where(eq(deliveryOperations.scheduleId, scheduleId)).get();
    }
    if (!row || row.accountId !== accountId)
      throw new EmailError('not_found', 'Scheduled delivery operation not found.');
    if (row.status === 'sending') {
      this.db
        .update(deliveryOperations)
        .set({ status: 'uncertain', updatedAt: Date.now() })
        .where(eq(deliveryOperations.id, row.id))
        .run();
      return fromRow(this.db.select().from(deliveryOperations).where(eq(deliveryOperations.id, row.id)).get()!);
    }
    if (row.status !== 'queued') return fromRow(row);
    try {
      await preflight();
    } catch (error) {
      if (isPermanentScheduledPreflightFailure(error) && isEmailError(error)) {
        this.db
          .update(deliveryOperations)
          .set({ status: 'failed', errorCode: error.code, updatedAt: Date.now() })
          .where(and(eq(deliveryOperations.id, row.id), eq(deliveryOperations.status, 'queued')))
          .run();
      }
      throw error;
    }
    if (!ownsClaim()) return fromRow(row);
    const claimed = this.db
      .update(deliveryOperations)
      .set({ status: 'sending', updatedAt: Date.now() })
      .where(and(eq(deliveryOperations.id, row.id), eq(deliveryOperations.status, 'queued')))
      .run();
    return claimed.changes === 1
      ? this.finish(row.id, deliver, true)
      : fromRow(this.db.select().from(deliveryOperations).where(eq(deliveryOperations.id, row.id)).get()!);
  }

  async run(
    input: {
      principalId: string;
      memberId: string;
      accountId: string;
      key: string;
      kind: DeliveryKind;
      request: unknown;
      scheduleId?: string;
    },
    deliver: () => Promise<SendResult>,
  ): Promise<DeliveryOperation> {
    if (!/^[\x21-\x7e]{1,255}$/.test(input.key)) {
      throw new ClientInputError(
        'invalid_request',
        'An idempotency key of 1 to 255 printable characters without spaces is required.',
      );
    }
    const hash = createHash('sha256')
      .update(canonical({ accountId: input.accountId, kind: input.kind, request: input.request }))
      .digest('hex');
    const now = Date.now();
    const id = `dop_${randomBytes(12).toString('hex')}`;
    const inserted = this.db
      .insert(deliveryOperations)
      .values({
        id,
        principalId: input.principalId,
        memberId: input.memberId,
        idempotencyKey: input.key,
        requestHash: hash,
        accountId: input.accountId,
        kind: input.kind,
        status: 'sending',
        createdAt: now,
        updatedAt: now,
        ...(input.scheduleId ? { scheduleId: input.scheduleId } : {}),
      })
      .onConflictDoNothing()
      .run();
    if (inserted.changes === 0) {
      const existing = this.db
        .select()
        .from(deliveryOperations)
        .where(
          and(eq(deliveryOperations.principalId, input.principalId), eq(deliveryOperations.idempotencyKey, input.key)),
        )
        .get();
      if (!existing || existing.requestHash !== hash) {
        throw new EmailError('idempotency_conflict', 'This idempotency key was used for a different delivery request.');
      }
      if (existing.status === 'queued' && input.kind === 'scheduled') {
        const claimed = this.db
          .update(deliveryOperations)
          .set({ status: 'sending', updatedAt: Date.now() })
          .where(and(eq(deliveryOperations.id, existing.id), eq(deliveryOperations.status, 'queued')))
          .run();
        if (claimed.changes === 1) return this.finish(existing.id, deliver);
      }
      // A final status was returned by the request that recorded it; one still `sending` was not.
      const operation = this.readBack(input.principalId, input.memberId, input.accountId, existing.id);
      return replayed(operation, isFinal(existing.status) && operation.status === existing.status);
    }
    return this.finish(id, deliver);
  }

  private async finish(
    id: string,
    deliver: () => Promise<SendResult>,
    retryUnsent = false,
  ): Promise<DeliveryOperation> {
    const heartbeat = setInterval(() => {
      try {
        this.db
          .update(deliveryOperations)
          .set({ updatedAt: Date.now() })
          .where(and(eq(deliveryOperations.id, id), eq(deliveryOperations.status, 'sending')))
          .run();
      } catch {
        // A failed heartbeat must not start another delivery.
      }
    }, 60_000);
    heartbeat.unref();
    let failure: unknown;
    try {
      const result = await deliver();
      this.db
        .update(deliveryOperations)
        .set({ status: 'succeeded', resultJson: JSON.stringify(result), updatedAt: Date.now() })
        .where(eq(deliveryOperations.id, id))
        .run();
    } catch (error) {
      failure = error;
      if (retryUnsent && isRetryableUnsentFailure(error)) {
        this.db
          .update(deliveryOperations)
          .set({ status: 'queued', updatedAt: Date.now() })
          .where(and(eq(deliveryOperations.id, id), eq(deliveryOperations.status, 'sending')))
          .run();
        throw error;
      }
      this.db
        .update(deliveryOperations)
        .set({
          status: wasNotSent(error) ? 'failed' : 'uncertain',
          errorCode: isEmailError(error) ? error.code : 'internal',
          updatedAt: Date.now(),
        })
        .where(eq(deliveryOperations.id, id))
        .run();
    } finally {
      clearInterval(heartbeat);
    }
    return this.load(id, failure);
  }

  /** Reads an operation back, keeping the error from this attempt for telemetry. */
  private load(id: string, failure: unknown): DeliveryOperation {
    const operation = fromRow(this.db.select().from(deliveryOperations).where(eq(deliveryOperations.id, id)).get()!);
    if (failure !== undefined) failureCauses.set(operation, failure);
    return operation;
  }
}
