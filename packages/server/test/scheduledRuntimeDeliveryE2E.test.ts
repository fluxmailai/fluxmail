import { createServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { saveRemoteInstance, saveSessionToken } from '../src/cliInstances.js';
import { scheduledSends } from '../src/storage/db.js';
import { getScheduledSend } from '../src/storage/scheduledSends.js';
import { delivered, launch, schedule, setup, stdio, stop } from './scheduledRuntimeFixtures.js';

describe('scheduled delivery process handoff', { timeout: 20_000 }, () => {
  it('an empty standalone runner stays alive and delivers work created by another stdio process', async () => {
    const f = await setup();
    const worker = launch(['scheduled', 'run'], f.env);
    await vi.waitFor(() => expect(worker.stdout()).toContain('scheduled delivery running'), { timeout: 8_000 });
    expect(worker.child.exitCode).toBeNull();
    const mcp = await stdio(f.env, ['--profile', 'full']);
    let id: string;
    try {
      id = await schedule(mcp.client);
      const response = await mcp.client.callTool({ name: 'list_scheduled_emails', arguments: {} });
      expect(response.isError).not.toBe(true);
    } finally {
      await mcp.client.close();
      await mcp.transport.close();
    }
    await delivered(f.ctx, id!);
    expect(readFileSync(path.join(f.dataDir, 'deliveries.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
    await stop(worker.child);
    expect(worker.child.signalCode).toBe('SIGTERM');
  });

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

  it('serve delivers HTTP MCP and remote CLI schedules after client disconnects and a server restart', async () => {
    const f = await setup();
    const reservation = createServer();
    await new Promise<void>((resolve) => reservation.listen(0, resolve));
    const address = reservation.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port');
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    const port = String(address.port);
    const url = `http://localhost:${port}`;
    const env = { ...f.env, FLUXMAIL_PORT: port };
    const server = launch(['serve'], env);
    await vi.waitFor(() => expect(server.stdout()).toContain('Fluxmail listening'), { timeout: 8_000 });
    const client = new Client({ name: 'remote-scheduler-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${f.key}` } },
    });
    await client.connect(transport);
    const httpId = await schedule(client);
    await client.close();
    await delivered(f.ctx, httpId);

    const clientDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-remote-scheduler-'));
    vi.stubEnv('FLUXMAIL_DATA_DIR', clientDir);
    saveRemoteInstance('remote', url);
    saveSessionToken('remote', f.key);
    vi.stubEnv('FLUXMAIL_DATA_DIR', f.dataDir);
    const remote = launch(
      [
        '--instance',
        'remote',
        '--mail-account',
        'acct_fixture',
        'emails',
        'send',
        '--to',
        'recipient@example.com',
        '--subject',
        'Remote fixture',
        '--body',
        'Controlled delivery',
        '--idempotency-key',
        'remote-fixture',
        '--send-at',
        new Date(Date.now() + 6_000).toISOString(),
      ],
      { ...f.env, FLUXMAIL_DATA_DIR: clientDir },
    );
    await vi.waitFor(() => expect(remote.child.exitCode).not.toBeNull(), { timeout: 8_000 });
    expect(remote.child.exitCode, remote.stderr()).toBe(0);
    const cliId = JSON.parse(remote.stdout()).data.scheduleId as string;
    expect(cliId).toMatch(/^sch_/);
    await stop(server.child);
    expect(getScheduledSend(f.ctx.db, cliId)?.status).toBe('pending');
    const restarted = launch(['serve'], env);
    await vi.waitFor(() => expect(restarted.stdout()).toContain('Fluxmail listening'), { timeout: 8_000 });
    await delivered(f.ctx, cliId);
    expect(readFileSync(path.join(f.dataDir, 'deliveries.jsonl'), 'utf8').trim().split('\n')).toHaveLength(2);
    // The shipped deployment uses this same single serve process and allows its shutdown deadline.
    const compose = readFileSync(new URL('../../../docker-compose.yml', import.meta.url), 'utf8');
    const dockerfile = readFileSync(new URL('../../../Dockerfile', import.meta.url), 'utf8');
    expect(compose).toContain('stop_grace_period: 45s');
    expect(dockerfile).toContain('CMD ["serve"]');
  });
});
