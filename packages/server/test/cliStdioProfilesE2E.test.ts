import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Client } from '@modelcontextprotocol/client';
import { getMcpConfigForManifest } from '@anthropic-ai/mcpb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupInitialAdmin } from '../src/auth.js';
import { saveLocalInstance, saveSessionToken } from '../src/cliInstances.js';
import { createContext } from '../src/context.js';
import { cliPath, environment } from './cliStdioFixtures.js';

const runFile = promisify(execFile);
const bundleManifest = JSON.parse(
  readFileSync(new URL('../../../mcpb/manifest.template.json', import.meta.url), 'utf8'),
);

describe('CLI stdio process integration', { timeout: 15_000 }, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    { savedProfile: undefined, resolvedProfile: 'full' },
    { savedProfile: 'full', resolvedProfile: 'full' },
    { savedProfile: 'read-write', resolvedProfile: 'read-write' },
    { savedProfile: 'read-only', resolvedProfile: 'read-only' },
  ])(
    'resolves bundle profile $savedProfile to $resolvedProfile and enforces it',
    async ({ savedProfile, resolvedProfile }) => {
      const config = await getMcpConfigForManifest({
        manifest: bundleManifest,
        extensionPath: path.dirname(cliPath),
        systemDirs: {},
        userConfig: savedProfile ? { permission_profile: savedProfile } : {},
        pathSeparator: path.sep,
      });
      expect(bundleManifest.user_config.permission_profile.required).toBe(false);
      expect(config?.args?.slice(1)).toEqual(['stdio', '--profile', resolvedProfile]);

      const env = environment();
      const context = createContext();
      try {
        const setup = await setupInitialAdmin(context.db, {
          name: 'Bundle Owner',
          email: 'bundle-owner@example.invalid',
          password: 'River42!',
        });
        saveLocalInstance('local');
        saveSessionToken('local', setup.session.token);
      } finally {
        await context.registry.close();
        (context.db as unknown as { $client: { close(): void } }).$client.close();
      }

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['--import', 'tsx', cliPath, ...config!.args!.slice(1)],
        env: Object.fromEntries(
          Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        stderr: 'pipe',
      });
      const client = new Client({ name: 'bundle-permissions-test', version: '1.0.0' });
      try {
        await client.connect(transport);
        const { tools } = await client.listTools();
        const names = tools.map((tool) => tool.name);
        for (const name of ['send_email', 'forward_email', 'preview_send', 'get_delivery_operation']) {
          expect(names.includes(name)).toBe(resolvedProfile === 'full');
        }
        for (const name of [
          'create_draft',
          'get_draft',
          'update_draft',
          'delete_draft',
          'cancel_scheduled_email',
          'create_folder',
          'delete_folder',
          'rename_folder',
          'move_folder',
          'archive_emails',
          'move_emails',
          'trash_emails',
          'restore_emails',
        ]) {
          expect(names.includes(name)).toBe(resolvedProfile !== 'read-only');
        }
        expect(names).not.toContain('delete_emails');
        expect(names).not.toContain('modify_emails');
        if (resolvedProfile === 'full') {
          expect(new Set(names)).toEqual(new Set(bundleManifest.tools.map((tool: { name: string }) => tool.name)));
        }
        await expect(
          client.callTool({ name: 'delete_emails', arguments: { messageIds: ['nonexistent-fixture-message'] } }),
        ).rejects.toMatchObject({ code: -32602 });
        const accounts = await client.callTool({ name: 'list_accounts', arguments: {} });
        expect(accounts.isError).not.toBe(true);
        expect(accounts.structuredContent).toMatchObject({ data: [] });
      } finally {
        await client.close();
        await transport.close();
      }
    },
  );

  it('serves its tools from a new data directory and leaves it ready for setup', async () => {
    const env = environment();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', cliPath, 'stdio', '--profile', 'full'],
      env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      stderr: 'pipe',
    });
    let stderr = '';
    transport.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    const client = new Client({ name: 'setup-required-test', version: '1.0.0' });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(new Set(tools.map((tool) => tool.name))).toEqual(
        new Set(bundleManifest.tools.map((tool: { name: string }) => tool.name)),
      );
      const accounts = await client.callTool({ name: 'list_accounts', arguments: {} });
      expect(accounts.isError).toBe(true);
      expect(JSON.stringify(accounts.content)).toContain('Fluxmail is not set up.');
      expect(JSON.stringify(accounts.content)).not.toContain(env.FLUXMAIL_DATA_DIR!);
    } finally {
      await client.close();
      await transport.close();
    }
    expect(stderr).toContain(`Fluxmail is not set up in ${env.FLUXMAIL_DATA_DIR}.`);
    expect(existsSync(path.join(env.FLUXMAIL_DATA_DIR!, 'fluxmail.db'))).toBe(false);
    expect(existsSync(path.join(env.FLUXMAIL_DATA_DIR!, 'cli'))).toBe(false);

    await runFile(
      process.execPath,
      ['--import', 'tsx', cliPath, 'setup', '--name', 'Setup Owner', '--email', 'setup-owner@example.invalid'],
      { env: { ...env, FLUXMAIL_PASSWORD: 'River42!' }, timeout: 10_000 },
    );
    expect(existsSync(path.join(env.FLUXMAIL_DATA_DIR!, 'fluxmail.db'))).toBe(true);
  });

  it('prints one structured invalid-request error without protocol output or a new store', async () => {
    const env = environment();
    const error = await runFile(
      process.execPath,
      ['--import', 'tsx', cliPath, 'stdio', '--profile', 'private-invalid'],
      {
        env,
        timeout: 10_000,
      },
    ).then(
      () => {
        throw new Error('Expected stdio startup to fail');
      },
      (failure: Error & { code: number; stdout: string; stderr: string }) => failure,
    );

    expect(error.code).toBe(2);
    expect(error.stdout).toBe('');
    expect(JSON.parse(error.stderr.trim())).toMatchObject({
      error: { code: 'invalid_request', message: expect.stringContaining('Unknown profile') },
    });
    expect(existsSync(path.join(env.FLUXMAIL_DATA_DIR!, 'fluxmail.db'))).toBe(false);
  });
});
