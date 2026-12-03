import { defineConfig } from 'vitest/config';

// CI runs each project on its own runner, and starts GreenMail only for the
// integration project. Files go to a project by name, so a test that needs
// GreenMail must end in Integration.test.ts. The slow end-to-end files end in
// E2E.test.ts.
const integration = ['test/**/*E2E.test.ts', 'test/**/*Integration.test.ts'];

export default defineConfig({
  test: {
    projects: [
      { extends: true, test: { name: 'integration', include: integration } },
      { extends: true, test: { name: 'unit', include: ['test/**/*.test.ts'], exclude: integration } },
    ],
  },
});
