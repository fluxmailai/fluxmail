import { describe, expect, it } from 'vitest';
import { importsOf, selectTests } from './ci/select-tests.mjs';

const packages = [
  { dir: 'packages/core', name: '@fluxmail/core' },
  { dir: 'packages/server', name: 'fluxmail' },
];
const sources = new Map([
  ['packages/core/src/index.ts', "export * from './mail.js';"],
  ['packages/core/src/mail.ts', 'export const mail = 1;'],
  ['packages/core/src/pdf.ts', 'export const pdf = 1;'],
  ['packages/core/test/mail.test.ts', "import { mail } from '../src/mail.js';"],
  ['packages/core/test/pdf.test.ts', "import { pdf } from '../src/pdf.js';"],
  ['packages/server/src/cli.ts', "import { mail } from '@fluxmail/core';\nimport { run } from './run.js';"],
  ['packages/server/src/run.ts', 'export const run = 1;'],
  ['packages/server/src/other.ts', 'export const other = 1;'],
  ['packages/server/test/helpers.ts', "export { run } from '../src/run.js';"],
  ['packages/server/test/run.test.ts', "import { run } from './helpers.js';"],
  ['packages/server/test/other.test.ts', "import { other } from '../src/other.js';"],
  ['packages/server/test/cliE2E.test.ts', "import { spawn } from 'node:child_process';"],
  ['scripts/docs.test.ts', "import '../packages/server/dist/index.js';"],
]);
const testFiles = [...sources.keys()]
  .filter((file) => file.endsWith('.test.ts'))
  .toSorted((a, b) => a.localeCompare(b));
const select = (changed: string[] | null) => selectTests({ changed, testFiles, sources, packages });
const selected = (changed: string[]) => {
  const result = select(changed);
  if (result.all) throw new Error(`Expected a selection, but every test runs: ${result.reason}`);
  return result.selected;
};

describe('test selection', () => {
  it('runs every test when the changes are unknown or reach outside the narrowed folders', () => {
    expect(select(null)).toMatchObject({ all: true });
    for (const file of [
      'pnpm-lock.yaml',
      'package.json',
      'packages/core/package.json',
      'packages/server/tsconfig.json',
      'vitest.config.ts',
      '.github/workflows/ci.yml',
      'scripts/ci/test-shard.mjs',
      'test/fixtures/source.ts',
      'Dockerfile',
      'mcpb/manifest.template.json',
    ]) {
      expect(select(['packages/server/src/other.ts', file]), file).toMatchObject({ all: true });
    }
  });

  it('runs tests that import a changed file, directly or through helpers', () => {
    expect(selected(['packages/server/src/other.ts'])).toEqual([
      'packages/server/test/cliE2E.test.ts',
      'packages/server/test/other.test.ts',
      'scripts/docs.test.ts',
    ]);
    expect(selected(['packages/server/src/run.ts'])).toEqual([
      'packages/server/test/cliE2E.test.ts',
      'packages/server/test/run.test.ts',
      'scripts/docs.test.ts',
    ]);
  });

  it('runs every test that loads a package through its build', () => {
    // The server's cli.ts loads the build of core, and the CLI process and the docs script load the
    // server. The server's other tests import nothing that loads core.
    expect(selected(['packages/core/src/pdf.ts'])).toEqual([
      'packages/core/test/pdf.test.ts',
      'packages/server/test/cliE2E.test.ts',
      'scripts/docs.test.ts',
    ]);
  });

  it('treats a changed file in src that is not code as a change to the whole src folder', () => {
    expect(selected(['packages/core/src/template.html'])).toEqual(
      selected(['packages/core/src/mail.ts', 'packages/core/src/pdf.ts']),
    );
  });

  it('runs a changed test, the tests that use a changed helper, and every test of a package whose test data changed', () => {
    expect(selected(['packages/core/test/mail.test.ts'])).toEqual([
      'packages/core/test/mail.test.ts',
      'scripts/docs.test.ts',
    ]);
    expect(selected(['packages/server/test/helpers.ts'])).toEqual([
      'packages/server/test/run.test.ts',
      'scripts/docs.test.ts',
    ]);
    expect(selected(['packages/server/test/fixtures/message.eml'])).toEqual([
      'packages/server/test/cliE2E.test.ts',
      'packages/server/test/other.test.ts',
      'packages/server/test/run.test.ts',
      'scripts/docs.test.ts',
    ]);
  });

  it('runs only the tests in scripts/ for docs, agent files and scripts changes', () => {
    for (const file of [
      'docs/public/pages/setup.md',
      'CHANGELOG.md',
      'README.md',
      '.claude/hooks/require-code-review.mjs',
      '.claude-plugin/marketplace.json',
      'integrations/claude-code/skills/mail/SKILL.md',
      'server.json',
      'scripts/release.mjs',
    ]) {
      expect(selected([file]), file).toEqual(['scripts/docs.test.ts']);
    }
    // Markdown inside a package can be read by its code, so it doesn't count.
    expect(select(['packages/server/README.md'])).toMatchObject({ all: true });
  });

  it('always runs a test whose relative import cannot be found', () => {
    const withMissing = new Map(sources).set('packages/core/test/missing.test.ts', "import '../src/gone.js';");
    const result = selectTests({
      changed: ['packages/server/src/other.ts'],
      testFiles: [...testFiles, 'packages/core/test/missing.test.ts'],
      sources: withMissing,
      packages,
    });
    expect(result).toMatchObject({
      all: false,
      selected: expect.arrayContaining(['packages/core/test/missing.test.ts']),
    });
  });

  it('reads static, dynamic, side-effect and require imports', () => {
    expect(
      importsOf(
        "import a from './a.js';\nexport { b } from './b.js';\nawait import('./c.js');\nimport './d.js';\nrequire('./e.js');",
      ),
    ).toEqual(['./a.js', './b.js', './c.js', './d.js', './e.js']);
  });

  it('runs tests that load a changed file by path instead of importing it', () => {
    const byPath = new Map([
      ...sources,
      [
        'packages/core/src/pdf.ts',
        "new Worker(new URL(import.meta.url.endsWith('.ts') ? './pdfWorker.ts' : './pdfWorker.js', import.meta.url));",
      ],
      ['packages/core/src/pdfWorker.ts', 'export {};'],
      ['packages/core/test/fixtures/child.ts', 'export {};'],
      [
        'packages/core/test/child.test.ts',
        "const entry = fileURLToPath(new URL('./fixtures/child.ts', import.meta.url));",
      ],
    ]);
    const tests = [...testFiles, 'packages/core/test/child.test.ts'];
    const pick = (changed: string[]) => selectTests({ changed, testFiles: tests, sources: byPath, packages });
    expect(pick(['packages/core/src/pdfWorker.ts'])).toMatchObject({
      selected: expect.arrayContaining(['packages/core/test/pdf.test.ts']),
    });
    expect(pick(['packages/core/test/fixtures/child.ts'])).toMatchObject({
      selected: expect.arrayContaining(['packages/core/test/child.test.ts']),
    });
  });

  it('does not count a regular expression or database exec as starting a process', () => {
    const execs = new Map([
      ...sources,
      ['packages/core/src/pdf.ts', "export const pdf = /x/.exec('x') ?? db.exec('select 1');"],
    ]);
    const result = selectTests({ changed: ['packages/core/src/mail.ts'], testFiles, sources: execs, packages });
    expect(result).toMatchObject({ all: false });
    expect(result.all ? [] : result.selected).not.toContain('packages/core/test/pdf.test.ts');
  });
});
