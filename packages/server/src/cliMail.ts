import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { lookup as lookupMimeType } from 'mime-types';
import {
  ADDRESS_FORMAT_HINT,
  EmailError,
  parseEmailSearch,
  parseSingleAddress,
  type AttachmentInput,
  type EmailAddress,
  type ProviderFailure,
} from '@fluxmail/core';
import type { Command } from 'commander';
import { printOutput, type OutputFormat } from './cliOutput.js';
import { apiErrorCode, localFailure, wasReplayedResponse, type ApiEnvelope } from './cliInstances.js';
import { mailBackend, type DeliveryResult, type MailBackend, type MailQuery } from './cliMailBackend.js';
import { previewBodyFormat, requestBodyFormat, type TelemetryProperties } from './telemetry.js';

interface MailCommandOptions {
  selectedInstance: () => string | undefined;
  selectedAccount: () => string | undefined;
  selectedFormat: () => OutputFormat;
  reportError: (error: unknown, code: string) => void;
  /**
   * `failure` is the provider failure detail a local request recorded, if any. `message` is written to
   * standard error after the result, for an outcome whose next step the result alone doesn't show.
   */
  reportPartialFailure: (code: string, failure?: ProviderFailure, message?: string) => void;
  /** Adds safe properties to the running command's telemetry event. */
  recordProperties: (properties: TelemetryProperties) => void;
}

interface InputOptions {
  input?: string;
}

interface QueryOptions extends MailQuery {
  all?: boolean;
  maxResults?: string;
}

interface MessageContentOptions extends InputOptions {
  from?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject?: string;
  body?: string;
  bodyFile?: string;
  html?: string;
  htmlFile?: string;
  attach: string[];
  replyTo?: string;
  replyAll?: boolean;
  timeZone?: string;
  quote?: boolean;
}

interface SendOptions extends MessageContentOptions {
  draft?: string;
  sendAt?: string;
  idempotencyKey?: string;
}

interface ForwardOptions extends InputOptions {
  from?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  comment?: string;
  attachments: boolean;
  sendAt?: string;
  idempotencyKey?: string;
}

const MODIFY_ACTIONS: Record<string, string> = {
  markRead: 'markRead',
  'mark-read': 'markRead',
  markUnread: 'markUnread',
  'mark-unread': 'markUnread',
  star: 'star',
  unstar: 'unstar',
  archive: 'archive',
  trash: 'trash',
  untrash: 'untrash',
  delete: 'delete',
  move: 'move',
  addLabels: 'addLabels',
  'add-labels': 'addLabels',
  removeLabels: 'removeLabels',
  'remove-labels': 'removeLabels',
};

/**
 * What to do about a delivery with an unknown outcome. A retry with the same key reads the stored outcome
 * back, so a caller that retries until the command succeeds would never stop.
 */
export const UNCERTAIN_DELIVERY_MESSAGE =
  'Fluxmail could not confirm whether this message was sent. Retrying with the same idempotency key will not ' +
  'send it again. Check the Sent folder or ask the recipient, and send again with a new key only if the ' +
  'message did not arrive.';

/**
 * Reports a send, forward or schedule request that did not succeed as an error. A retry that finds the earlier
 * request with its key still marked as `sending` learns no outcome, so it reports `idempotency_in_progress`
 * rather than `uncertain`. Once that request is stale, a retry reads it back as `uncertain`.
 */
function reportDeliveryOutcome(options: MailCommandOptions, response: ApiEnvelope<DeliveryResult>): void {
  const { status, error } = response.data;
  if (status === 'sending') options.reportPartialFailure('idempotency_in_progress');
  else if (status === 'uncertain')
    options.reportPartialFailure('uncertain', localFailure(response), UNCERTAIN_DELIVERY_MESSAGE);
  else if (status === 'failed') options.reportPartialFailure(error?.code ?? 'internal', localFailure(response));
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function booleanOption(value: string): boolean {
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new EmailError('invalid_request', 'Boolean search options accept true or false.');
}

function readSource(source: string): string {
  try {
    return readFileSync(source === '-' ? 0 : source, 'utf8');
  } catch (error) {
    throw new EmailError(
      'invalid_request',
      `Could not read ${source === '-' ? 'stdin' : source}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function readJsonInput(source: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readSource(source));
  } catch (error) {
    if (error instanceof EmailError) throw error;
    throw new EmailError(
      'invalid_request',
      `Could not parse JSON input: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new EmailError('invalid_request', 'JSON input must be an object.');
  }
  return parsed as Record<string, unknown>;
}

function parseAddresses(values: string[]): EmailAddress[] {
  return values.map((value) => {
    const parsed = parseSingleAddress(value);
    if (!parsed) {
      throw new EmailError('invalid_request', `Could not parse email address: "${value}". ${ADDRESS_FORMAT_HINT}`);
    }
    return parsed;
  });
}

function readAttachment(filePath: string): AttachmentInput {
  let content: Buffer;
  try {
    content = readFileSync(filePath);
  } catch (error) {
    throw new EmailError(
      'invalid_request',
      `Could not read attachment ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const filename = path.basename(filePath);
  return {
    filename,
    mimeType: lookupMimeType(filename) || 'application/octet-stream',
    content: content.toString('base64'),
  };
}

function hasMessageContentOptions(options: MessageContentOptions): boolean {
  return Boolean(
    options.to.length ||
    options.from !== undefined ||
    options.cc.length ||
    options.bcc.length ||
    options.subject !== undefined ||
    options.body !== undefined ||
    options.bodyFile !== undefined ||
    options.html !== undefined ||
    options.htmlFile !== undefined ||
    options.attach.length ||
    options.replyTo !== undefined ||
    options.replyAll ||
    options.timeZone !== undefined ||
    options.quote === false,
  );
}

function messageRequest(options: MessageContentOptions): Record<string, unknown> {
  if (options.input) {
    if (hasMessageContentOptions(options)) {
      throw new EmailError('invalid_request', '--input cannot be combined with message content options.');
    }
    return readJsonInput(options.input);
  }
  if (options.body !== undefined && options.bodyFile !== undefined) {
    throw new EmailError('invalid_request', '--body and --body-file cannot be used together.');
  }
  if (options.html !== undefined && options.htmlFile !== undefined) {
    throw new EmailError('invalid_request', '--html and --html-file cannot be used together.');
  }
  let text = options.body ?? (options.bodyFile ? readSource(options.bodyFile) : undefined);
  const html = options.html ?? (options.htmlFile ? readSource(options.htmlFile) : undefined);
  if (text === undefined && html === undefined && !process.stdin.isTTY) text = readSource('-');
  return {
    ...(options.from !== undefined ? { from: options.from } : {}),
    ...(options.to.length ? { to: parseAddresses(options.to) } : {}),
    ...(options.cc.length ? { cc: parseAddresses(options.cc) } : {}),
    ...(options.bcc.length ? { bcc: parseAddresses(options.bcc) } : {}),
    ...(options.subject !== undefined ? { subject: options.subject } : {}),
    body: {
      ...(text !== undefined ? { text } : {}),
      ...(html !== undefined ? { html } : {}),
    },
    ...(options.attach.length ? { attachments: options.attach.map(readAttachment) } : {}),
    ...(options.replyTo ? { replyToMessageId: options.replyTo } : {}),
    ...(options.replyAll ? { replyAll: true } : {}),
    ...(options.timeZone !== undefined ? { timeZone: options.timeZone } : {}),
    ...(options.quote === false ? { quoteOriginal: false } : {}),
  };
}

function addMessageContentOptions(command: Command): Command {
  return command
    .option('--from <address>', 'Send from an available address')
    .option('--to <address>', 'Add a To recipient; repeat as needed', collect, [])
    .option('--cc <address>', 'Add a Cc recipient; repeat as needed', collect, [])
    .option('--bcc <address>', 'Add a Bcc recipient; repeat as needed', collect, [])
    .option('--subject <subject>', 'Set the subject')
    .option('--body <text>', 'Set the plain-text body; use blank lines between unwrapped prose paragraphs')
    .option('--body-file <path>', 'Read the plain-text body from a file; keep prose paragraphs unwrapped')
    .option('--html <html>', 'Set the HTML body')
    .option('--html-file <path>', 'Read the HTML body from a file')
    .option('--attach <path>', 'Attach a local file; repeat as needed', collect, [])
    .option('--reply-to <message-id>', 'Reply to a message')
    .option('--reply-all', 'Include the original recipients in the reply')
    .option('--time-zone <zone>', 'Date the quoted message in a reply in this IANA time zone, such as America/New_York')
    .option('--no-quote', 'Leave the original message out of a reply')
    .option('--input <file>', 'Read an exact REST JSON body from a file, or pass - for stdin');
}

function addQueryOptions(command: Command, includeText: boolean): Command {
  command
    .option('--folder <folder>', 'Filter by folder ID, role, or name')
    .option('--from <address>', 'Filter by sender')
    .option('--to <address>', 'Filter by recipient')
    .option('--subject <text>', 'Filter by subject')
    .option('--read <boolean>', 'Filter by read state', booleanOption)
    .option('--starred <boolean>', 'Filter by starred state', booleanOption)
    .option('--has-attachment <boolean>', 'Filter by attachment state', booleanOption)
    .option('--after <date>', 'Return messages on or after this YYYY-MM-DD date')
    .option('--before <date>', 'Return messages before this YYYY-MM-DD date')
    .option('--raw-provider-query <query>', 'Pass a provider-native query')
    .option('--page-size <number>', 'Return 1 to 100 messages')
    .option('--page-token <token>', 'Continue from a previous response')
    .option('--include-snippet <boolean>', 'Request or suppress message previews', booleanOption)
    .option('--include-search-context <boolean>', 'Include a body excerpt around the search match', booleanOption);
  command.option('--all', 'Fetch every page up to --max-results');
  command.option('--max-results <count>', 'Maximum results with --all (default 1000, maximum 10000)');
  if (includeText) command.option('--text <query>', 'Filter by literal full-text search');
  return command;
}

const LISTING_PAGE_ATTEMPTS = 3;
const LISTING_RETRY_DELAY_MS = 1_000;
/**
 * A provider error or dropped connection can pass on a second try. A page that ran
 * out of time is not retried, since it would wait the whole deadline again: on
 * Fluxmail Cloud, three tries of a stalled page took more than five minutes.
 */
function retryableListingFailure(error: unknown): boolean {
  if (apiErrorCode(error) !== 'provider_unavailable') return false;
  return (error as { data?: { reason?: unknown } }).data?.reason !== 'search_timeout';
}

/**
 * Fetch one page of an --all listing. Listing is read-only, so a page that hit a
 * provider error or a dropped connection is requested again instead of
 * discarding the pages already collected.
 */
async function listingPage(
  mail: MailBackend,
  accountId: string,
  query: MailQuery,
  typedQuery?: string,
): Promise<ApiEnvelope<unknown[]>> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await mail.listMessages(accountId, query, typedQuery);
    } catch (error) {
      if (attempt >= LISTING_PAGE_ATTEMPTS || !retryableListingFailure(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, LISTING_RETRY_DELAY_MS * attempt));
    }
  }
}

async function mailListing(
  mail: MailBackend,
  accountId: string,
  { all, maxResults, ...query }: QueryOptions,
  typedQuery?: string,
): Promise<ApiEnvelope<unknown[]>> {
  if (!all) {
    if (maxResults !== undefined) throw new EmailError('invalid_request', '--max-results requires --all.');
    return mail.listMessages(accountId, query, typedQuery);
  }
  const maximum = maxResults === undefined ? 1000 : Number(maxResults);
  if (!Number.isInteger(maximum) || maximum < 1 || maximum > 10_000) {
    throw new EmailError('invalid_request', '--max-results must be between 1 and 10000.');
  }
  const requestedPageSize = query.pageSize === undefined ? 100 : Number(query.pageSize);
  if (!Number.isInteger(requestedPageSize) || requestedPageSize < 1 || requestedPageSize > 100) {
    throw new EmailError('invalid_request', '--page-size must be between 1 and 100.');
  }
  const data: unknown[] = [];
  const warnings: string[] = [];
  let pageToken = query.pageToken;
  const seenTokens = new Set<string>();
  // Each page's diagnostics, such as a folder an IMAP page left out, without repeats of the query's own.
  const diagnostics = new Map<string, unknown>();
  let meta: Record<string, unknown> = { exhausted: false };
  for (;;) {
    if (pageToken) {
      if (seenTokens.has(pageToken))
        throw new EmailError('provider_unavailable', 'The provider repeated a page token.');
      seenTokens.add(pageToken);
    }
    const page = await listingPage(
      mail,
      accountId,
      { ...query, pageSize: String(Math.min(requestedPageSize, maximum - data.length)), pageToken },
      typedQuery,
    );
    data.push(...page.data.slice(0, maximum - data.length));
    warnings.push(...(page.warnings ?? []));
    meta = page.meta ?? {};
    if (Array.isArray(meta.diagnostics))
      for (const item of meta.diagnostics) diagnostics.set(JSON.stringify(item), item);
    const next = typeof meta.nextPageToken === 'string' ? meta.nextPageToken : undefined;
    if (!next || data.length >= maximum) {
      if (data.length >= maximum && next) meta = { ...meta, exhausted: false, nextPageToken: next };
      break;
    }
    pageToken = next;
  }
  if (diagnostics.size) meta = { ...meta, diagnostics: [...diagnostics.values()] };
  return { data, meta, ...(warnings.length ? { warnings } : {}) };
}

export function registerMailCommands(program: Command, options: MailCommandOptions): void {
  const run =
    (fn: () => Promise<void>): (() => Promise<void>) =>
    async () => {
      try {
        await fn();
      } catch (error) {
        options.reportError(error, apiErrorCode(error));
      }
    };
  const accountContext = async (): Promise<{ mail: MailBackend; accountId: string }> => {
    const mail = mailBackend(options.selectedInstance());
    const accountId = await mail.resolveAccountId(options.selectedAccount());
    return { mail, accountId };
  };
  const printEnvelope = async <T>(request: Promise<ApiEnvelope<T>>): Promise<void> =>
    printOutput(await request, options.selectedFormat());

  const folders = program.command('folders').description('Work with navigable mailbox folders');
  folders
    .command('list')
    .description('List folders in an email account')
    .action(
      run(async () => {
        const { mail, accountId } = await accountContext();
        await printEnvelope(mail.listFolders(accountId));
      }),
    );

  folders
    .command('create')
    .argument('<name>', 'Folder name, or a subfolder path written the way folders list shows folder names')
    .description('Create a folder, and any missing parent folders, in an email account')
    .action(async (name: string) =>
      run(async () => {
        const { mail, accountId } = await accountContext();
        await printEnvelope(mail.createFolder(accountId, name));
      })(),
    );

  folders
    .command('delete')
    .argument('<folder>', 'Folder ID from folders list, or the folder name')
    .description('Delete an empty folder, one with no messages and no subfolders, from an email account')
    .action(async (folder: string) =>
      run(async () => {
        if (!folder.trim()) throw new EmailError('invalid_request', 'The folder name is empty.');
        const { mail, accountId } = await accountContext();
        await printEnvelope(mail.deleteFolder(accountId, folder));
      })(),
    );

  folders
    .command('rename')
    .argument('<folder>', 'Folder ID from folders list, or the folder name')
    .argument('<name>', 'New name for the folder itself, without its parent path')
    .description('Rename a folder in an email account, keeping it under the same parent folder')
    .action(async (folder: string, name: string) =>
      run(async () => {
        if (!folder.trim()) throw new EmailError('invalid_request', 'The folder name is empty.');
        if (!name.trim()) throw new EmailError('invalid_request', 'The new folder name is empty.');
        const { mail, accountId } = await accountContext();
        await printEnvelope(mail.renameFolder(accountId, folder, name));
      })(),
    );

  folders
    .command('move')
    .argument('<folder>', 'Folder ID from folders list, or the folder name')
    .argument('[parent]', 'ID or name of the folder to move it under')
    .option('--top-level', 'Move the folder to the top level instead of under another folder')
    .description('Move a folder under another folder, or to the top level, in an email account')
    .action(async (folder: string, parent: string | undefined, options: { topLevel?: boolean }) =>
      run(async () => {
        if (!folder.trim()) throw new EmailError('invalid_request', 'The folder name is empty.');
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
        const { mail, accountId } = await accountContext();
        await printEnvelope(mail.moveFolder(accountId, folder, parent ?? null));
      })(),
    );

  const labels = program.command('labels').description('Work with Gmail labels and Outlook categories');
  labels
    .command('list')
    .description('List Gmail user labels or Outlook categories')
    .action(
      run(async () => {
        const { mail, accountId } = await accountContext();
        await printEnvelope(mail.listLabels(accountId));
      }),
    );

  labels
    .command('create')
    .argument('<name>', 'Label or category name; a nested Gmail label is a path such as Projects/2026')
    .description('Create a Gmail label or Outlook category in an email account')
    .action(async (name: string) =>
      run(async () => {
        if (!name.trim()) throw new EmailError('invalid_request', 'The label name is empty.');
        const { mail, accountId } = await accountContext();
        await printEnvelope(mail.createLabel(accountId, name));
      })(),
    );

  labels
    .command('delete')
    .argument('<label>', 'Label ID from labels list, or the label name')
    .description('Delete a Gmail label or Outlook category from an email account')
    .action(async (label: string) =>
      run(async () => {
        if (!label.trim()) throw new EmailError('invalid_request', 'The label name is empty.');
        const { mail, accountId } = await accountContext();
        await printEnvelope(mail.deleteLabel(accountId, label));
      })(),
    );

  const emails = program.command('emails').description('Read, send, and organize email');
  const listEmails = addQueryOptions(emails.command('list').description('List and filter messages'), true);
  listEmails.action(async (query: QueryOptions) =>
    run(async () => {
      const { mail, accountId } = await accountContext();
      await printEnvelope(mailListing(mail, accountId, query));
    })(),
  );

  const search = addQueryOptions(
    emails.command('search').argument('<query>', 'Typed portable search query').description('Search messages'),
    false,
  ).allowUnknownOption();
  search.action(async (query: string, queryOptions: QueryOptions) =>
    run(async () => {
      const parsed = parseEmailSearch(query);
      if (!parsed.valid) {
        throw new EmailError('invalid_request', parsed.diagnostics.map((item) => item.message).join(' '), {
          diagnostics: parsed.diagnostics,
        });
      }
      for (const warning of parsed.diagnostics.filter((item) => item.severity === 'warning')) {
        console.error(`Search warning: ${warning.message}`);
      }
      const { mail, accountId } = await accountContext();
      await printEnvelope(mailListing(mail, accountId, queryOptions, query));
    })(),
  );

  const batchSearch = emails
    .command('search-batch')
    .argument('[query]', 'Typed portable search query')
    .description('Search multiple email accounts')
    .option('--account <id>', 'Account ID to search; repeat as needed', collect, [])
    .option('--folder <role>', 'Filter by a portable folder role')
    .option('--text <query>', 'Filter by literal full-text search')
    .option('--from <address>', 'Filter by sender')
    .option('--to <address>', 'Filter by recipient')
    .option('--subject <text>', 'Filter by subject')
    .option('--read <boolean>', 'Filter by read state', booleanOption)
    .option('--starred <boolean>', 'Filter by starred state', booleanOption)
    .option('--has-attachment <boolean>', 'Filter by attachment state', booleanOption)
    .option('--after <date>', 'Return messages on or after this YYYY-MM-DD date')
    .option('--before <date>', 'Return messages before this YYYY-MM-DD date')
    .option('--page-size <number>', 'Return 1 to 100 messages per account')
    .option('--include-snippet <boolean>', 'Request or suppress message previews', booleanOption)
    .option('--include-search-context <boolean>', 'Include a body excerpt around the search match', booleanOption)
    .option('--input <file>', 'Read an exact REST JSON body from a file, or pass - for stdin');
  batchSearch.action(
    async (query: string | undefined, batchOptions: QueryOptions & { account: string[]; input?: string }) =>
      run(async () => {
        let request: Record<string, unknown>;
        if (batchOptions.input) {
          if (
            query ||
            batchOptions.account.length ||
            Object.entries(batchOptions).some(
              ([key, value]) => key !== 'input' && key !== 'account' && value !== undefined,
            )
          ) {
            throw new EmailError(
              'invalid_request',
              '--input cannot be combined with a query, accounts, or search options.',
            );
          }
          request = readJsonInput(batchOptions.input);
        } else {
          if (!query) throw new EmailError('invalid_request', 'Pass a typed query or use --input.');
          if (!batchOptions.account.length) {
            throw new EmailError('invalid_request', 'Pass --account at least once or use --input.');
          }
          request = {
            accounts: batchOptions.account.map((accountId) => ({ accountId })),
            query,
            ...Object.fromEntries(
              Object.entries({
                folder: batchOptions.folder,
                text: batchOptions.text,
                from: batchOptions.from,
                to: batchOptions.to,
                subject: batchOptions.subject,
                read: batchOptions.read,
                starred: batchOptions.starred,
                hasAttachment: batchOptions.hasAttachment,
                after: batchOptions.after,
                before: batchOptions.before,
                pageSize: batchOptions.pageSize ? Number(batchOptions.pageSize) : undefined,
                includeSnippet: batchOptions.includeSnippet,
                includeSearchContext: batchOptions.includeSearchContext,
              }).filter(([, value]) => value !== undefined),
            ),
          };
        }
        const response = await mailBackend(options.selectedInstance()).searchBatch(request);
        printOutput(response, options.selectedFormat());
        if (response.data.some((group) => group.error !== undefined)) {
          options.reportPartialFailure('partial_failure', localFailure(response));
        }
      })(),
  );

  emails
    .command('get')
    .argument('<message-id>', 'Provider message ID')
    .description('Get a complete message')
    .option('--include-headers', 'Include Message-ID, References, In-Reply-To, and other threading headers')
    .action(async (messageId: string, getOptions: { includeHeaders?: boolean }) =>
      run(async () => {
        const { mail, accountId } = await accountContext();
        await printEnvelope(mail.getMessage(accountId, messageId, getOptions.includeHeaders === true));
      })(),
    );

  const send = addMessageContentOptions(emails.command('send').description('Send or schedule a message'))
    .option('--draft <draft-id>', 'Send an existing draft')
    .option(
      '--send-at <timestamp>',
      'Schedule at an ISO timestamp; delivery requires serve or scheduled run using the same store',
    )
    .option('--idempotency-key <key>', 'Reuse a delivery request safely');
  send.action(async (sendOptions: SendOptions) =>
    run(async () => {
      let request: Record<string, unknown>;
      if (sendOptions.input) {
        if (sendOptions.draft || sendOptions.sendAt || hasMessageContentOptions(sendOptions)) {
          throw new EmailError(
            'invalid_request',
            '--input cannot be combined with draft, scheduling, or message content options.',
          );
        }
        request = readJsonInput(sendOptions.input);
      } else if (sendOptions.draft) {
        if (hasMessageContentOptions(sendOptions)) {
          throw new EmailError('invalid_request', '--draft cannot be combined with message content options.');
        }
        request = { draftId: sendOptions.draft, ...(sendOptions.sendAt ? { sendAt: sendOptions.sendAt } : {}) };
      } else {
        request = {
          ...messageRequest(sendOptions),
          ...(sendOptions.sendAt ? { sendAt: sendOptions.sendAt } : {}),
        };
      }
      options.recordProperties({ body_format: requestBodyFormat(request) });
      if (!sendOptions.idempotencyKey) {
        throw new EmailError('invalid_request', 'Pass --idempotency-key and reuse it when retrying this send.');
      }
      const { mail, accountId } = await accountContext();
      const response = await mail.send(accountId, request, sendOptions.idempotencyKey);
      printOutput(response, options.selectedFormat());
      if (wasReplayedResponse(response)) options.recordProperties({ replayed: true });
      reportDeliveryOutcome(options, response);
    })(),
  );

  const preview = addMessageContentOptions(
    emails.command('preview').description('Preview sender, recipients, and attachments'),
  ).option('--draft <draft-id>', 'Preview an existing draft');
  preview.action(async (previewOptions: MessageContentOptions & { draft?: string }) =>
    run(async () => {
      if (previewOptions.draft && (previewOptions.input || hasMessageContentOptions(previewOptions))) {
        throw new EmailError('invalid_request', '--draft cannot be combined with message content.');
      }
      const request = previewOptions.draft ? { draftId: previewOptions.draft } : messageRequest(previewOptions);
      options.recordProperties({ body_format: requestBodyFormat(request) });
      const { mail, accountId } = await accountContext();
      const response = await mail.previewSend(accountId, request);
      // A draft previewed by ID reports the bodies it has saved.
      if ('draftId' in request) options.recordProperties({ body_format: previewBodyFormat(response.data as object) });
      printOutput(response, options.selectedFormat());
    })(),
  );

  const forward = emails
    .command('forward')
    .argument('<message-id>', 'Provider message ID')
    .description('Forward or schedule a forward of a message')
    .option('--from <address>', 'Send from an available address')
    .option('--to <address>', 'Add a To recipient; repeat as needed', collect, [])
    .option('--cc <address>', 'Add a Cc recipient; repeat as needed', collect, [])
    .option('--bcc <address>', 'Add a Bcc recipient; repeat as needed', collect, [])
    .option('--comment <text>', 'Add a comment above the forwarded message; keep prose paragraphs unwrapped')
    .option('--no-attachments', 'Do not include attachments from the original message')
    .option(
      '--send-at <timestamp>',
      'Schedule at an ISO timestamp; delivery requires serve or scheduled run using the same store',
    )
    .option('--idempotency-key <key>', 'Reuse a delivery request safely')
    .option('--input <file>', 'Read an exact REST JSON body from a file, or pass - for stdin');
  forward.action(async (messageId: string, forwardOptions: ForwardOptions) =>
    run(async () => {
      let request: Record<string, unknown>;
      if (forwardOptions.input) {
        if (
          forwardOptions.to.length ||
          forwardOptions.from !== undefined ||
          forwardOptions.cc.length ||
          forwardOptions.bcc.length ||
          forwardOptions.comment !== undefined ||
          forwardOptions.attachments === false ||
          forwardOptions.sendAt !== undefined
        ) {
          throw new EmailError('invalid_request', '--input cannot be combined with forwarding options.');
        }
        request = readJsonInput(forwardOptions.input);
      } else {
        request = {
          ...(forwardOptions.from !== undefined ? { from: forwardOptions.from } : {}),
          to: parseAddresses(forwardOptions.to),
          ...(forwardOptions.cc.length ? { cc: parseAddresses(forwardOptions.cc) } : {}),
          ...(forwardOptions.bcc.length ? { bcc: parseAddresses(forwardOptions.bcc) } : {}),
          ...(forwardOptions.comment !== undefined ? { comment: forwardOptions.comment } : {}),
          includeAttachments: forwardOptions.attachments,
          ...(forwardOptions.sendAt !== undefined ? { sendAt: forwardOptions.sendAt } : {}),
        };
      }
      if (!forwardOptions.idempotencyKey) {
        throw new EmailError('invalid_request', 'Pass --idempotency-key and reuse it when retrying this forward.');
      }
      const { mail, accountId } = await accountContext();
      const response = await mail.forward(accountId, messageId, request, forwardOptions.idempotencyKey);
      printOutput(response, options.selectedFormat());
      if (wasReplayedResponse(response)) options.recordProperties({ replayed: true });
      reportDeliveryOutcome(options, response);
    })(),
  );

  emails
    .command('delivery-status')
    .argument('<operation-id>', 'Delivery operation ID')
    .description('Check a send or forward outcome')
    .action(async (operationId: string) =>
      run(async () => {
        const { mail, accountId } = await accountContext();
        await printEnvelope(mail.deliveryStatus(accountId, operationId));
      })(),
    );

  const modify = emails
    .command('modify')
    .argument('[action]', 'Message action, such as mark-read, archive, move, or add-labels')
    .argument('[message-ids...]', 'Provider message IDs')
    .description('Apply one action to one or more messages')
    .option('--folder <folder>', 'Destination folder for move')
    .option('--label <label>', 'Label or Outlook category; repeat as needed', collect, [])
    .option('--input <file>', 'Read an exact REST JSON body from a file, or pass - for stdin');
  modify.action(
    async (
      action: string | undefined,
      messageIds: string[],
      modifyOptions: { folder?: string; label: string[]; input?: string },
    ) =>
      run(async () => {
        let request: Record<string, unknown>;
        if (modifyOptions.input) {
          if (action || messageIds.length || modifyOptions.folder || modifyOptions.label.length) {
            throw new EmailError('invalid_request', '--input cannot be combined with action, message IDs, or options.');
          }
          request = readJsonInput(modifyOptions.input);
        } else {
          if (!action || !messageIds.length) {
            throw new EmailError('invalid_request', 'Pass an action and at least one message ID.');
          }
          const normalizedAction = MODIFY_ACTIONS[action];
          if (!normalizedAction) {
            throw new EmailError('invalid_request', `Unknown message action "${action}".`);
          }
          request = {
            messageIds,
            action: normalizedAction,
            ...(modifyOptions.folder ? { folder: modifyOptions.folder } : {}),
            ...(modifyOptions.label.length ? { labels: modifyOptions.label } : {}),
          };
        }
        const { mail, accountId } = await accountContext();
        const response = await mail.modify(accountId, request);
        printOutput(response, options.selectedFormat());
        if (response.data.failed.length || response.data.uncertainIds.length) {
          options.reportPartialFailure('partial_failure', localFailure(response));
        }
      })(),
  );

  const threads = program.command('threads').description('Read email threads');
  threads
    .command('get')
    .argument('<thread-id>', 'Provider thread ID')
    .description('Get a complete thread')
    .action(async (threadId: string) =>
      run(async () => {
        const { mail, accountId } = await accountContext();
        await printEnvelope(mail.getThread(accountId, threadId));
      })(),
    );

  const drafts = program.command('drafts').description('Create and manage drafts');
  drafts
    .command('get')
    .argument('<draft-id>', 'Provider draft ID')
    .description('Read a draft')
    .action(async (draftId: string) =>
      run(async () => {
        const { mail, accountId } = await accountContext();
        await printEnvelope(mail.getDraft(accountId, draftId));
      })(),
    );
  const createDraft = addMessageContentOptions(drafts.command('create').description('Create a draft'));
  createDraft.action(async (draftOptions: MessageContentOptions) =>
    run(async () => {
      const request = messageRequest(draftOptions);
      options.recordProperties({ body_format: requestBodyFormat(request) });
      const { mail, accountId } = await accountContext();
      await printEnvelope(mail.createDraft(accountId, request));
    })(),
  );
  const updateDraft = addMessageContentOptions(
    drafts.command('update').argument('<draft-id>', 'Provider draft ID').description('Replace the content of a draft'),
  );
  updateDraft.action(async (draftId: string, draftOptions: MessageContentOptions) =>
    run(async () => {
      const request = messageRequest(draftOptions);
      options.recordProperties({ body_format: requestBodyFormat(request) });
      const { mail, accountId } = await accountContext();
      await printEnvelope(mail.updateDraft(accountId, draftId, request));
    })(),
  );
  drafts
    .command('delete')
    .argument('<draft-id>', 'Provider draft ID')
    .description('Delete a draft')
    .action(async (draftId: string) =>
      run(async () => {
        const { mail, accountId } = await accountContext();
        await printEnvelope(mail.deleteDraft(accountId, draftId));
      })(),
    );

  const scheduled = program.command('scheduled').description('Manage scheduled sends');
  scheduled
    .command('list')
    .description('List scheduled sends')
    .action(
      run(async () => {
        const { mail, accountId } = await accountContext();
        await printEnvelope(mail.listScheduled(accountId));
      }),
    );
  scheduled
    .command('cancel')
    .argument('<schedule-id>', 'Scheduled send ID')
    .description('Cancel a scheduled send and keep its draft')
    .action(async (scheduleId: string) =>
      run(async () => {
        const { mail, accountId } = await accountContext();
        await printEnvelope(mail.cancelScheduled(accountId, scheduleId));
      })(),
    );

  const attachments = program.command('attachments').description('Download message attachments');
  attachments
    .command('download')
    .argument('<message-id>', 'Provider message ID')
    .argument('<attachment-id>', 'Opaque attachment ID from message metadata')
    .requiredOption('--output <path>', 'Write the attachment to this path')
    .option('--force', 'Overwrite an existing file')
    .description('Download an attachment')
    .action(async (messageId: string, attachmentId: string, downloadOptions: { output: string; force?: boolean }) =>
      run(async () => {
        const outputPath = path.resolve(downloadOptions.output);
        if (!downloadOptions.force && existsSync(outputPath)) {
          throw new EmailError('invalid_request', `Output file already exists: ${outputPath}`);
        }
        const { mail, accountId } = await accountContext();
        const { content, mimeType, warning } = await mail.downloadAttachment(accountId, messageId, attachmentId);
        try {
          writeFileSync(outputPath, content, { flag: downloadOptions.force ? 'w' : 'wx' });
        } catch (error) {
          throw new EmailError(
            'invalid_request',
            `Could not write attachment to ${outputPath}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        printOutput(
          {
            data: {
              output: outputPath,
              mimeType: mimeType ?? 'application/octet-stream',
              sizeBytes: content.length,
            },
            ...(warning ? { warnings: [warning] } : {}),
          },
          options.selectedFormat(),
        );
      })(),
    );
}
