import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHECKS, failures, runChecks } from './ci/checks.mjs';
import { fileTime } from './ci/file-times-reporter.mjs';
import { assertCovers, fingerprint, partition, readReport } from './ci/test-shard.mjs';
import { repositoryRoot } from './release-config.mjs';
import { verify } from './ci/verify-shards.mjs';

const files = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts', 'e.test.ts'];

describe('test shard partition', () => {
  it('gives every file to exactly one shard and balances by time', () => {
    const shards = partition(files, { 'a.test.ts': 9_000, 'b.test.ts': 5_000, 'c.test.ts': 4_000 }, 2);
    expect(() => assertCovers(files, shards)).not.toThrow();
    expect(shards.map((shard) => shard.files)).toEqual([
      ['a.test.ts', 'e.test.ts'],
      ['b.test.ts', 'c.test.ts', 'd.test.ts'],
    ]);
  });

  it('depends only on its inputs', () => {
    const timings = { 'a.test.ts': 1, 'b.test.ts': 1, 'c.test.ts': 1 };
    expect(fingerprint(files, partition(files, timings, 3))).toBe(
      fingerprint(files, partition([...files].reverse().toSorted(), { ...timings }, 3)),
    );
  });

  it('still covers every file without times or with more shards than files', () => {
    expect(() => assertCovers(files, partition(files, {}, 3))).not.toThrow();
    expect(() => assertCovers(files, partition(files, {}, 8))).not.toThrow();
  });

  it('rejects a partition that drops or repeats a file', () => {
    expect(() =>
      assertCovers(files, [{ files: ['a.test.ts', 'b.test.ts'] }, { files: ['c.test.ts', 'd.test.ts'] }]),
    ).toThrow('No shard runs e.test.ts');
    expect(() => assertCovers(files, [{ files }, { files: ['a.test.ts'] }])).toThrow('a.test.ts is in shards 1 and 2');
  });
});

describe('vitest report', () => {
  it('flags a file whose tests were all skipped', () => {
    const file = (name: string, statuses: string[], status = 'passed') => ({
      name: path.join(repositoryRoot, name),
      status,
      startTime: 100,
      endTime: 350,
      assertionResults: statuses.map((testStatus) => ({ status: testStatus })),
    });
    const { reported, notRun } = readReport({
      testResults: [
        file('a.test.ts', ['passed', 'skipped']),
        file('b.test.ts', ['skipped', 'skipped']),
        file('c.test.ts', [], 'failed'),
      ],
    });
    expect(reported).toEqual(['a.test.ts', 'b.test.ts', 'c.test.ts']);
    expect(notRun).toEqual(['b.test.ts']);
  });
});

describe('file times', () => {
  it('count setup, imports, collection, hooks and tests', () => {
    expect(
      fileTime({
        environmentSetupDuration: 1,
        prepareDuration: 20,
        collectDuration: 300,
        setupDuration: 4,
        duration: 5_000.4,
      }),
    ).toBe(5_325);
  });
});

describe('shard reports', () => {
  const report = (shard: number, ran: string[], extra = {}) => ({
    shard,
    of: 2,
    fingerprint: 'f',
    selection: 'all',
    listed: files,
    files,
    ran,
    ...extra,
  });
  const selected = (shard: number, ran: string[], extra = {}) =>
    report(shard, ran, { selection: 'selected', files: ['a.test.ts', 'c.test.ts'], ...extra });

  it('pass when the shards ran every file once', () => {
    expect(verify([report(1, ['a.test.ts', 'b.test.ts']), report(2, ['c.test.ts', 'd.test.ts', 'e.test.ts'])])).toEqual(
      [],
    );
  });

  it('pass when the shards ran every selected file once', () => {
    expect(verify([selected(1, ['a.test.ts']), selected(2, ['c.test.ts'])])).toEqual([]);
  });

  it('fail when a selected file did not run, a full run left files out, or the shards selected differently', () => {
    expect(verify([selected(1, ['a.test.ts']), selected(2, [])])).toContain('No shard ran c.test.ts.');
    expect(
      verify([selected(1, ['a.test.ts'], { selection: 'all' }), selected(2, ['c.test.ts'], { selection: 'all' })]),
    ).toContain('The shards were to run every test file but left some out.');
    expect(verify([selected(1, ['a.test.ts']), report(2, ['c.test.ts'])])).toContain(
      'Shard 2 picked different test files to run from shard 1.',
    );
    expect(
      verify([selected(1, ['z.test.ts'], { files: ['z.test.ts'] }), selected(2, [], { files: ['z.test.ts'] })]),
    ).toContain('The shards picked files that are not tests: z.test.ts.');
  });

  it('fail when a shard is missing, a file did not run or ran twice, or the shards disagree', () => {
    expect(verify([report(1, files)])).toContain('Expected reports from shards 1, 2 but got 1.');
    expect(verify([report(1, ['a.test.ts']), report(2, ['c.test.ts', 'd.test.ts', 'e.test.ts'])])).toContain(
      'No shard ran b.test.ts.',
    );
    expect(
      verify([report(1, ['a.test.ts', 'b.test.ts']), report(2, ['a.test.ts', 'c.test.ts', 'd.test.ts', 'e.test.ts'])]),
    ).toContain('a.test.ts ran in shards 1 and 2.');
    expect(
      verify([
        report(1, ['a.test.ts', 'b.test.ts']),
        report(2, ['c.test.ts', 'd.test.ts', 'e.test.ts'], { fingerprint: 'g' }),
      ]),
    ).toContain('Shard 2 computed a different partition from shard 1.');
    expect(verify([])).toEqual(['No shard reports were found.']);
  });
});

describe('CI checks', () => {
  it('run scripts that package.json defines', () => {
    const { scripts } = JSON.parse(readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'));
    expect(CHECKS.filter((check) => !(check.script in scripts))).toEqual([]);
  });

  it('keep going after a check fails', () => {
    const ran: string[] = [];
    const results = runChecks(CHECKS, (check: { name: string }) => {
      ran.push(check.name);
      return check.name === 'Build' ? 1 : 0;
    });
    expect(ran).toEqual(CHECKS.map((check) => check.name));
    expect(failures(results)).toEqual(['Build failed.']);
  });

  it('lists every failure', () => {
    const results = [
      { name: 'Lint', status: 1, seconds: 0.4 },
      { name: 'Format', status: 0, seconds: 0.2 },
      { name: 'Public docs', status: 2, seconds: 9 },
    ];
    expect(failures(results)).toEqual(['Lint failed.', 'Public docs failed.']);
  });
});
