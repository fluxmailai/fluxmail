import { describe, expect, it, vi } from 'vitest';
import { EmailError, type Provider, type SearchCapabilities } from '@fluxmail/core';
import { withOperationTiming } from '../src/operationTiming.js';
import { FULL_PERMISSION_POLICY } from '../src/permissions.js';
import { EmailService } from '../src/service/emailService.js';
import { accounts, openDb } from '../src/storage/db.js';
import { captureOperation, type Telemetry } from '../src/telemetry.js';

const search: SearchCapabilities = {
  filters: ['folder', 'text', 'from', 'to', 'subject', 'read', 'starred', 'hasAttachment', 'after', 'before'],
  folderRoles: {
    inbox: 'available',
    sent: 'available',
    drafts: 'available',
    archive: 'available',
    spam: 'available',
    trash: 'available',
    all: 'available',
  },
  nativeQuery: { syntax: 'gmail', availability: 'available' },
};

interface Mailbox {
  id: string;
  provider: Provider;
  status?: 'active' | 'disabled';
  listMessages: ReturnType<typeof vi.fn>;
}

function serviceFor(mailboxes: Mailbox[]): EmailService {
  const db = openDb(':memory:');
  for (const mailbox of mailboxes) {
    db.insert(accounts)
      .values({
        id: mailbox.id,
        provider: mailbox.provider,
        email: `${mailbox.id}@private.example`,
        status: mailbox.status ?? 'active',
        createdAt: Date.now(),
      })
      .run();
  }
  const find = (id: string) => {
    const mailbox = mailboxes.find((item) => item.id === id);
    if (!mailbox) throw new EmailError('not_found', `No account with id "${id}"`);
    return mailbox;
  };
  const account = (mailbox: Mailbox) => ({
    id: mailbox.id,
    provider: mailbox.provider,
    email: `${mailbox.id}@private.example`,
    status: mailbox.status ?? 'active',
    ownerMemberId: 'member_ann',
  });
  const registry = {
    resolveAccountId: () => mailboxes[0]!.id,
    listAccounts: () => mailboxes.map(account),
    getAccount: (id: string) => account(find(id)),
    getProvider: (id: string) => ({ capabilities: { search }, listMessages: find(id).listMessages }),
    markStatus: vi.fn(),
  };
  return new EmailService(registry as never, db, undefined, Buffer.alloc(32, 7));
}

/** Run one operation the way an MCP or REST handler does and return the event it reports. */
async function reported(run: () => Promise<unknown>): Promise<Record<string, unknown>> {
  const capture = vi.fn();
  const telemetry: Telemetry = { capture, shutdown: async () => {} };
  await withOperationTiming(async () => {
    const startedAt = performance.now();
    try {
      await run();
      captureOperation(telemetry, {
        productSurface: 'mcp',
        operation: 'list_emails',
        outcome: 'success',
        durationMs: performance.now() - startedAt,
      });
    } catch (error) {
      captureOperation(telemetry, {
        productSurface: 'mcp',
        operation: 'list_emails',
        outcome: 'error',
        errorCode: error instanceof EmailError ? error.code : 'internal',
        error,
        durationMs: performance.now() - startedAt,
      });
    }
  });
  expect(capture).toHaveBeenCalledOnce();
  expect(capture.mock.calls[0]![0]).toBe('operation completed');
  return capture.mock.calls[0]![1] as Record<string, unknown>;
}

const PRIVATE = /private\.example|acct_|quarterly|provider-page|Invoices/;

describe('operation facts in telemetry', () => {
  it('reports the mail provider and a complete page on a successful list', async () => {
    const service = serviceFor([
      { id: 'acct_imap', provider: 'imap', listMessages: vi.fn().mockResolvedValue({ items: [], exhausted: true }) },
    ]);

    const event = await reported(() => service.listMessages('acct_imap', { text: 'quarterly report' }));

    expect(event).toMatchObject({ outcome: 'success', provider: 'imap', exhausted: true });
    expect(event).not.toHaveProperty('incomplete_reason');
    expect(JSON.stringify(event)).not.toMatch(PRIVATE);
  });

  it('reports why a page stopped before the end of its results', async () => {
    const service = serviceFor([
      {
        id: 'acct_imap',
        provider: 'imap',
        listMessages: vi.fn().mockResolvedValue({
          items: [],
          nextPageToken: 'provider-page-2',
          incomplete: true,
          incompleteReason: 'time_limit',
        }),
      },
    ]);

    const event = await reported(() => service.listMessages('acct_imap', { folder: 'Invoices' }));

    expect(event).toMatchObject({ provider: 'imap', exhausted: false, incomplete_reason: 'time_limit' });
    expect(JSON.stringify(event)).not.toMatch(PRIVATE);
  });

  it('leaves out an incomplete reason that is not on the fixed list', async () => {
    const service = serviceFor([
      {
        id: 'acct_gmail',
        provider: 'gmail',
        listMessages: vi.fn().mockResolvedValue({ items: [], incomplete: true, incompleteReason: 'Invoices folder' }),
      },
    ]);

    const event = await reported(() => service.listMessages('acct_gmail', {}));

    expect(event).toMatchObject({ provider: 'gmail', exhausted: false });
    expect(event).not.toHaveProperty('incomplete_reason');
  });

  it('reports a batch across providers as mixed and exhausted only when every mailbox is', async () => {
    const service = serviceFor([
      { id: 'acct_imap', provider: 'imap', listMessages: vi.fn().mockResolvedValue({ items: [], exhausted: true }) },
      {
        id: 'acct_outlook',
        provider: 'outlook',
        listMessages: vi.fn().mockResolvedValue({
          items: [],
          nextPageToken: 'provider-page-2',
          incomplete: true,
          incompleteReason: 'scan_limit',
        }),
      },
    ]);

    const event = await reported(() =>
      service.searchMessagesBatch({ accounts: [{ accountId: 'acct_imap' }, { accountId: 'acct_outlook' }], query: {} }),
    );

    expect(event).toMatchObject({ provider: 'mixed', exhausted: false, incomplete_reason: 'scan_limit' });
  });

  it('reports a batch with a failed mailbox as not exhausted', async () => {
    const service = serviceFor([
      { id: 'acct_imap', provider: 'imap', listMessages: vi.fn().mockResolvedValue({ items: [], exhausted: true }) },
      {
        id: 'acct_gmail',
        provider: 'gmail',
        listMessages: vi.fn().mockRejectedValue(new EmailError('provider_unavailable', 'private.example is down')),
      },
    ]);

    const event = await reported(() =>
      service.searchMessagesBatch({ accounts: [{ accountId: 'acct_imap' }, { accountId: 'acct_gmail' }], query: {} }),
    );

    expect(event).toMatchObject({ provider: 'mixed', exhausted: false });
    expect(JSON.stringify(event)).not.toMatch(PRIVATE);
  });

  it('reports no provider or page for an operation that opens no mailbox', async () => {
    const event = await reported(async () => {});

    expect(event).not.toHaveProperty('provider');
    expect(event).not.toHaveProperty('exhausted');
  });

  it('names why a request was refused without its message', async () => {
    const listMessages = vi
      .fn()
      .mockResolvedValueOnce({ items: [], nextPageToken: 'provider-page-2', exhausted: false })
      .mockRejectedValueOnce(new EmailError('invalid_request', 'The mailbox Invoices changed after this page token.'));
    const service = serviceFor([
      { id: 'acct_imap', provider: 'imap', listMessages },
      { id: 'acct_off', provider: 'gmail', status: 'disabled', listMessages: vi.fn() },
    ]);
    const first = await service.listMessages('acct_imap', { text: 'quarterly report' }, { pageSize: 10 });

    const cases: Array<[string, () => Promise<unknown>]> = [
      [
        'page_token',
        () => service.listMessages('acct_imap', { text: 'quarterly report' }, { pageSize: 10, pageToken: 'bad.token' }),
      ],
      [
        'page_token',
        () =>
          service.listMessages(
            'acct_imap',
            { text: 'quarterly report' },
            { pageSize: 10, pageToken: first.nextPageToken! },
          ),
      ],
      ['account_disabled', () => service.listMessages('acct_off', {})],
      ['search_context_without_text', () => service.listMessages('acct_imap', {}, { includeSearchContext: true })],
      ['batch_accounts', () => service.searchMessagesBatch({ accounts: [], query: {} })],
      [
        'batch_accounts',
        () =>
          service.searchMessagesBatch({
            accounts: [{ accountId: 'acct_imap' }, { accountId: 'acct_imap' }],
            query: {},
          }),
      ],
    ];
    for (const [reason, run] of cases) {
      const event = await reported(run);
      expect(event).toMatchObject({ outcome: 'error', error_code: 'invalid_request', invalid_request_reason: reason });
      expect(JSON.stringify(event)).not.toMatch(PRIVATE);
    }
  });

  it('names a call that left out the mailbox when the connection can reach several, or none', async () => {
    const mailboxes: Mailbox[] = [
      { id: 'acct_imap', provider: 'imap', listMessages: vi.fn() },
      { id: 'acct_gmail', provider: 'gmail', listMessages: vi.fn() },
    ];
    const principal = (accountIds: string[] | null) => ({
      kind: 'api_key' as const,
      issuerId: null,
      principalId: 'key_test',
      keyId: 'key_test',
      memberId: 'member_ann',
      role: 'admin' as const,
      permissions: FULL_PERMISSION_POLICY,
      accountIds,
    });

    const several = await reported(() =>
      serviceFor(mailboxes).withPrincipal(principal(null)).listMessages(undefined, {}),
    );
    expect(several).toMatchObject({ error_code: 'invalid_request', invalid_request_reason: 'account_required' });
    // The refusal lists the mailboxes to choose from. None of that reaches the event.
    expect(JSON.stringify(several)).not.toMatch(PRIVATE);
    expect(several).not.toHaveProperty('provider');

    const none = await reported(() => serviceFor(mailboxes).withPrincipal(principal([])).listMessages(undefined, {}));
    expect(none).toMatchObject({ error_code: 'invalid_request', invalid_request_reason: 'no_accounts' });
  });

  it('leaves the reason off a refusal that has its own diagnostic or provider failure', async () => {
    const listMessages = vi
      .fn()
      .mockResolvedValueOnce({ items: [], nextPageToken: 'provider-page-2', exhausted: false })
      .mockRejectedValueOnce(
        new EmailError('invalid_request', 'Bad request from private.example', undefined, {
          provider: 'gmail',
          reason: 'http_error',
          httpStatus: 400,
        }),
      );
    const service = serviceFor([{ id: 'acct_gmail', provider: 'gmail', listMessages }]);
    const first = await service.listMessages('acct_gmail', {}, { pageSize: 10 });

    const refusedByProvider = await reported(() =>
      service.listMessages('acct_gmail', {}, { pageSize: 10, pageToken: first.nextPageToken! }),
    );
    expect(refusedByProvider).toMatchObject({ error_code: 'invalid_request', provider_http_status: 400 });
    expect(refusedByProvider).not.toHaveProperty('invalid_request_reason');

    const badDates = await reported(() =>
      service.listMessages('acct_gmail', { after: '2026-10-24', before: '2026-10-24' }),
    );
    expect(badDates).toMatchObject({ error_code: 'invalid_request', search_diagnostic: 'invalid_date_range' });
    expect(badDates).not.toHaveProperty('invalid_request_reason');
  });
});
