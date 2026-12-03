import { defineConfig } from 'vitest/config';

// Tests that start CLI or server processes, or talk to GreenMail, take most of
// the suite's time. CI runs each project on its own runner.
const integration = ['test/**/*E2E.test.ts', 'test/**/*Integration.test.ts'];

export default defineConfig({
  test: {
    projects: [
      { extends: true, test: { name: 'integration', include: integration } },
      { extends: true, test: { name: 'unit', include: ['test/**/*.test.ts'], exclude: integration } },
    ],
  },
});
