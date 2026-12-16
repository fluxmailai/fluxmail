import { spawn } from 'node:child_process';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Client } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupInitialAdmin } from '../src/auth.js';
import { saveLocalInstance, saveRemoteInstance, saveSessionToken, useInstance } from '../src/cliInstances.js';
import { createContext } from '../src/context.js';
import { cliPath, environment } from './cliStdioFixtures.js';

describe('CLI stdio process integration', { timeout: 15_000 }, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('exits when the client stops reading its output, even with stdin still open', async () => {
    const env = environment();
    const context = createContext();
    try {
      const setup = await setupInitialAdmin(context.db, {
        name: 'Stdio Owner',
        email: 'stdio-owner@example.com',
        password: 'River42!',
      });
      saveLocalInstance('local');
      saveSessionToken('local', setup.session.token);
      useInstance('local');
    } finally {
      await context.registry.close();
      (context.db as unknown as { $client: { close(): void } }).$client.close();
    }

    const child = spawn(process.execPath, ['--import', 'tsx', cliPath, 'stdio'], { env, stdio: 'pipe' });
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    try {
      await new Promise<void>((resolve, reject) => {
        let stderr = '';
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
          stderr += chunk;
          if (stderr.includes('Fluxmail MCP server running on stdio')) resolve();
        });
        child.once('exit', () => reject(new Error(`stdio exited during startup: ${stderr}`)));
      });
      // The client goes away without ending stdin: the server's reply fails with EPIPE and closes the transport.
      child.stdout.destroy();
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'gone', version: '1' } },
        })}\n`,
      );
      const outcome = await Promise.race([
        exited.then(() => 'exited'),
        new Promise((resolve) => setTimeout(() => resolve('still running'), 8_000)),
      ]);
      expect(outcome).toBe('exited');
    } finally {
      child.kill();
    }
  });

  it.each([
    { name: 'local', profileArgs: ['--profile', 'read-only'], era: 'legacy' },
    { name: 'local', profileArgs: ['--profile', 'read-only'], era: 'modern' },
    { name: 'personal', profileArgs: [], era: 'modern' },
  ])(
    'completes an MCP handshake with $era protocol and local profile $name and a remote active',
    async ({ name, profileArgs, era }) => {
      const env = environment();
      const context = createContext();
      try {
        const setup = await setupInitialAdmin(context.db, {
          name: 'Stdio Owner',
          email: 'stdio-owner@example.com',
          password: 'River42!',
        });
        saveLocalInstance(name);
        saveSessionToken(name, setup.session.token);
        saveRemoteInstance('work', 'https://private.example.com');
        saveSessionToken('work', 'fms_private_remote_session');
        useInstance('work');
      } finally {
        await context.registry.close();
        (context.db as unknown as { $client: { close(): void } }).$client.close();
      }

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['--import', 'tsx', cliPath, 'stdio', ...profileArgs],
        env: Object.fromEntries(
          Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        stderr: 'pipe',
      });
      let stderr = '';
      transport.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
      const client = new Client(
        { name: 'stdio-startup-test', version: '1.0.0' },
        { versionNegotiation: { mode: era === 'modern' ? { pin: '2026-07-28' } : 'legacy' } },
      );
      try {
        await client.connect(transport);
        const tools = await client.listTools();
        expect(tools.tools.some((tool) => tool.name === 'list_accounts')).toBe(true);
        // Without a profile the connection gets the full default, including send.
        expect(tools.tools.some((tool) => tool.name === 'send_email')).toBe(!profileArgs.length);
        expect(tools.tools.some((tool) => tool.name === 'delete_emails')).toBe(false);
        const result = await client.callTool({ name: 'list_accounts', arguments: {} });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({ data: [] });
        const unknown = await client.callTool({ name: 'list_emails', arguments: { from: 'ann@example.com' } });
        expect(unknown.isError).toBe(true);
        expect(JSON.parse((unknown.content as Array<{ text: string }>)[0]!.text)).toMatchObject({
          error: 'invalid_request',
          message: expect.stringContaining('"from"'),
        });
        expect(stderr).toContain('Fluxmail MCP server running on stdio');
        expect(
          stderr.includes(
            'No permission profile selected, so this connection uses the "full" profile (mail.read, mail.drafts, mail.organize, mail.trash, mail.send).',
          ),
        ).toBe(!profileArgs.length);
        expect(stderr).not.toContain('fms_private_remote_session');
      } finally {
        await client.close();
        await transport.close();
      }
    },
  );
});
