import { randomBytes } from 'node:crypto';
import { and, eq, lte, or, sql } from 'drizzle-orm';
import { EmailError } from '@fluxmail/core';
import { scheduledSends, type FluxmailDb } from './db.js';

export type ScheduledSendStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'uncertain' | 'canceled';

export interface ScheduledSendRow {
  id: string;
  accountId: string;
  draftId: string;
  /** Epoch milliseconds. */
  sendAt: number;
  createdAt: number;
  status: ScheduledSendStatus;
  attempts: number;
  /** Internal retry deadline, in epoch milliseconds. */
  nextAttemptAt: number;
  lastError: string | null;
  sentMessageId: string | null;
  sentThreadId: string | null;
  subject: string | null;
  toRecipients: string | null;
  claimToken: string | null;
  claimUntil: number | null;
}

type Row = typeof scheduledSends.$inferSelect;

function toRow(r: Row): ScheduledSendRow {
  return { ...r, status: r.status as ScheduledSendStatus };
}

export function createScheduledSend(
  db: FluxmailDb,
  input: { accountId: string; draftId: string; sendAt: number; subject?: string; toRecipients?: string },
): ScheduledSendRow {
  const id = `sch_${randomBytes(6).toString('hex')}`;
  const createdAt = Date.now();
  return db.transaction((tx) => {
    const existing = tx
      .select()
      .from(scheduledSends)
      .where(
        and(
          eq(scheduledSends.accountId, input.accountId),
          eq(scheduledSends.draftId, input.draftId),
          eq(scheduledSends.status, 'pending'),
        ),
      )
      .get();
    if (existing) {
      throw new EmailError(
        'invalid_request',
        `Draft ${input.draftId} is already scheduled to send at ${new Date(existing.sendAt).toISOString()}; cancel it first to reschedule`,
      );
    }
    const row = {
      id,
      accountId: input.accountId,
      draftId: input.draftId,
      sendAt: input.sendAt,
      createdAt,
      status: 'pending',
      attempts: 0,
      nextAttemptAt: 0,
      lastError: null,
      sentMessageId: null,
      sentThreadId: null,
      subject: input.subject ?? null,
      toRecipients: input.toRecipients ?? null,
      claimToken: null,
      claimUntil: null,
    };
    tx.insert(scheduledSends).values(row).run();
    return toRow(row);
  });
}

export function getScheduledSend(db: FluxmailDb, id: string): ScheduledSendRow | undefined {
  const row = db.select().from(scheduledSends).where(eq(scheduledSends.id, id)).get();
  return row ? toRow(row) : undefined;
}

/** All schedules, pending first by due time, then the rest newest-first. */
export function listScheduledSends(db: FluxmailDb, accountId?: string): ScheduledSendRow[] {
  const rows = accountId
    ? db.select().from(scheduledSends).where(eq(scheduledSends.accountId, accountId)).all()
    : db.select().from(scheduledSends).all();
  return rows.map(toRow).sort((a, b) => {
    if ((a.status === 'pending') !== (b.status === 'pending')) return a.status === 'pending' ? -1 : 1;
    return a.status === 'pending' ? a.sendAt - b.sendAt : b.createdAt - a.createdAt;
  });
}

export function listPending(db: FluxmailDb): ScheduledSendRow[] {
  return db.select().from(scheduledSends).where(eq(scheduledSends.status, 'pending')).all().map(toRow);
}

export function listActive(db: FluxmailDb): ScheduledSendRow[] {
  return db
    .select()
    .from(scheduledSends)
    .where(or(eq(scheduledSends.status, 'pending'), eq(scheduledSends.status, 'sending')))
    .all()
    .map(toRow);
}

export function findPendingByDraft(db: FluxmailDb, accountId: string, draftId: string): ScheduledSendRow | undefined {
  const row = db
    .select()
    .from(scheduledSends)
    .where(
      and(
        eq(scheduledSends.accountId, accountId),
        eq(scheduledSends.draftId, draftId),
        eq(scheduledSends.status, 'pending'),
      ),
    )
    .get();
  return row ? toRow(row) : undefined;
}

/** A schedule waiting to send or being sent for this draft, if any. */
export function findActiveByDraft(db: FluxmailDb, accountId: string, draftId: string): ScheduledSendRow | undefined {
  const row = db
    .select()
    .from(scheduledSends)
    .where(
      and(
        eq(scheduledSends.accountId, accountId),
        eq(scheduledSends.draftId, draftId),
        or(eq(scheduledSends.status, 'pending'), eq(scheduledSends.status, 'sending')),
      ),
    )
    .get();
  return row ? toRow(row) : undefined;
}

/** Records a scheduled draft's new subject and recipients after an edit. */
export function updateActiveSummary(
  db: FluxmailDb,
  accountId: string,
  draftId: string,
  summary: { subject: string | null; toRecipients: string | null },
): void {
  db.update(scheduledSends)
    .set(summary)
    .where(
      and(
        eq(scheduledSends.accountId, accountId),
        eq(scheduledSends.draftId, draftId),
        or(eq(scheduledSends.status, 'pending'), eq(scheduledSends.status, 'sending')),
      ),
    )
    .run();
}

export function markSent(db: FluxmailDb, id: string, result: { id: string; threadId: string }): void {
  db.update(scheduledSends)
    .set({ status: 'sent', sentMessageId: result.id, sentThreadId: result.threadId, lastError: null })
    .where(eq(scheduledSends.id, id))
    .run();
}

/**
 * Atomically claim a due row so only one scheduler process can dispatch it. Taking over a claim that ran out
 * counts the try that never finished, and dates a first try by when its claim ran out.
 */
export function claimScheduledSend(
  db: FluxmailDb,
  id: string,
  now: number,
  leaseMs: number,
): { row: ScheduledSendRow; token: string } | undefined {
  const token = randomBytes(12).toString('hex');
  const result = db
    .update(scheduledSends)
    .set({
      status: 'sending',
      claimToken: token,
      claimUntil: now + leaseMs,
      attempts: sql`${scheduledSends.attempts} + (${scheduledSends.status} = 'sending')`,
      nextAttemptAt: sql`CASE WHEN ${scheduledSends.status} = 'sending' AND ${scheduledSends.attempts} = 0 THEN ${scheduledSends.claimUntil} ELSE ${scheduledSends.nextAttemptAt} END`,
    })
    .where(
      and(
        eq(scheduledSends.id, id),
        lte(scheduledSends.sendAt, now),
        lte(scheduledSends.nextAttemptAt, now),
        or(
          eq(scheduledSends.status, 'pending'),
          and(eq(scheduledSends.status, 'sending'), lte(scheduledSends.claimUntil, now)),
        ),
      ),
    )
    .run();
  if (result.changes === 0) return undefined;
  return { row: getScheduledSend(db, id)!, token };
}

export function completeClaim(
  db: FluxmailDb,
  id: string,
  token: string,
  result: { id: string; threadId: string },
): void {
  db.update(scheduledSends)
    .set({
      status: 'sent',
      sentMessageId: result.id,
      sentThreadId: result.threadId,
      lastError: null,
      claimToken: null,
      claimUntil: null,
    })
    .where(and(eq(scheduledSends.id, id), eq(scheduledSends.claimToken, token), eq(scheduledSends.status, 'sending')))
    .run();
}

export function failClaim(db: FluxmailDb, id: string, token: string, error: string): void {
  db.update(scheduledSends)
    .set({ status: 'failed', lastError: error, claimToken: null, claimUntil: null })
    .where(and(eq(scheduledSends.id, id), eq(scheduledSends.claimToken, token), eq(scheduledSends.status, 'sending')))
    .run();
}

export function uncertainClaim(db: FluxmailDb, id: string, token: string, error: string): void {
  db.update(scheduledSends)
    .set({ status: 'uncertain', lastError: error, claimToken: null, claimUntil: null })
    .where(and(eq(scheduledSends.id, id), eq(scheduledSends.claimToken, token), eq(scheduledSends.status, 'sending')))
    .run();
}

/** Renew only a live claim owned by this worker. Also used immediately before dispatch. */
export function renewClaim(db: FluxmailDb, id: string, token: string, now: number, leaseMs: number): boolean {
  return (
    db
      .update(scheduledSends)
      .set({ claimUntil: now + leaseMs })
      .where(and(eq(scheduledSends.id, id), eq(scheduledSends.claimToken, token), eq(scheduledSends.status, 'sending')))
      .run().changes === 1
  );
}

/** How long after its scheduled time a message that hasn't gone out is still retried. Cloud uses the same limit. */
const RETRY_WINDOW_MS = 24 * 3_600_000;
/** Tries a message gets, about 15 minutes in all, when its first try comes near the end of its retry window or later. */
const MIN_ATTEMPTS = 6;
/** How long a try may take or be overdue, for example behind slow sends, before the worker must have been stopped. */
const STOPPED_MS = 3_600_000;

function retryDelay(attempt: number): number {
  return Math.min(30_000 * 2 ** Math.min(attempt - 1, 5), 15 * 60_000);
}

/** Whether a message whose try, claimed at `claimedAt`, just failed has no retry left. */
export function isOutOfRetries(row: ScheduledSendRow, claimedAt: number, now: number): boolean {
  const attempt = row.attempts + 1;
  if (now + retryDelay(attempt) < row.sendAt + RETRY_WINDOW_MS) return false;
  return attempt >= MIN_ATTEMPTS || now - claimedAt > STOPPED_MS;
}

/**
 * Whether a claimed message that was tried before is past its retries and must not go out now. That happens when
 * no worker ran as the retry window ended, or when tries keep stopping the worker. A message that was never tried
 * still goes out late.
 */
export function missedRetryWindow(row: ScheduledSendRow, now: number): boolean {
  if (row.attempts === 0 || now < row.sendAt + RETRY_WINDOW_MS) return false;
  return row.attempts >= MIN_ATTEMPTS || now - row.nextAttemptAt > STOPPED_MS;
}

/** Persist the attempt and its deadline in the same transaction that releases ownership. */
export function retryClaim(
  db: FluxmailDb,
  id: string,
  token: string,
  error: string,
  now = Date.now(),
): number | undefined {
  return db.transaction((tx) => {
    const row = getScheduledSend(tx, id);
    if (!row || row.claimToken !== token || row.status !== 'sending') return undefined;
    const attempt = row.attempts + 1;
    const nextAttemptAt = now + retryDelay(attempt);
    const result = tx
      .update(scheduledSends)
      .set({
        status: 'pending',
        attempts: attempt,
        nextAttemptAt,
        lastError: error,
        claimToken: null,
        claimUntil: null,
      })
      .where(and(eq(scheduledSends.id, id), eq(scheduledSends.claimToken, token), eq(scheduledSends.status, 'sending')))
      .run();
    return result.changes === 1 ? attempt : undefined;
  });
}

export function listClaimable(db: FluxmailDb, now: number): ScheduledSendRow[] {
  return db
    .select()
    .from(scheduledSends)
    .where(
      and(
        lte(scheduledSends.sendAt, now),
        lte(scheduledSends.nextAttemptAt, now),
        or(
          eq(scheduledSends.status, 'pending'),
          and(eq(scheduledSends.status, 'sending'), lte(scheduledSends.claimUntil, now)),
        ),
      ),
    )
    .all()
    .map(toRow);
}

export function markFailed(db: FluxmailDb, id: string, error: string): void {
  db.update(scheduledSends).set({ status: 'failed', lastError: error }).where(eq(scheduledSends.id, id)).run();
}

/** Record why a pending send is held (e.g. plan quota) without consuming an attempt. */
export function holdPending(db: FluxmailDb, id: string, error: string): void {
  db.update(scheduledSends)
    .set({ lastError: error })
    .where(and(eq(scheduledSends.id, id), eq(scheduledSends.status, 'pending')))
    .run();
}

/** Record a retryable failure: bump attempts, keep the row pending. */
export function recordAttempt(db: FluxmailDb, id: string, error: string): void {
  const row = db.select().from(scheduledSends).where(eq(scheduledSends.id, id)).get();
  if (!row) return;
  db.update(scheduledSends)
    .set({ attempts: row.attempts + 1, lastError: error })
    .where(eq(scheduledSends.id, id))
    .run();
}

/** Only pending schedules can be canceled; returns false otherwise. */
export function cancelScheduledSend(db: FluxmailDb, id: string): boolean {
  const result = db
    .update(scheduledSends)
    .set({ status: 'canceled' })
    .where(and(eq(scheduledSends.id, id), eq(scheduledSends.status, 'pending')))
    .run();
  return result.changes > 0;
}

export function countPending(db: FluxmailDb): { pending: number; nextSendAt?: number } {
  const rows = listActive(db);
  if (!rows.length) return { pending: 0 };
  return { pending: rows.length, nextSendAt: Math.min(...rows.map((r) => r.sendAt)) };
}
