import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { notReported, selectSince } from './ci/run-tests.mjs';
import { repositoryRoot } from './release-config.mjs';

describe('CI test runner', () => {
  it('finds selected files missing from vitest report', () => {
    const report = {
      testResults: [{ name: path.join(repositoryRoot, 'a.test.ts') }, { name: path.join(repositoryRoot, 'c.test.ts') }],
    };
    expect(notReported(['a.test.ts', 'b.test.ts', 'c.test.ts'], report)).toEqual(['b.test.ts']);
    expect(notReported(['a.test.ts'], report)).toEqual([]);
  });

  it('runs every file when the base commit is unknown or not the expected one', () => {
    expect(selectSince('no-such-commit', undefined, ['a.test.ts'])).toMatchObject({ all: true });
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot, encoding: 'utf8' }).trim();
    expect(selectSince('HEAD', '0'.repeat(40), ['a.test.ts'])).toMatchObject({
      all: true,
      reason: `HEAD is ${head.slice(0, 12)}, not the base branch's ${'0'.repeat(12)}`,
    });
  });
});
