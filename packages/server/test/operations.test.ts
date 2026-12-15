import { sharedTool } from '@fluxmail/core/mcp';
import { describe, expect, it } from 'vitest';
import { FOLDER_OPERATIONS } from '../src/operations/folders.js';
import { LABEL_OPERATIONS } from '../src/operations/labels.js';
import { operationPath, operationScopes } from '../src/operations/operation.js';

const OPERATIONS = [...FOLDER_OPERATIONS, ...LABEL_OPERATIONS];

/** An input for each operation, as the CLI passes it to a backend. A new operation needs one here. */
const INPUTS: Record<string, Array<Record<string, unknown>>> = {
  list_folders: [{ accountId: 'acct_1' }],
  create_folder: [{ accountId: 'acct_1', name: 'Projects/2026' }],
  delete_folder: [{ accountId: 'acct_1', folder: 'Projects/2026' }],
  rename_folder: [{ accountId: 'acct_1', folder: 'Projects/2025', name: '2026' }],
  move_folder: [
    { accountId: 'acct_1', folder: 'Projects/2026', parent: 'Archive' },
    { accountId: 'acct_1', folder: 'Projects/2026', parent: null },
  ],
  list_labels: [{ accountId: 'acct_1' }],
  create_label: [{ accountId: 'acct_1', name: 'Projects/2026' }],
  delete_label: [{ accountId: 'acct_1', label: 'Projects/2026' }],
};

describe('operations defined once for every interface', () => {
  it('fills a route path and escapes each parameter', () => {
    expect(
      operationPath('/api/v1/accounts/{accountId}/folders/{folderId}/move', {
        accountId: 'acct 1',
        folderId: 'Projects/2026 ?',
      }),
    ).toBe('/api/v1/accounts/acct%201/folders/Projects%2F2026%20%3F/move');
    expect(() => operationPath('/api/v1/accounts/{accountId}/folders/{folderId}', { accountId: 'acct_1' })).toThrow(
      'folderId',
    );
  });

  it('gives each operation its own tool, route and command', () => {
    for (const names of [
      OPERATIONS.map((operation) => operation.mcp.tool),
      OPERATIONS.map((operation) => operation.rest.operationId),
      OPERATIONS.map((operation) => `${operation.rest.method} ${operation.rest.path}`),
      OPERATIONS.map((operation) => operation.cli.command.join(' ')),
    ]) {
      expect(new Set(names).size).toBe(names.length);
    }
    expect(Object.keys(INPUTS).sort()).toEqual(OPERATIONS.map((operation) => operation.mcp.tool).sort());
  });

  it.each(OPERATIONS.map((operation) => [operation.mcp.tool, operation] as const))(
    'takes the permission of %s from the shared tool contract',
    (name, operation) => {
      const tool = sharedTool(name);
      expect(operationScopes(operation)).toEqual([tool.scope, tool.alsoRequires].filter(Boolean));
      // Reading needs mail.read, and every change to folders or labels needs mail.organize.
      expect(operationScopes(operation)).toEqual([name.startsWith('list_') ? 'mail.read' : 'mail.organize']);
    },
  );

  it('refuses an operation whose tool has no permission, which would leave its route open to any key', () => {
    expect(sharedTool('send_feedback').scope).toBeNull();
    expect(() => operationScopes({ mcp: { tool: 'send_feedback' } })).toThrow('has no permission');
  });

  it.each(OPERATIONS.map((operation) => [operation.rest.operationId, operation] as const))(
    'sends %s the request its route reads back as the same input',
    (_name, operation) => {
      for (const input of INPUTS[operation.mcp.tool]!) {
        const { params, body } = operation.rest.request(input);
        const inPath = [...operation.rest.path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!);
        expect(Object.keys(params).sort()).toEqual(inPath.sort());
        expect(Object.keys(operation.rest.params.shape).sort()).toEqual(inPath.sort());
        expect(body === undefined).toBe(operation.rest.body === undefined);
        if (operation.rest.body) expect(operation.rest.body.safeParse(body).success).toBe(true);
        expect(operation.rest.input({ params, body })).toEqual(input);
      }
    },
  );

  it.each(OPERATIONS.map((operation) => [operation.mcp.tool, operation] as const))(
    'sends %s the arguments its tool reads back as the same input',
    (_name, operation) => {
      for (const input of INPUTS[operation.mcp.tool]!) {
        const args = operation.mcp.arguments?.(input) ?? input;
        expect(Object.keys(args).every((key) => key in operation.mcp.inputSchema)).toBe(true);
        expect(operation.mcp.input ? operation.mcp.input(args) : args).toEqual(input);
      }
    },
  );

  it('refuses a folder or label name that a URL would read as a path step', () => {
    for (const operation of OPERATIONS) {
      const [input] = INPUTS[operation.mcp.tool]!;
      for (const key of ['folder', 'label'].filter((name) => name in input!)) {
        for (const name of ['.', '..']) {
          expect(() => operation.rest.request({ ...input, [key]: name })).toThrow(
            `The REST API can't name a ${key} called "${name}".`,
          );
        }
        expect(operation.rest.request({ ...input, [key]: '...' }).params).toBeDefined();
      }
    }
  });

  it('moves a folder to the top level only when the request says so', () => {
    const move = OPERATIONS.find((operation) => operation.mcp.tool === 'move_folder')!;
    expect(move.mcp.arguments!({ accountId: 'acct_1', folder: 'A', parent: null })).toEqual({
      accountId: 'acct_1',
      folder: 'A',
      topLevel: true,
    });
    expect(move.rest.request({ accountId: 'acct_1', folder: 'A', parent: 'B' }).body).toEqual({ parent: 'B' });
    for (const read of [
      (body: Record<string, unknown>) => move.mcp.input!({ accountId: 'acct_1', folder: 'A', ...body }),
      (body: Record<string, unknown>) => move.rest.input({ params: { accountId: 'acct_1', folderId: 'A' }, body }),
    ]) {
      expect(() => read({})).toThrow('topLevel: true');
      expect(() => read({ parent: 'B', topLevel: true })).toThrow('not both');
      expect(read({ topLevel: true })).toMatchObject({ parent: null });
    }
  });
});
