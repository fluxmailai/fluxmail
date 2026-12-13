import type { InvalidArgumentReason } from './invalidArguments.js';
import { MAX_THREAD_PAGE_SIZE } from './results.js';
import type { SharedToolName } from './tools.js';

type ArgumentMessages = Partial<Record<InvalidArgumentReason, string>>;

const threadPageSizeRange = `must be from 1 to ${MAX_THREAD_PAGE_SIZE}`;

/**
 * Messages both products give in place of the validator's default text when a shared tool rejects
 * an argument, keyed by tool, argument and the reason telemetry reports. Each product passes the
 * message to its own validator for that check. Once Cloud's validator reads a message from here, a
 * wording change reaches Cloud with its next `@fluxmail/core` update. A new entry still needs Cloud
 * to read it.
 */
export const SHARED_ARGUMENT_MESSAGES = {
  get_thread: {
    // Agents often pass the 100 that list_emails and search_emails accept, so the error says the
    // limit and how to read more instead of only naming the bound.
    pageSize: {
      too_small: threadPageSizeRange,
      too_big: `${threadPageSizeRange}. Pass nextPageToken as pageToken to read more`,
    },
  },
} as const satisfies Partial<Record<SharedToolName, Record<string, ArgumentMessages>>>;
