import { describe, it } from 'vitest';
import { recoversAfterCrash } from './scheduledRuntimeFixtures.js';

describe('scheduled delivery crash recovery', { timeout: 20_000 }, () => {
  it.each(['after-success'])(
    'recovers after a process crash at %s without replacing an unresolved delivery',
    recoversAfterCrash,
  );
});
