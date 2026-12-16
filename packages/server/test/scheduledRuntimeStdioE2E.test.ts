import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { setup, stdio } from './scheduledRuntimeFixtures.js';

describe('scheduled delivery over stdio', { timeout: 20_000 }, () => {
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
});
