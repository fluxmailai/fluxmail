import { readFileSync } from 'node:fs';
import path from 'node:path';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Client } from '@modelcontextprotocol/client';
import { getMcpConfigForManifest } from '@anthropic-ai/mcpb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupInitialAdmin } from '../src/auth.js';
import { saveLocalInstance, saveSessionToken } from '../src/cliInstances.js';
import { createContext } from '../src/context.js';
import { cliPath, environment } from './cliStdioFixtures.js';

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
});
