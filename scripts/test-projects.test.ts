import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { repositoryRoot } from './release-config.mjs';

describe('vitest projects', () => {
  it('include every test file in the repository', () => {
    // `pnpm test` and CI run the projects in vitest.config.ts, so a test file outside them would
    // never run. Untracked files count too, so the test also catches a new file before its commit.
    const files = execFileSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '*.test.ts', '*.test.mjs', '*.spec.ts'],
      {
        cwd: repositoryRoot,
        encoding: 'utf8',
      },
    )
      .split('\n')
      .filter(Boolean)
      .toSorted((a, b) => a.localeCompare(b));
    const listed = JSON.parse(
      execFileSync(path.join(repositoryRoot, 'node_modules/.bin/vitest'), ['list', '--filesOnly', '--json'], {
        cwd: repositoryRoot,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      }),
    ) as Array<{ file: string }>;
    const included = [...new Set(listed.map((entry) => path.relative(repositoryRoot, entry.file)))].toSorted((a, b) =>
      a.localeCompare(b),
    );
    expect(files.length).toBeGreaterThan(0);
    expect(included).toEqual(files);
  }, 30_000);
});
