// Shared setup for the CLI stdio process tests.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';

export const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

export function environment(): NodeJS.ProcessEnv {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'fluxmail-stdio-e2e-'));
  vi.stubEnv('FLUXMAIL_DATA_DIR', dataDir);
  vi.stubEnv('FLUXMAIL_ENCRYPTION_KEY', 'bd'.repeat(32));
  vi.stubEnv('FLUXMAIL_TELEMETRY', '0');
  return { ...process.env, NO_UPDATE_NOTIFIER: '1' };
}
