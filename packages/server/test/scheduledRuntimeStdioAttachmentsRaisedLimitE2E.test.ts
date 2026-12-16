import { describe, it } from 'vitest';
import { acceptsAttachmentsAtLimit, attachmentLimitCases } from './scheduledRuntimeFixtures.js';

describe('scheduled delivery over stdio', { timeout: 20_000 }, () => {
  it.each(attachmentLimitCases.filter(({ limitMb }) => limitMb === '12'))(
    '$era stdio accepts attachments at the configured limit ($limitMb)',
    acceptsAttachmentsAtLimit,
  );
});
