import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cliMailFixture, runCli } from './cliMailFixtures.js';

describe('CLI mail process integration', { timeout: 15_000 }, () => {
  const { dataDir, provider, listen, close } = cliMailFixture();

  beforeAll(listen);

  afterAll(close);

  it('schedules, lists, and cancels through the real service and persistence layer', async () => {
    const sendAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const scheduled = await runCli(dataDir, [
      'emails',
      'send',
      '--to',
      'recipient@example.com',
      '--subject',
      'scheduled E2E',
      '--body',
      'scheduled body',
      '--send-at',
      sendAt,
      '--idempotency-key',
      'schedule-e2e',
    ]);
    expect(scheduled.status, scheduled.stderr).toBe(0);
    const scheduleId = (JSON.parse(scheduled.stdout) as { data: { scheduleId: string } }).data.scheduleId;
    expect(scheduleId).toMatch(/^sch_/);
    expect(provider.createDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        to: [{ email: 'recipient@example.com' }],
        subject: 'scheduled E2E',
        body: { text: 'scheduled body' },
      }),
    );

    const listed = await runCli(dataDir, ['scheduled', 'list']);
    expect(listed.status, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout)).toMatchObject({ data: [{ scheduleId, status: 'pending' }] });

    const canceled = await runCli(dataDir, ['scheduled', 'cancel', scheduleId]);
    expect(canceled.status, canceled.stderr).toBe(0);
    expect(JSON.parse(canceled.stdout)).toEqual({
      data: { scheduleId, draftId: 'draft_e2e', draftKept: true },
    });
  });
});
