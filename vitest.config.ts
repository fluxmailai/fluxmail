import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The server's files that start a mail server or the CLI. CI runs every project against GreenMail.
const integration = ['packages/server/test/**/*E2E.test.ts', 'packages/server/test/**/*Integration.test.ts'];

export default defineConfig({
  // Package test scripts load this file from their own directory.
  root: fileURLToPath(new URL('.', import.meta.url)),
  test: {
    // Each file gets its own module graph. Worker threads would be lighter, but they share the
    // process: the server's signal handling reaches the test runner itself, and os.homedir() ignores
    // a stubbed HOME. vmForks reuses processes too, but a socket error loses its code crossing VM
    // contexts. Neither happens in production, so the tests run in separate processes.
    pool: 'forks',
    isolate: true,
    // Files and the tests in them run in a random order, so a test that only passes after another
    // one fails. Rerun a failure with the seed printed at the start: --sequence.seed=<seed>.
    sequence: { shuffle: true },
    // Each file runs in a new process, so nothing one file changes reaches the next. Within a file,
    // spies, stubbed globals and stubbed environment variables are undone before every test, which
    // also undoes any made in beforeAll or at the top of the file.
    restoreMocks: true,
    unstubGlobals: true,
    unstubEnvs: true,
    projects: [
      { extends: true, test: { name: 'core', include: ['packages/core/test/**/*.test.ts'] } },
      { extends: true, test: { name: 'provider-gmail', include: ['packages/provider-gmail/test/**/*.test.ts'] } },
      { extends: true, test: { name: 'provider-imap', include: ['packages/provider-imap/test/**/*.test.ts'] } },
      { extends: true, test: { name: 'provider-outlook', include: ['packages/provider-outlook/test/**/*.test.ts'] } },
      { extends: true, test: { name: 'server-integration', include: integration } },
      {
        extends: true,
        test: { name: 'server-unit', include: ['packages/server/test/**/*.test.ts'], exclude: integration },
      },
      { extends: true, test: { name: 'scripts', include: ['scripts/*.test.ts'] } },
    ],
  },
});
