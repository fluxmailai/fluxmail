import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHECKS, failures, overruns, runChecks } from './ci/checks.mjs';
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

  it('lists every failure, and every check over its budget separately', () => {
    const results = [
      { name: 'Lint', status: 1, seconds: 0.4, budget: 1 },
      { name: 'Format', status: 0, seconds: 0.2, budget: 1 },
      { name: 'Typecheck', status: 0, seconds: 6.25, budget: 5 },
      { name: 'Public docs', status: 2, seconds: 9, budget: 6 },
    ];
    expect(failures(results)).toEqual(['Lint failed.', 'Public docs failed.']);
    expect(overruns(results)).toEqual([
      'Typecheck took 6.3s, over its 5s budget.',
      'Public docs took 9.0s, over its 6s budget.',
    ]);
  });

  it('keep their budgets within the job budget, less its setup', () => {
    expect(CHECKS.reduce((total, check) => total + check.budget, 0)).toBeLessThanOrEqual(35 - 15);
  });
});

describe('job budget', () => {
  const now = () => Math.floor(Date.now() / 1000);
  const budget = (env: Record<string, string>) =>
    spawnSync('bash', [path.join(repositoryRoot, 'scripts/ci/budget.sh'), '35'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', ...env },
    });

  it('passes a job within its budget and warns about slow setup', () => {
    const result = budget({ JOB_STARTED: String(now() - 30), SETUP_DONE: String(now() - 10) });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('::warning::Setup took 20s, over its 15s budget.');
  });

  it('fails a job over its budget', () => {
    const result = budget({ JOB_STARTED: String(now() - 40) });
    expect(result.status).toBe(1);
    // The script reads the clock a moment later, which can be the next second.
    expect(result.stdout).toMatch(/::error::The job took 4[01]s, over its 35s budget\./);
  });

  it('only warns when the shard ran test files main has not timed yet', () => {
    const result = budget({ JOB_STARTED: String(now() - 40), UNTIMED_TEST_FILES: '2' });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /::warning::The job took 4[01]s, over its 35s budget, with 2 test files main hasn't timed yet\./,
    );
  });

  it('only warns when the job installed dependencies the cache missed', () => {
    const result = budget({ JOB_STARTED: String(now() - 40), DEPENDENCY_CACHE: 'cold' });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      /::warning::The job took 4[01]s, over its 35s budget, because it installed dependencies the cache didn't have\./,
    );
  });
});
