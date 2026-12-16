// Shared setup for the scheduled delivery process tests. Importing this module
// registers its cleanup hook in the importing test file.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Client } from '@modelcontextprotocol/client';
import { eq } from 'drizzle-orm';
import { afterEach, expect, vi } from 'vitest';
import { setupInitialAdmin } from '../src/auth.js';
import { createContext, type AppContext } from '../src/context.js';
import { saveLocalInstance, saveSessionToken } from '../src/cliInstances.js';
import { accounts, scheduledSends } from '../src/storage/db.js';
import { createApiKey } from '../src/storage/apiKeys.js';
import { getScheduledSend } from '../src/storage/scheduledSends.js';
import { FULL_PERMISSION_POLICY } from '../src/permissions.js';
import { shutdownLogging } from '../src/logging.js';

const entry = fileURLToPath(new URL('./fixtures/scheduledRuntime.ts', import.meta.url));
const children: ChildProcess[] = [];
const contexts: AppContext[] = [];

export async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  child.kill('SIGTERM');
  const deadline = setTimeout(() => child.kill('SIGKILL'), 5_000);
  try {
    await closed;
  } finally {
    clearTimeout(deadline);
  }
}

afterEach(async () => {
  await Promise.all(children.splice(0).map(stop));
  for (const ctx of contexts.splice(0)) {
    await ctx.registry.close();
    (ctx.db as unknown as { $client: { close(): void } }).$client.close();
  }
  await shutdownLogging();
  vi.unstubAllEnvs();
});

export async function setup() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-scheduled-process-'));
  vi.stubEnv('FLUXMAIL_DATA_DIR', dataDir);
  vi.stubEnv('FLUXMAIL_ENCRYPTION_KEY', 'bc'.repeat(32));
  vi.stubEnv('FLUXMAIL_TELEMETRY', '0');
  const ctx = createContext();
  contexts.push(ctx);
  const admin = await setupInitialAdmin(ctx.db, {
    name: 'Fixture Owner',
    email: 'owner@example.com',
    password: 'River42!',
  });
  ctx.db
    .insert(accounts)
    .values({
      id: 'acct_fixture',
      provider: 'gmail',
      email: 'owner@example.com',
      ownerMemberId: admin.member.id,
      status: 'active',
      createdAt: Date.now(),
    })
    .run();
  saveLocalInstance('local');
  saveSessionToken('local', admin.session.token);
  const { key } = createApiKey(ctx.db, 'fixture', admin.member.id, FULL_PERMISSION_POLICY);
  const env = Object.fromEntries(
    Object.entries({ ...process.env, NO_UPDATE_NOTIFIER: '1' }).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  return { dataDir, ctx, env, key };
}

export function launch(args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, ['--import', 'tsx', entry, '--no-update-notifier', ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
  child.stderr!.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
  return { child, stdout: () => stdout, stderr: () => stderr };
}

export async function stdio(env: Record<string, string>, args: string[] = [], era: 'legacy' | 'modern' = 'legacy') {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', entry, '--no-update-notifier', 'stdio', ...args],
    env,
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  const client = new Client(
    { name: 'scheduled-runtime-test', version: '1.0.0' },
    { versionNegotiation: { mode: era === 'modern' ? { pin: '2026-07-28' } : 'legacy' } },
  );
  await client.connect(transport);
  return { client, transport, stderr: () => stderr };
}

export async function schedule(client: Client, delayMs = 1_000) {
  const response = await client.callTool({
    name: 'send_email',
    arguments: {
      accountId: 'acct_fixture',
      idempotencyKey: `fixture_${Date.now()}`,
      to: ['recipient@example.com'],
      subject: 'Fixture schedule',
      bodyText: 'Controlled delivery',
      sendAt: new Date(Date.now() + delayMs).toISOString(),
    },
  });
  expect(response.isError, JSON.stringify(response)).not.toBe(true);
  const data = (response.structuredContent as { data: { scheduleId: string; status: string } }).data;
  expect(data.status).toBe('queued');
  return data.scheduleId;
}

export async function delivered(ctx: AppContext, id: string) {
  await vi.waitFor(() => expect(getScheduledSend(ctx.db, id)?.status).toBe('sent'), { timeout: 8_000, interval: 50 });
}

// The cases and body of the attachment limit test, which is split across files by limit.
export const attachmentLimitCases = (['legacy', 'modern'] as const).flatMap((era) =>
  [undefined, '12'].map((limitMb) => ({ era, limitMb })),
);

export async function acceptsAttachmentsAtLimit({ era, limitMb }: (typeof attachmentLimitCases)[number]) {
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
}

// The body of the crash recovery test, which has one file per crash point.
export async function recoversAfterCrash(crashPoint: string) {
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
}
