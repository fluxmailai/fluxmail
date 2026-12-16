import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createScheduledSend, getScheduledSend } from '../src/storage/scheduledSends.js';
import { setup, stdio } from './scheduledRuntimeFixtures.js';

describe('scheduled delivery over stdio', { timeout: 20_000 }, () => {
  it.each([{ args: [] }, { args: ['--profile', 'read-only'] }, { args: ['--account', 'acct_fixture'] }])(
    'stdio %j leaves overdue schedules untouched and permits scoped inspection',
    async ({ args }) => {
      const f = await setup();
      const row = createScheduledSend(f.ctx.db, {
        accountId: 'acct_fixture',
        draftId: 'overdue',
        sendAt: Date.now() - 1_000,
      });
      const mcp = await stdio(f.env, args);
      try {
        const response = await mcp.client.callTool({ name: 'list_scheduled_emails', arguments: {} });
        expect(response.isError).not.toBe(true);
        expect(
          (response.structuredContent as { data: { scheduleId: string }[] }).data.map((send) => send.scheduleId),
        ).toContain(row.id);
        expect(getScheduledSend(f.ctx.db, row.id)).toMatchObject({ status: 'pending', claimToken: null });
        expect(existsSync(path.join(f.dataDir, 'deliveries.jsonl'))).toBe(false);
        expect(mcp.stderr()).toContain('Delivery requires');
      } finally {
        await mcp.client.close();
        await mcp.transport.close();
      }
    },
  );
});
