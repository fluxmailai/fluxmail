import { AsyncLocalStorage } from 'node:async_hooks';
import { MAIL_PROVIDERS, type Provider } from '@fluxmail/core';

/** Steps of a mail operation whose time is worth seeing on its own. */
export type TimedStep = 'imap_connect' | 'imap_list' | 'imap_select' | 'imap_search' | 'imap_fetch' | 'imap_other';

/** Why a list or search page stopped before the end of its results. */
export const INCOMPLETE_REASONS = ['scan_limit', 'provider_limit', 'time_limit'] as const;
export type IncompleteReason = (typeof INCOMPLETE_REASONS)[number];

interface OperationTiming {
  /** Time in steps that have finished. */
  finished: Partial<Record<TimedStep, number>>;
  /** Steps still running, such as a search that a timeout abandoned. */
  running: Set<{ step: TimedStep; started: number }>;
  /** The mail providers of the mailboxes the operation used. */
  providers: Set<Provider>;
  /** What the operation's list or search pages returned, taken together. */
  search?: { exhausted: boolean; incompleteReason?: IncompleteReason };
}

const timing = new AsyncLocalStorage<OperationTiming>();

/** Run one MCP or REST operation, collecting the time its steps take and what its mailboxes are. */
export function withOperationTiming<T>(run: () => T): T {
  return timing.run({ finished: {}, running: new Set(), providers: new Set() }, run);
}

/** Record the provider of a mailbox the current operation uses. */
export function noteOperationProvider(provider: Provider): void {
  timing.getStore()?.providers.add(provider);
}

/**
 * Record a list or search page the current operation returns. A batch records one per mailbox and then
 * its own result, so the operation is exhausted only when every one of them is.
 */
export function noteSearchPage(page: { exhausted: boolean; incompleteReason?: string }): void {
  const current = timing.getStore();
  if (!current) return;
  // A batch reports the reason of the first page that stopped early.
  const reason = current.search?.incompleteReason ?? INCOMPLETE_REASONS.find((item) => item === page.incompleteReason);
  current.search = {
    exhausted: (current.search?.exhausted ?? true) && page.exhausted,
    ...(reason ? { incompleteReason: reason } : {}),
  };
}

/**
 * What the current operation's mailboxes and pages were: the mail provider, or `mixed` when it used
 * mailboxes of more than one, and for a list or search whether its results ran out and why they
 * stopped early. Each value comes from a fixed list.
 */
export function operationFactProperties(): {
  provider?: Provider | 'mixed';
  exhausted?: boolean;
  incomplete_reason?: IncompleteReason;
} {
  const current = timing.getStore();
  if (!current) return {};
  const providers = [...current.providers].filter((provider) => MAIL_PROVIDERS.includes(provider));
  return {
    ...(providers.length ? { provider: providers.length === 1 ? providers[0]! : ('mixed' as const) } : {}),
    ...(current.search
      ? {
          exhausted: current.search.exhausted,
          ...(current.search.incompleteReason ? { incomplete_reason: current.search.incompleteReason } : {}),
        }
      : {}),
  };
}

/**
 * Add a step's time to the current operation. Overlapping steps add up, so a
 * batch call's steps can total more than its duration, and an IMAP command's
 * time includes its wait behind earlier commands on the same connection. It
 * uses the same clock as an operation's duration.
 */
export async function measureStep<T>(step: TimedStep, run: () => Promise<T>): Promise<T> {
  const current = timing.getStore();
  const entry = { step, started: performance.now() };
  current?.running.add(entry);
  try {
    return await run();
  } finally {
    if (current) {
      current.running.delete(entry);
      current.finished[step] = (current.finished[step] ?? 0) + (performance.now() - entry.started);
    }
  }
}

/**
 * Where the current operation's time went, leaving out steps it didn't take.
 * A step still running, as when the operation timed out waiting for it, counts
 * up to now.
 */
export function operationTimingProperties(): Partial<Record<`${TimedStep}_ms`, number>> {
  const current = timing.getStore();
  if (!current) return {};
  const totals = { ...current.finished };
  const now = performance.now();
  for (const { step, started } of current.running) totals[step] = (totals[step] ?? 0) + (now - started);
  return Object.fromEntries(Object.entries(totals).map(([step, ms]) => [`${step}_ms`, Math.round(ms)]));
}
