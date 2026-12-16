import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { scheduledSends } from '../src/storage/db.js';
import { getScheduledSend } from '../src/storage/scheduledSends.js';
import { delivered, launch, schedule, setup, stdio } from './scheduledRuntimeFixtures.js';

describe('scheduled delivery crash recovery', { timeout: 20_000 }, () => {
  it.each(['before-dispatch', 'provider-pending', 'after-success'])(
    'recovers after a process crash at %s without replacing an unresolved delivery',
    async (crashPoint) => {
      const f = await setup();
      const mcp = await stdio(f.env, ['--profile', 'full']);
      let id: string;
      try {
        id = await schedule(mcp.client);
      } finally {
        await mcp.client.close();
        await mcp.transport.close();
      }
      const crashed = launch(['scheduled', 'run'], { ...f.env, FLUXMAIL_FIXTURE_CRASH_POINT: crashPoint });
      await vi.waitFor(() => expect(existsSync(path.join(f.dataDir, 'crash-point'))).toBe(true), { timeout: 8_000 });
      expect(getScheduledSend(f.ctx.db, id!)?.status).toBe('sending');
      const exited = new Promise<void>((resolve) => crashed.child.once('close', () => resolve()));
      crashed.child.kill('SIGKILL');
      await exited;
      // Advance lease expiry without waiting five wall-clock minutes after the crash.
      f.ctx.db
        .update(scheduledSends)
        .set({ claimUntil: Date.now() - 1 })
        .where(eq(scheduledSends.id, id!))
        .run();
      const recovered = launch(['scheduled', 'run'], f.env);
      await vi.waitFor(() => expect(recovered.stdout()).toContain('scheduled delivery running'), { timeout: 8_000 });
      if (crashPoint === 'provider-pending') {
        await vi.waitFor(() => expect(getScheduledSend(f.ctx.db, id!)?.status).toBe('uncertain'), { timeout: 8_000 });
      } else await delivered(f.ctx, id!);
      expect(readFileSync(path.join(f.dataDir, 'deliveries.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
    },
  );
});
