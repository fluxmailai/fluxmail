import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { EmailError, markUnsent } from '@fluxmail/core';
import { accounts, deliveryOperations, openDb, scheduledSends } from '../src/storage/db.js';
import { createScheduledSend, markSent } from '../src/storage/scheduledSends.js';
import {
  DeliveryCoordinator,
  deliveryFailure,
  refuseBeforeSend,
  wasRefusedBeforeSend,
  wasReplayed,
} from '../src/service/deliveryCoordinator.js';

describe('delivery operations', () => {
  it("lists a member's recent sends from one account that succeeded or are going out", async () => {
    const db = openDb(':memory:');
    const coordinator = new DeliveryCoordinator(db);
    const send = (
      key: string,
      extra: Record<string, unknown> = {},
      deliver = async () => ({ id: key, threadId: 't' }),
    ) =>
      coordinator.run(
        {
          principalId: 'credential_1',
          memberId: 'member_1',
          accountId: 'acct_1',
          key,
          kind: 'send' as const,
          request: { key },
          ...extra,
        },
        deliver,
      );
    await send('mine');
    await send('own-key');
    await send('other-member', { principalId: 'credential_2', memberId: 'member_2' });
    await send('other-account', { accountId: 'acct_2' });
    await send('a-forward', { kind: 'forward' as const });
    await send('failed', {}, async () => {
      throw new EmailError('invalid_request', 'Rejected.');
    });
    await send('uncertain', {}, async () => {
      throw new EmailError('provider_unavailable', 'socket closed after DATA');
    });
    await send('old');
    db.update(deliveryOperations)
      .set({ createdAt: Date.now() - 20 * 60_000 })
      .where(eq(deliveryOperations.idempotencyKey, 'old'))
      .run();
    // Two sends still marked as going out: one with a recent heartbeat, one whose process is gone.
    await send('in-flight');
    await send('stuck');
    db.update(deliveryOperations)
      .set({ status: 'sending' })
      .where(eq(deliveryOperations.idempotencyKey, 'in-flight'))
      .run();
    db.update(deliveryOperations)
      .set({ status: 'sending', updatedAt: Date.now() - 6 * 60_000 })
      .where(eq(deliveryOperations.idempotencyKey, 'stuck'))
      .run();

    const since = Date.now() - 10 * 60_000;
    expect(
      coordinator
        .sendsSince('member_1', 'acct_1', since)
        .map((sent) => sent.key)
        .sort(),
    ).toEqual(['in-flight', 'mine', 'own-key']);
  });

  it('records a delivery refused before sending as failed, whatever its error code', async () => {
    const coordinator = new DeliveryCoordinator(openDb(':memory:'));
    const input = {
      principalId: 'credential_1',
      memberId: 'member_1',
      accountId: 'acct_1',
      key: 'refused',
      kind: 'send' as const,
      request: { subject: 'one' },
    };
    const refused = await coordinator.run(input, async () => {
      throw refuseBeforeSend(new EmailError('idempotency_conflict', 'Refused.'));
    });
    expect(refused.status).toBe('failed');
    expect(wasRefusedBeforeSend(deliveryFailure(refused)?.cause)).toBe(true);
    // The same error without the mark has an unknown outcome.
    const unmarked = await coordinator.run({ ...input, key: 'unmarked' }, async () => {
      throw new EmailError('idempotency_conflict', 'Refused.');
    });
    expect(unmarked.status).toBe('uncertain');
    // A retry of the refused key returns the failed delivery and sends nothing.
    const deliver = vi.fn(async () => ({ id: 'sent_1', threadId: 't' }));
    expect((await coordinator.run(input, deliver)).status).toBe('failed');
    expect(deliver).not.toHaveBeenCalled();
    expect(coordinator.sendsSince('member_1', 'acct_1', 0)).toEqual([]);
  });

  it.each([
    ['auth_expired', 'The account needs to be connected again. The message was not sent.'],
    ['rate_limited', 'The mail provider is rate limiting requests. Try again later. The message was not sent.'],
    ['not_found', 'The draft or original message was not found.'],
  ] as const)('explains a delivery that failed with %s', async (code, message) => {
    const operation = await new DeliveryCoordinator(openDb(':memory:')).run(
      {
        principalId: 'credential_1',
        memberId: 'member_1',
        accountId: 'acct_1',
        key: code,
        kind: 'send',
        request: {},
      },
      vi.fn().mockRejectedValue(new EmailError(code, 'private detail')),
    );
    expect(operation).toMatchObject({ status: 'failed', error: { code, message } });
  });

  it('replays one confirmed result without calling the provider again', async () => {
    const db = openDb(':memory:');
    const coordinator = new DeliveryCoordinator(db);
    const deliver = vi.fn(async () => ({ id: 'sent_1', threadId: 'thread_1' }));
    const input = {
      principalId: 'credential_1',
      memberId: 'member_1',
      accountId: 'acct_1',
      key: 'stable-key',
      kind: 'send' as const,
      request: { subject: 'private subject' },
    };
    const first = await coordinator.run(input, deliver);
    db.update(deliveryOperations)
      .set({ createdAt: Date.now() - 25 * 60 * 60_000, updatedAt: Date.now() - 25 * 60 * 60_000 })
      .where(eq(deliveryOperations.id, first.operationId))
      .run();
    const replay = await coordinator.run(input, deliver);
    expect(first.status).toBe('succeeded');
    expect(replay).toEqual(first);
    expect(deliver).toHaveBeenCalledOnce();
    await expect(coordinator.run({ ...input, request: { subject: 'different' } }, deliver)).rejects.toMatchObject({
      code: 'idempotency_conflict',
    });
  });

  it('holds ambiguous outcomes and does not retry them', async () => {
    const coordinator = new DeliveryCoordinator(openDb(':memory:'));
    const deliver = vi.fn().mockRejectedValue(new EmailError('provider_unavailable', 'socket closed after DATA'));
    const input = {
      principalId: 'credential_1',
      memberId: 'member_1',
      accountId: 'acct_1',
      key: 'send-2',
      kind: 'send' as const,
      request: {},
    };
    const first = await coordinator.run(input, deliver);
    const replay = await coordinator.run(input, deliver);
    expect(first).toMatchObject({ status: 'uncertain', error: { code: 'provider_unavailable' } });
    expect(replay).toEqual(first);
    expect(deliver).toHaveBeenCalledOnce();
    // Only the read-back of the earlier outcome is marked, so telemetry can tell it from a new attempt.
    expect(wasReplayed(first)).toBe(false);
    expect(wasReplayed(replay)).toBe(true);
    expect(wasReplayed(coordinator.get('credential_1', 'member_1', 'acct_1', first.operationId))).toBe(false);
    expect(JSON.stringify(first)).not.toContain('socket closed');
    expect(first.error?.message).toBe(
      "Fluxmail can't confirm whether the message was sent. Check Sent before sending again.",
    );
  });

  it('keeps the error behind a failed delivery for telemetry only', async () => {
    const coordinator = new DeliveryCoordinator(openDb(':memory:'));
    const cause = new EmailError('provider_unavailable', 'socket closed after DATA', undefined, {
      provider: 'imap',
      phase: 'smtp',
      reason: 'connection_reset',
    });
    const input = {
      principalId: 'credential_1',
      memberId: 'member_1',
      accountId: 'acct_1',
      key: 'send-cause',
      kind: 'send' as const,
      request: {},
    };
    const first = await coordinator.run(input, vi.fn().mockRejectedValue(cause));
    expect(deliveryFailure(first)).toEqual({ errorCode: 'uncertain', cause });
    expect(JSON.stringify(first)).not.toContain('connection_reset');
    // A replay has no error from this process to report.
    const replay = await coordinator.run(input, vi.fn());
    expect(deliveryFailure(replay)).toEqual({ errorCode: 'uncertain', cause: undefined });
    const sent = await coordinator.run(
      { ...input, key: 'send-ok' },
      vi.fn(async () => ({ id: 'sent_1', threadId: 'thread_1' })),
    );
    expect(deliveryFailure(sent)).toBeUndefined();
  });

  it('keeps the error behind a schedule that could not be created', async () => {
    const coordinator = new DeliveryCoordinator(openDb(':memory:'));
    const cause = new EmailError('provider_unavailable', 'draft save failed', undefined, {
      provider: 'imap',
      phase: 'connect',
      reason: 'connection_reset',
    });
    const operation = await coordinator.schedule(
      {
        principalId: 'credential_1',
        memberId: 'member_1',
        accountId: 'acct_1',
        key: 'schedule-cause',
        request: {},
      },
      vi.fn().mockRejectedValue(cause),
    );
    expect(deliveryFailure(operation)).toEqual({ errorCode: 'uncertain', cause });
  });

  it('marks only read-backs of an outcome an earlier request already returned as replayed', async () => {
    const db = openDb(':memory:');
    const coordinator = new DeliveryCoordinator(db);
    const input = {
      principalId: 'credential_1',
      memberId: 'member_1',
      accountId: 'acct_1',
      key: 'stopped-process',
      kind: 'send' as const,
      request: {},
    };
    // A process that stopped mid-send leaves the row `sending` and never reports it.
    const sending = await coordinator.run(input, async () => ({ id: 'sent_1', threadId: 't' }));
    db.update(deliveryOperations)
      .set({ status: 'sending', resultJson: null, updatedAt: Date.now() - 6 * 60_000 })
      .where(eq(deliveryOperations.id, sending.operationId))
      .run();
    const firstLook = await coordinator.run(input, vi.fn());
    expect(firstLook.status).toBe('uncertain');
    expect(wasReplayed(firstLook)).toBe(false);
    const secondLook = await coordinator.run(input, vi.fn());
    expect(secondLook).toEqual(firstLook);
    expect(wasReplayed(secondLook)).toBe(true);
  });

  it('leaves a status lookup of a stopped send for the next delivery request to count', async () => {
    const db = openDb(':memory:');
    const coordinator = new DeliveryCoordinator(db);
    const input = {
      principalId: 'credential_1',
      memberId: 'member_1',
      accountId: 'acct_1',
      key: 'looked-up',
      kind: 'send' as const,
      request: {},
    };
    const sending = await coordinator.run(input, async () => ({ id: 'sent_1', threadId: 't' }));
    db.update(deliveryOperations)
      .set({ status: 'sending', resultJson: null, updatedAt: Date.now() - 6 * 60_000 })
      .where(eq(deliveryOperations.id, sending.operationId))
      .run();
    // The lookup shows the stopped send as uncertain without recording it.
    expect(coordinator.get('credential_1', 'member_1', 'acct_1', sending.operationId).status).toBe('uncertain');
    expect(
      db.select().from(deliveryOperations).where(eq(deliveryOperations.id, sending.operationId)).get()?.status,
    ).toBe('sending');
    const retry = await coordinator.run(input, vi.fn());
    expect(retry.status).toBe('uncertain');
    expect(wasReplayed(retry)).toBe(false);
    expect(wasReplayed(await coordinator.run(input, vi.fn()))).toBe(true);
  });

  it('stops counting a schedule creation that stopped while sending as a waiting schedule', async () => {
    const { db, coordinator, schedule } = scheduling();
    const since = Date.now() - 60_000;
    const stalled = schedule('stalled', () => new Promise(() => undefined));
    await new Promise((resolve) => setImmediate(resolve));
    expect(coordinator.deliverySince('member_1', 'acct_1', since, 'card')).toBe('scheduled');
    db.update(deliveryOperations)
      .set({ updatedAt: Date.now() - 6 * 60_000 })
      .where(eq(deliveryOperations.idempotencyKey, 'stalled'))
      .run();
    expect(coordinator.deliverySince('member_1', 'acct_1', since, 'card')).toBeUndefined();
    void stalled;
  });

  it('marks a repeated schedule whose creation failed as replayed', async () => {
    const coordinator = new DeliveryCoordinator(openDb(':memory:'));
    const input = { principalId: 'credential_1', memberId: 'member_1', accountId: 'acct_1', key: 'k', request: {} };
    const create = vi.fn().mockRejectedValue(new EmailError('provider_unavailable', 'draft save failed'));
    const first = await coordinator.schedule(input, create);
    expect(first.status).toBe('uncertain');
    const repeated = await coordinator.schedule(input, create);
    expect(repeated).toEqual(first);
    expect(wasReplayed(repeated)).toBe(true);
    expect(create).toHaveBeenCalledOnce();
  });

  it('marks a repeated schedule as replayed only until it fires', async () => {
    const { db, schedule } = scheduling();
    const queued = await schedule('repeat');
    expect(wasReplayed(queued)).toBe(false);
    const repeated = await schedule('repeat');
    expect(repeated).toEqual(queued);
    expect(wasReplayed(repeated)).toBe(true);
    // Firing ends uncertain without a request to report it, so the next repeat is the first to show it.
    db.update(deliveryOperations)
      .set({ status: 'uncertain' })
      .where(eq(deliveryOperations.id, queued.operationId))
      .run();
    const afterFiring = await schedule('repeat');
    expect(afterFiring.status).toBe('uncertain');
    expect(wasReplayed(afterFiring)).toBe(false);
  });

  it('can fail definitely and scopes status to the member and account', async () => {
    const coordinator = new DeliveryCoordinator(openDb(':memory:'));
    const input = {
      principalId: 'credential_1',
      memberId: 'member_1',
      accountId: 'acct_1',
      key: 'send-3',
      kind: 'send' as const,
      request: {},
    };
    const operation = await coordinator.run(input, async () => {
      throw new EmailError('invalid_request', 'bad recipient');
    });
    expect(operation.status).toBe('failed');
    expect(operation.error).toEqual({
      code: 'invalid_request',
      message: 'The mail provider rejected this message. Check its recipients and attachments.',
    });
    expect(JSON.stringify(operation)).not.toContain('bad recipient');
    expect(coordinator.get('credential_2', 'member_1', 'acct_1', operation.operationId)).toEqual(operation);
    expect(() => coordinator.get('credential_2', 'member_2', 'acct_1', operation.operationId)).toThrow(/not found/i);
    expect(() => coordinator.get('credential_1', 'member_1', 'acct_2', operation.operationId)).toThrow(/not found/i);
  });

  it('explains a canceled scheduled send', () => {
    const coordinator = new DeliveryCoordinator(openDb(':memory:'));
    coordinator.queueScheduled('acct_1', 'schedule_1', 'draft_1');
    coordinator.cancelScheduled('acct_1', 'schedule_1');
    expect(coordinator.findScheduled('acct_1', 'schedule_1')).toMatchObject({
      status: 'failed',
      error: { code: 'canceled', message: 'The scheduled send was canceled.' },
    });
  });

  /** A coordinator over a store with one mailbox, and a way to schedule from it as member_1. */
  function scheduling() {
    const db = openDb(':memory:');
    db.insert(accounts)
      .values({ id: 'acct_1', provider: 'gmail', email: 'me@example.com', status: 'active', createdAt: Date.now() })
      .run();
    const coordinator = new DeliveryCoordinator(db);
    let drafts = 0;
    const schedule = (key: string, create?: () => Promise<{ scheduleId: string }>) =>
      coordinator.schedule(
        { principalId: 'credential_1', memberId: 'member_1', accountId: 'acct_1', key, request: { key } },
        create ??
          (async () => ({
            scheduleId: createScheduledSend(db, { accountId: 'acct_1', draftId: `d${++drafts}`, sendAt: Date.now() })
              .id,
          })),
      );
    return { db, coordinator, schedule };
  }

  it('counts waiting schedules, but not canceled, failed or scheduler-owned ones', async () => {
    const { coordinator, schedule } = scheduling();
    const since = Date.now();
    const hash = (matchHash: string, draftId?: string) => ({ matchHash, ...(draftId ? { draftId } : {}) });
    // A schedule that fires without its own row gets one from the scheduler, with no member.
    coordinator.queueScheduled('acct_1', 'schedule_0', 'draft_0');
    // A schedule whose draft may or may not exist, but that has no schedule to send it.
    expect(
      await schedule('k0', async () => {
        throw new EmailError('provider_unavailable', 'socket closed');
      }),
    ).toMatchObject({ status: 'uncertain' });
    expect(coordinator.deliverySince('member_1', 'acct_1', since, 'card')).toBeUndefined();

    const { scheduleId } = await schedule('k1');
    coordinator.setMatchHash('credential_1', 'k1', 'hash_1');
    expect(coordinator.deliverySince('member_1', 'acct_1', since, 'card')).toBe('scheduled');
    expect(coordinator.deliverySince('member_1', 'acct_1', since, 'card', hash('hash_1'))).toBe('scheduled');
    expect(coordinator.deliverySince('member_1', 'acct_1', since, 'card', hash('hash_2'))).toBeUndefined();
    expect(coordinator.deliverySince('member_2', 'acct_1', since, 'card', hash('hash_1'))).toBeUndefined();
    expect(coordinator.deliverySince('member_1', 'acct_2', since, 'card', hash('hash_1'))).toBeUndefined();
    // A card issued after the schedule was made still yields to it, unless the card sends its draft.
    const later = Date.now() + 1;
    expect(coordinator.deliverySince('member_1', 'acct_1', later, 'card', hash('hash_1'))).toBe('scheduled');
    expect(coordinator.deliverySince('member_1', 'acct_1', later, 'card', hash('hash_1', 'd1'))).toBeUndefined();
    expect(coordinator.deliverySince('member_1', 'acct_1', since, 'card', hash('hash_1', 'd1'))).toBe('scheduled');
    // Editing the scheduled draft replaces its digest, but not that of another draft.
    coordinator.setDraftMatchHash('acct_1', 'd2', 'hash_3');
    coordinator.setDraftMatchHash('acct_1', 'd1', 'hash_2');
    expect(coordinator.deliverySince('member_1', 'acct_1', since, 'card', hash('hash_1'))).toBeUndefined();
    expect(coordinator.deliverySince('member_1', 'acct_1', later, 'card', hash('hash_2'))).toBe('scheduled');

    coordinator.cancelScheduled('acct_1', scheduleId!);
    expect(coordinator.deliverySince('member_1', 'acct_1', since, 'card', hash('hash_2'))).toBeUndefined();
    // A canceled schedule's digest no longer follows its draft.
    coordinator.setDraftMatchHash('acct_1', 'd1', 'hash_4');
    expect(coordinator.deliverySince('member_1', 'acct_1', since, 'card', hash('hash_4'))).toBeUndefined();
  });

  it('counts an older schedule from when it starts firing, and one without a digest only then', async () => {
    const { db, coordinator, schedule } = scheduling();
    const queued = await schedule('k1');
    const legacy = await schedule('k2');
    coordinator.setMatchHash('credential_1', 'k1', 'hash_1');
    const yesterday = Date.now() - 24 * 60 * 60_000;
    db.update(deliveryOperations).set({ createdAt: yesterday, updatedAt: yesterday }).run();
    const since = Date.now();
    const sameAs = (matchHash: string) => coordinator.deliverySince('member_1', 'acct_1', since, 'card', { matchHash });
    // While they wait, the one from before the digest existed can't be matched.
    expect(sameAs('hash_1')).toBe('scheduled');
    expect(sameAs('hash_2')).toBeUndefined();
    const deliver = vi.fn(async () => ({ id: 'sent_1', threadId: 'thread_1' }));
    const fire = async (operation: typeof queued) => {
      await coordinator.fireScheduled('acct_1', 'draft', operation.scheduleId!, async () => undefined, deliver);
      markSent(db, operation.scheduleId!, { id: 'sent_1', threadId: 'thread_1' });
    };
    // The scheduler claims the first one, which counts before its operation changes.
    db.update(scheduledSends).set({ status: 'sending' }).where(eq(scheduledSends.id, queued.scheduleId!)).run();
    expect(sameAs('hash_1')).toBe('sent');
    await fire(queued);
    expect(sameAs('hash_1')).toBe('sent');
    expect(sameAs('hash_2')).toBeUndefined();
    // Once it fires, a schedule without a digest counts as the same email.
    await fire(legacy);
    expect(sameAs('hash_2')).toBe('sent');
    expect(coordinator.deliverySince('member_1', 'acct_1', since, 'card')).toBe('sent');
    expect(
      coordinator.deliverySince('member_1', 'acct_1', Date.now() + 1, 'card', { matchHash: 'hash_1' }),
    ).toBeUndefined();
  });

  it('holds a scheduled send after a lost worker instead of dispatching it again', async () => {
    const coordinator = new DeliveryCoordinator(openDb(':memory:'));
    const queued = coordinator.queueScheduled('acct_1', 'schedule_1', 'draft_1');
    expect(coordinator.get('credential_2', 'member_2', 'acct_1', queued.operationId)).toEqual(queued);
    expect(() => coordinator.get('credential_2', 'member_2', 'acct_2', queued.operationId)).toThrow(/not found/i);
    const deliver = vi.fn(async () => ({ id: 'sent_1', threadId: 'thread_1' }));
    const preflight = vi.fn(async () => undefined);
    const first = await coordinator.fireScheduled('acct_1', 'draft_1', 'schedule_1', preflight, deliver);
    const replay = await coordinator.fireScheduled('acct_1', 'draft_1', 'schedule_1', preflight, deliver);
    expect(first.status).toBe('succeeded');
    expect(replay.status).toBe('succeeded');
    expect(preflight).toHaveBeenCalledOnce();
    expect(deliver).toHaveBeenCalledOnce();
  });

  it('leaves a scheduled operation queued after a transient preflight failure', async () => {
    const coordinator = new DeliveryCoordinator(openDb(':memory:'));
    const queued = coordinator.queueScheduled('acct_1', 'schedule_retry', 'draft_1');
    const preflight = vi
      .fn()
      .mockRejectedValueOnce(new EmailError('rate_limited', 'Gmail rejected draft lookup before send'))
      .mockResolvedValueOnce(undefined);
    const deliver = vi.fn(async () => ({ id: 'sent_1', threadId: 'thread_1' }));
    await expect(
      coordinator.fireScheduled('acct_1', 'draft_1', 'schedule_retry', preflight, deliver),
    ).rejects.toMatchObject({ code: 'rate_limited' });
    expect(coordinator.get('credential_1', 'member_1', 'acct_1', queued.operationId).status).toBe('queued');
    expect(deliver).not.toHaveBeenCalled();
    const retried = await coordinator.fireScheduled('acct_1', 'draft_1', 'schedule_retry', preflight, deliver);
    expect(retried.status).toBe('succeeded');
    expect(deliver).toHaveBeenCalledOnce();
  });

  it("fails a scheduled operation whose draft the mail server's replies make unreadable", async () => {
    const coordinator = new DeliveryCoordinator(openDb(':memory:'));
    const queued = coordinator.queueScheduled('acct_1', 'schedule_unreadable', 'draft_1');
    const preflight = vi.fn().mockRejectedValue(
      new EmailError('provider_unavailable', "Fluxmail couldn't read this message.", undefined, {
        provider: 'imap',
        phase: 'fetch',
        reason: 'message_unreadable',
      }),
    );
    const deliver = vi.fn(async () => ({ id: 'sent_1', threadId: 'thread_1' }));
    await expect(
      coordinator.fireScheduled('acct_1', 'draft_1', 'schedule_unreadable', preflight, deliver),
    ).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(coordinator.get('credential_1', 'member_1', 'acct_1', queued.operationId)).toMatchObject({
      status: 'failed',
      error: { code: 'provider_unavailable' },
    });
    expect(deliver).not.toHaveBeenCalled();
  });

  it('retries a confirmed provider rejection but holds an ambiguous scheduled send', async () => {
    const coordinator = new DeliveryCoordinator(openDb(':memory:'));
    const preflight = vi.fn(async () => undefined);
    const rejected = vi
      .fn()
      .mockRejectedValueOnce(new EmailError('rate_limited', 'Gmail returned 429'))
      .mockResolvedValueOnce({ id: 'sent_1', threadId: 'thread_1' });
    const queued = coordinator.queueScheduled('acct_1', 'schedule_429', 'draft_1');
    await expect(
      coordinator.fireScheduled('acct_1', 'draft_1', 'schedule_429', preflight, rejected),
    ).rejects.toMatchObject({ code: 'rate_limited' });
    expect(coordinator.get('credential_1', 'member_1', 'acct_1', queued.operationId).status).toBe('queued');
    expect((await coordinator.fireScheduled('acct_1', 'draft_1', 'schedule_429', preflight, rejected)).status).toBe(
      'succeeded',
    );

    coordinator.queueScheduled('acct_1', 'schedule_ambiguous', 'draft_2');
    const ambiguous = vi.fn().mockRejectedValue(new EmailError('provider_unavailable', 'socket closed'));
    expect(
      (await coordinator.fireScheduled('acct_1', 'draft_2', 'schedule_ambiguous', preflight, ambiguous)).status,
    ).toBe('uncertain');
    await coordinator.fireScheduled('acct_1', 'draft_2', 'schedule_ambiguous', preflight, ambiguous);
    expect(ambiguous).toHaveBeenCalledOnce();
  });

  it('queues a scheduled send again when it was never sent, unless it can never succeed', async () => {
    const coordinator = new DeliveryCoordinator(openDb(':memory:'));
    const preflight = vi.fn(async () => undefined);
    const fire = (schedule: string, deliver: () => Promise<{ id: string; threadId: string }>) =>
      coordinator.fireScheduled('acct_1', 'draft_1', schedule, preflight, deliver);
    const deliver = vi
      .fn()
      .mockRejectedValueOnce(markUnsent(new EmailError('provider_unavailable', 'SMTP connection refused')))
      .mockResolvedValueOnce({ id: 'sent_1', threadId: 'thread_1' });
    await expect(fire('schedule_down', deliver)).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(coordinator.findScheduled('acct_1', 'schedule_down')?.status).toBe('queued');
    expect((await fire('schedule_down', deliver)).status).toBe('succeeded');
    expect(deliver).toHaveBeenCalledTimes(2);

    const gone = vi.fn().mockRejectedValue(markUnsent(new EmailError('not_found', 'No draft')));
    expect((await fire('schedule_gone', gone)).status).toBe('failed');
  });

  it('does not resend a claimed schedule after a process restart', async () => {
    const dbPath = path.join(mkdtempSync(path.join(tmpdir(), 'fluxmail-delivery-restart-')), 'fluxmail.db');
    const first = openDb(dbPath);
    const queued = new DeliveryCoordinator(first).queueScheduled('acct_1', 'schedule_restart', 'draft_1');
    first
      .update(deliveryOperations)
      .set({ status: 'sending' })
      .where(eq(deliveryOperations.id, queued.operationId))
      .run();
    (first as unknown as { $client: { close(): void } }).$client.close();

    const reopened = openDb(dbPath);
    const deliver = vi.fn(async () => ({ id: 'sent_1', threadId: 'thread_1' }));
    const outcome = await new DeliveryCoordinator(reopened).fireScheduled(
      'acct_1',
      'draft_1',
      'schedule_restart',
      async () => undefined,
      deliver,
    );
    expect(outcome.status).toBe('uncertain');
    expect(deliver).not.toHaveBeenCalled();
    (reopened as unknown as { $client: { close(): void } }).$client.close();
  });

  it('backfills the member when migrating existing delivery operations', () => {
    const dbPath = path.join(mkdtempSync(path.join(tmpdir(), 'fluxmail-delivery-member-')), 'fluxmail.db');
    const first = openDb(dbPath);
    const sqlite = (
      first as unknown as { $client: { exec(sql: string): void; pragma(sql: string): void; close(): void } }
    ).$client;
    sqlite.exec(`
      INSERT INTO members (id, name, role, status, created_at)
      VALUES ('member_1', 'Member', 'admin', 'active', 1);
      INSERT INTO member_sessions (id, member_id, token_hash, device_name, created_at, expires_at, last_used_at)
      VALUES ('session_old', 'member_1', 'hash_old', 'test', 1, 9999999999999, 1);
      ALTER TABLE delivery_operations DROP COLUMN member_id;
      ALTER TABLE scheduled_sends DROP COLUMN next_attempt_at;
      INSERT INTO delivery_operations
        (id, principal_id, idempotency_key, request_hash, account_id, kind, status, created_at, updated_at)
      VALUES ('dop_old', 'session_old', 'key_old', 'hash', 'acct_1', 'send', 'succeeded', 1, 1);
    `);
    sqlite.pragma('user_version = 4');
    sqlite.close();

    const reopened = openDb(dbPath);
    expect(new DeliveryCoordinator(reopened).get('session_new', 'member_1', 'acct_1', 'dop_old').status).toBe(
      'succeeded',
    );
    (reopened as unknown as { $client: { close(): void } }).$client.close();
  });
});
