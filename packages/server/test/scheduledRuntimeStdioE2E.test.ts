import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createScheduledSend, getScheduledSend } from '../src/storage/scheduledSends.js';
import { setup, stdio } from './scheduledRuntimeFixtures.js';

describe('scheduled delivery over stdio', { timeout: 20_000 }, () => {
  it.each((['legacy', 'modern'] as const).flatMap((era) => [undefined, '12'].map((limitMb) => ({ era, limitMb }))))(
    '$era stdio accepts attachments at the configured limit ($limitMb)',
    async ({ era, limitMb }) => {
      if (limitMb === undefined) vi.stubEnv('FLUXMAIL_MAX_ATTACHMENT_MB', undefined);
      else vi.stubEnv('FLUXMAIL_MAX_ATTACHMENT_MB', limitMb);
      const { env } = await setup();
      const { client, transport } = await stdio(env, ['--profile', 'full'], era);
      try {
        const content = Buffer.alloc(Number(limitMb ?? 10) * 1024 * 1024).toString('base64');
        const draft = await client.callTool(
          {
            name: 'create_draft',
            arguments: {
              to: ['recipient@example.com'],
              bodyText: 'x'.repeat(1024 * 1024),
              attachments: [{ filename: 'attachment.bin', mimeType: 'application/octet-stream', content }],
            },
          },
          undefined,
          { timeout: 5_000 },
        );
        expect(draft.isError, JSON.stringify(draft)).not.toBe(true);
        expect(draft.structuredContent).toMatchObject({ data: { draftId: expect.any(String) } });
        expect((await client.callTool({ name: 'list_accounts', arguments: {} })).isError).not.toBe(true);
      } finally {
        await client.close();
        await transport.close();
      }
    },
  );

  it.each(['legacy', 'modern'] as const)('%s stdio reads resources and retries sends once', async (era) => {
    const { dataDir, env } = await setup();
    const { client, transport } = await stdio(env, ['--profile', 'full'], era);
    try {
      expect(client.getProtocolEra()).toBe(era);
      const draft = await client.callTool({
        name: 'create_draft',
        arguments: { to: ['recipient@example.com'], bodyText: 'Fixture' },
      });
      expect(draft.isError).not.toBe(true);
      const draftId = (draft.structuredContent as { data: { draftId: string } }).data.draftId;
      const args = { draftId, idempotencyKey: 'stdio-retry' };
      const first = await client.callTool({ name: 'send_email', arguments: args });
      const second = await client.callTool({ name: 'send_email', arguments: args });
      expect(first.isError).not.toBe(true);
      expect(second.structuredContent).toEqual(first.structuredContent);
      expect(readFileSync(path.join(dataDir, 'deliveries.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
      const attachment = await client.callTool({
        name: 'download_attachment',
        arguments: { messageId: 'm1', attachmentId: 'a1' },
      });
      const link = attachment.content.find((item) => item.type === 'resource_link') as { uri: string };
      expect(link).toBeDefined();
      expect((await client.readResource({ uri: link.uri })).contents).toEqual([
        { uri: link.uri, mimeType: 'text/plain', text: 'hi' },
      ]);
      expect(
        (await client.callTool({ name: 'send_email', arguments: { ...args, idempotencyKey: null } })).isError,
      ).toBe(true);
      await expect(client.callTool({ name: 'delete_emails', arguments: { messageIds: ['m1'] } })).rejects.toMatchObject(
        {
          code: -32602,
        },
      );
    } finally {
      await client.close();
      await transport.close();
    }
  });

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
