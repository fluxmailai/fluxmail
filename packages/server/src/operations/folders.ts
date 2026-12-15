import { EmailError } from '@fluxmail/core';
import { z } from '@hono/zod-openapi';
import { accountId, accountParams, id } from '../http/params.js';
import { accountIdParam, idParam } from '../mcp/params.js';
import { folderDestination } from '../service/publicErrors.js';
import { defineOperation, type MailOperations } from './operation.js';

const folderParams = z
  .object({
    accountId,
    folderId: id
      .describe(
        'Folder ID from the folder list, or the folder name. URL-encode it, since folder IDs can contain a slash.',
      )
      .openapi({ example: 'Receipts' }),
  })
  .strict();

export const FolderSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    role: z.enum(['inbox', 'sent', 'drafts', 'trash', 'spam', 'archive', 'starred', 'all']).optional(),
    roleSource: z.enum(['user', 'extension', 'name']).optional(),
    unreadCount: z.number().int().nonnegative().optional(),
  })
  .strict()
  .openapi('Folder');

const CreateFolderRequestSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(512)
      .describe(
        'Folder name, or the full path of a subfolder with the separator the account uses in its folder names, such as Projects/2026. Missing parent folders are created too.',
      ),
  })
  .strict()
  .openapi('CreateFolderRequest');

const RenameFolderRequestSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(512)
      .describe(
        'New name for the folder itself, without its parent path. For Projects/2025, send 2026 to get Projects/2026.',
      ),
  })
  .strict()
  .openapi('RenameFolderRequest');

const MoveFolderRequestSchema = z
  .object({
    parent: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe('ID or name of the folder to move it under. Leave out when topLevel is true.'),
    topLevel: z
      .boolean()
      .optional()
      .describe('Set to true to move the folder to the top level of the account. Leave out when parent is given.'),
  })
  .strict()
  .openapi('MoveFolderRequest');

/** The folder a command names, which the URL of a REST request carries as a path step. */
function folderInPath(folder: string): string {
  // URLs read "." and "..", escaped or not, as path steps, so the request would reach another route.
  if (/^\.{1,2}$/.test(folder)) {
    throw new EmailError('invalid_request', `The REST API can't name a folder called "${folder}".`);
  }
  return folder;
}

function namedFolder(folder: string | undefined): string {
  if (!folder?.trim()) throw new EmailError('invalid_request', 'The folder name is empty.');
  return folder;
}

const listFolders = defineOperation({
  run: (service, input: { accountId?: string }) => service.listFolders(input.accountId),
  mcp: { tool: 'list_folders', inputSchema: { accountId: accountIdParam } },
  rest: {
    method: 'get',
    path: '/api/v1/accounts/{accountId}/folders',
    operationId: 'listFolders',
    summary: 'List folders',
    description: 'List folders in an email account.',
    params: accountParams,
    response: { schema: z.array(FolderSchema), description: 'Folders' },
    input: ({ params }: { params: { accountId: string } }) => ({ accountId: params.accountId }),
    request: (input) => ({ params: { accountId: input.accountId! } }),
  },
  cli: {
    command: ['folders', 'list'],
    description: 'List folders in an email account',
    input: () => ({}),
  },
});

const createFolder = defineOperation({
  run: (service, input: { accountId?: string; name: string }) => service.createFolder(input.accountId, input.name),
  mcp: {
    tool: 'create_folder',
    inputSchema: {
      accountId: accountIdParam,
      name: idParam.describe('Folder name, or the full path of a subfolder, such as Receipts or Projects/2026.'),
    },
  },
  rest: {
    method: 'post',
    path: '/api/v1/accounts/{accountId}/folders',
    operationId: 'createFolder',
    summary: 'Create a folder',
    description:
      'Create a folder in an email account, or return the existing folder with that name. In Gmail, the folder is a label. System folder names, including Inbox, Sent and Trash, are rejected.',
    params: accountParams,
    body: CreateFolderRequestSchema,
    response: { schema: FolderSchema, description: 'The new folder, or the existing folder with that name' },
    input: ({ params, body }: { params: { accountId: string }; body: { name: string } }) => ({
      accountId: params.accountId,
      name: body.name,
    }),
    request: (input) => ({ params: { accountId: input.accountId! }, body: { name: input.name } }),
  },
  cli: {
    command: ['folders', 'create'],
    description: 'Create a folder, and any missing parent folders, in an email account',
    arguments: [['<name>', 'Folder name, or a subfolder path written the way folders list shows folder names']],
    input: ([name]) => ({ name: name! }),
  },
});

const deleteFolder = defineOperation({
  run: async (service, input: { accountId?: string; folder: string }) => {
    const deleted = await service.deleteFolder(input.accountId, input.folder);
    return { deleted: { id: deleted.id, name: deleted.name } };
  },
  mcp: {
    tool: 'delete_folder',
    inputSchema: {
      accountId: accountIdParam,
      folder: idParam.describe('ID of the folder to delete, as list_folders returns it, or the folder name.'),
    },
  },
  rest: {
    method: 'delete',
    path: '/api/v1/accounts/{accountId}/folders/{folderId}',
    operationId: 'deleteFolder',
    summary: 'Delete an empty folder',
    description:
      "Delete a folder that has no messages and no subfolders. Move or trash its mail, and delete its subfolders, first. In Gmail, where the folder is a label, remove the label from its messages. System folders such as Inbox, Sent and Trash can't be deleted, and neither can a folder the account settings use as one.",
    params: folderParams,
    response: {
      schema: z.object({ deleted: z.object({ id: z.string(), name: z.string() }).strict() }).strict(),
      description: 'The deleted folder',
    },
    input: ({ params }: { params: { accountId: string; folderId: string } }) => ({
      accountId: params.accountId,
      folder: params.folderId,
    }),
    request: (input) => ({ params: { accountId: input.accountId!, folderId: folderInPath(input.folder) } }),
  },
  cli: {
    command: ['folders', 'delete'],
    description: 'Delete an empty folder, one with no messages and no subfolders, from an email account',
    arguments: [['<folder>', 'Folder ID from folders list, or the folder name']],
    input: ([folder]) => ({ folder: namedFolder(folder) }),
  },
});

const renamedFolder = z
  .object({
    folder: z.object({ id: z.string(), name: z.string() }).strict(),
    previous: z.object({ id: z.string(), name: z.string() }).strict(),
  })
  .strict();

const renameFolder = defineOperation({
  run: async (service, input: { accountId?: string; folder: string; name: string }) => {
    const { folder, previous } = await service.renameFolder(input.accountId, input.folder, input.name);
    return { folder: { id: folder.id, name: folder.name }, previous: { id: previous.id, name: previous.name } };
  },
  mcp: {
    tool: 'rename_folder',
    inputSchema: {
      accountId: accountIdParam,
      folder: idParam.describe('ID of the folder to rename, as list_folders returns it, or the folder name.'),
      name: idParam.describe(
        'New name for the folder itself, without its parent path. For Projects/2025, give 2026 to get Projects/2026.',
      ),
    },
  },
  rest: {
    method: 'patch',
    path: '/api/v1/accounts/{accountId}/folders/{folderId}',
    operationId: 'renameFolder',
    summary: 'Rename a folder',
    description:
      "Rename a folder. Give the new name on its own, without the parent path: the folder stays under the same parent and keeps its messages and subfolders. The new name must not be one another folder has. In Gmail, where the folder is a label, the labels nested under it are renamed to match. System folders such as Inbox, Sent and Trash can't be renamed, and neither can a folder the account settings use as one. In an IMAP mailbox, the folder and its subfolders get new IDs. Message IDs normally stay the same. If one stops working, list the folder again.",
    params: folderParams,
    body: RenameFolderRequestSchema,
    response: { schema: renamedFolder, description: 'The folder as it is listed now, and as it was listed before' },
    input: ({ params, body }: { params: { accountId: string; folderId: string }; body: { name: string } }) => ({
      accountId: params.accountId,
      folder: params.folderId,
      name: body.name,
    }),
    request: (input) => ({
      params: { accountId: input.accountId!, folderId: folderInPath(input.folder) },
      body: { name: input.name },
    }),
  },
  cli: {
    command: ['folders', 'rename'],
    description: 'Rename a folder in an email account, keeping it under the same parent folder',
    arguments: [
      ['<folder>', 'Folder ID from folders list, or the folder name'],
      ['<name>', 'New name for the folder itself, without its parent path'],
    ],
    input: ([folder, name]) => {
      const named = namedFolder(folder);
      if (!name?.trim()) throw new EmailError('invalid_request', 'The new folder name is empty.');
      return { folder: named, name };
    },
  },
});

/** Where a folder moves to: the folder to put it under, or null for the top level. */
type MoveFolderInput = { accountId?: string; folder: string; parent: string | null };

const moveFolder = defineOperation({
  run: async (service, input: MoveFolderInput) => {
    const { folder, previous } = await service.moveFolder(input.accountId, input.folder, input.parent);
    return { folder: { id: folder.id, name: folder.name }, previous: { id: previous.id, name: previous.name } };
  },
  mcp: {
    tool: 'move_folder',
    inputSchema: {
      accountId: accountIdParam,
      folder: idParam.describe('ID of the folder to move, as list_folders returns it, or the folder name.'),
      parent: idParam
        .optional()
        .describe('ID or name of the folder to move it under. Leave out when topLevel is true.'),
      topLevel: z
        .boolean()
        .optional()
        .describe('Set to true to move the folder to the top level of the mailbox. Leave out when parent is given.'),
    },
    input: (args: { accountId?: string; folder: string; parent?: string; topLevel?: boolean }) => ({
      accountId: args.accountId,
      folder: args.folder,
      parent: folderDestination(args.parent, args.topLevel),
    }),
    arguments: (input) => ({
      accountId: input.accountId,
      folder: input.folder,
      ...(input.parent === null ? { topLevel: true } : { parent: input.parent }),
    }),
  },
  rest: {
    method: 'post',
    path: '/api/v1/accounts/{accountId}/folders/{folderId}/move',
    operationId: 'moveFolder',
    summary: 'Move a folder',
    description:
      "Move a folder under another folder, or to the top level of the account. The folder keeps its own name, its messages and its subfolders. Send either `parent` or `topLevel: true`, not both. The destination can't be the folder itself, one of its subfolders, or the trash, and it can't already hold a folder with the same name. In Gmail, where the folder is a label, the labels nested under it move with it. System folders such as Inbox, Sent and Trash can't be moved, and neither can a folder the account settings use as one. Use the folder ID in the response afterwards: in an IMAP mailbox the folder and its subfolders always get new IDs. Message IDs normally stay the same. If one stops working, list the folder again.",
    params: folderParams,
    body: MoveFolderRequestSchema,
    response: { schema: renamedFolder, description: 'The folder as it is listed now, and as it was listed before' },
    input: ({
      params,
      body,
    }: {
      params: { accountId: string; folderId: string };
      body: { parent?: string; topLevel?: boolean };
    }) => ({
      accountId: params.accountId,
      folder: params.folderId,
      parent: folderDestination(body.parent, body.topLevel),
    }),
    request: (input) => ({
      params: { accountId: input.accountId!, folderId: folderInPath(input.folder) },
      body: input.parent === null ? { topLevel: true } : { parent: input.parent },
    }),
  },
  cli: {
    command: ['folders', 'move'],
    description: 'Move a folder under another folder, or to the top level, in an email account',
    arguments: [
      ['<folder>', 'Folder ID from folders list, or the folder name'],
      ['[parent]', 'ID or name of the folder to move it under'],
    ],
    options: [['--top-level', 'Move the folder to the top level instead of under another folder']],
    input: ([folder, parent], options) => {
      const named = namedFolder(folder);
      if (parent !== undefined && !parent.trim()) {
        throw new EmailError('invalid_request', 'The destination folder name is empty.');
      }
      if (parent !== undefined && options.topLevel) {
        throw new EmailError('invalid_request', 'Give either a parent folder or --top-level, not both.');
      }
      if (parent === undefined && !options.topLevel) {
        throw new EmailError(
          'invalid_request',
          'Give the folder to move it under, or --top-level to move it to the top level.',
        );
      }
      return { folder: named, parent: parent ?? null };
    },
  },
});

/** The folder operations, in the order each interface lists them. */
export const FOLDER_OPERATIONS: MailOperations = [listFolders, createFolder, deleteFolder, renameFolder, moveFolder];
