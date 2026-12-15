import { EmailError } from '@fluxmail/core';
import { z } from '@hono/zod-openapi';
import { accountId, accountParams, id } from '../http/params.js';
import { accountIdParam, idParam } from '../mcp/params.js';
import { defineOperation, type MailOperations } from './operation.js';

const labelParams = z
  .object({
    accountId,
    labelId: id
      .describe(
        'Label ID from the label list, or the label name. URL-encode it, since label names can contain a slash.',
      )
      .openapi({ example: 'Receipts' }),
  })
  .strict();

const LabelSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    color: z
      .object({
        background: z.string().optional(),
        text: z.string().optional(),
        preset: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .openapi('Label');

const CreateLabelRequestSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(512)
      .describe('Label or category name. For a nested Gmail label, give the full path, such as Projects/2026.'),
  })
  .strict()
  .openapi('CreateLabelRequest');

const listLabels = defineOperation({
  run: (service, input: { accountId?: string }) => service.listLabels(input.accountId),
  mcp: { tool: 'list_labels', inputSchema: { accountId: accountIdParam } },
  rest: {
    method: 'get',
    path: '/api/v1/accounts/{accountId}/labels',
    operationId: 'listLabels',
    summary: 'List labels',
    description: 'List Gmail user labels or Outlook categories in an email account.',
    params: accountParams,
    response: { schema: z.array(LabelSchema), description: 'Labels' },
    input: ({ params }: { params: { accountId: string } }) => ({ accountId: params.accountId }),
    request: (input) => ({ params: { accountId: input.accountId! } }),
  },
  cli: {
    command: ['labels', 'list'],
    description: 'List Gmail user labels or Outlook categories',
    input: () => ({}),
  },
});

const createLabel = defineOperation({
  run: (service, input: { accountId?: string; name: string }) => service.createLabel(input.accountId, input.name),
  mcp: {
    tool: 'create_label',
    inputSchema: {
      accountId: accountIdParam,
      name: idParam.describe(
        'Label or category name. For a nested Gmail label, give the full path, such as Projects/2026.',
      ),
    },
  },
  rest: {
    method: 'post',
    path: '/api/v1/accounts/{accountId}/labels',
    operationId: 'createLabel',
    summary: 'Create a label',
    description:
      "Create a Gmail label or an Outlook category, or return the existing one with that name. In Gmail, a name such as Projects/2026 creates a nested label and any missing parent labels, and the label also works as a folder. Gmail refuses names it uses for system labels and folders, such as Inbox, Archive and Starred. A new Outlook category has no color. IMAP accounts don't have labels.",
    params: accountParams,
    body: CreateLabelRequestSchema,
    response: { schema: LabelSchema, description: 'The new label, or the existing label with that name' },
    input: ({ params, body }: { params: { accountId: string }; body: { name: string } }) => ({
      accountId: params.accountId,
      name: body.name,
    }),
    request: (input) => ({ params: { accountId: input.accountId! }, body: { name: input.name } }),
  },
  cli: {
    command: ['labels', 'create'],
    description: 'Create a Gmail label or Outlook category in an email account',
    arguments: [['<name>', 'Label or category name; a nested Gmail label is a path such as Projects/2026']],
    input: ([name]) => {
      if (!name?.trim()) throw new EmailError('invalid_request', 'The label name is empty.');
      return { name };
    },
  },
});

const deleteLabel = defineOperation({
  run: async (service, input: { accountId?: string; label: string }) => {
    const deleted = await service.deleteLabel(input.accountId, input.label);
    return { deleted: { id: deleted.id, name: deleted.name } };
  },
  mcp: {
    tool: 'delete_label',
    inputSchema: {
      accountId: accountIdParam,
      label: idParam.describe('ID of the label or category to delete, as list_labels returns it, or its name.'),
    },
  },
  rest: {
    method: 'delete',
    path: '/api/v1/accounts/{accountId}/labels/{labelId}',
    operationId: 'deleteLabel',
    summary: 'Delete a label',
    description:
      "Delete a Gmail label or an Outlook category. In Gmail, the label is removed from its messages, which stay in the account, and a label with nested labels can't be deleted until they are. Gmail system labels such as Inbox and Starred can't be deleted. In Outlook, the category leaves the account's category list, but messages that have it keep its name.",
    params: labelParams,
    response: {
      schema: z.object({ deleted: z.object({ id: z.string(), name: z.string() }).strict() }).strict(),
      description: 'The deleted label',
    },
    input: ({ params }: { params: { accountId: string; labelId: string } }) => ({
      accountId: params.accountId,
      label: params.labelId,
    }),
    request: (input) => {
      // URLs read "." and "..", escaped or not, as path steps, so the request would reach another route.
      if (/^\.{1,2}$/.test(input.label)) {
        throw new EmailError('invalid_request', `The REST API can't name a label called "${input.label}".`);
      }
      return { params: { accountId: input.accountId!, labelId: input.label } };
    },
  },
  cli: {
    command: ['labels', 'delete'],
    description: 'Delete a Gmail label or Outlook category from an email account',
    arguments: [['<label>', 'Label ID from labels list, or the label name']],
    input: ([label]) => {
      if (!label?.trim()) throw new EmailError('invalid_request', 'The label name is empty.');
      return { label };
    },
  },
});

/** The label operations, in the order each interface lists them. */
export const LABEL_OPERATIONS: MailOperations = [listLabels, createLabel, deleteLabel];
