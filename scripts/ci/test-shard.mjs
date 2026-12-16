#!/usr/bin/env node
// Runs one CI test shard.
//
//   node scripts/ci/test-shard.mjs --shard 3 --of 8 --timings <file> --out <dir> [--since <commit> --expect-base <sha>]
//
// Without --since every test file runs. With it, only the files that the changes since <commit> can
// reach run (scripts/ci/select-tests.mjs), and every file runs if <commit> isn't <sha>. Every shard
// lists the same test files, selects the same ones and reads the same timings, so every shard
// computes the same partition. Each one checks that the partition gives every file to exactly one shard, runs its
// own files with vitest, and checks from vitest's report that it ran exactly those files and that
// none was skipped as a whole. It writes the partition's fingerprint and the files it ran to <out>,
// so the "Build and test" job can check that the shards agreed and together ran every selected file. The
// file durations it writes there are what main records for the next run to balance on.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { changedSince, readPackages, readSources, selectTests } from './select-tests.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const SLOW_FILE_MS = 20_000;

/** Every test file vitest.config.ts includes, relative to the repository root and sorted. */
export function listTestFiles(root = ROOT) {
  const output = execFileSync(path.join(root, 'node_modules/.bin/vitest'), ['list', '--filesOnly', '--json'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const files = JSON.parse(output).map((entry) => path.relative(root, entry.file));
  return [...new Set(files)].toSorted((a, b) => a.localeCompare(b));
}

/**
 * Splits files into `count` shards with the longest-processing-time rule: the slowest file goes to
 * the shard with the least work so far. A file without a recorded time counts as the median time.
 * Ties go to the lower shard and files of equal time keep their name order, so the result depends
 * only on the inputs.
 */
export function partition(files, timings, count) {
  const known = files.map((file) => timings[file]).filter((ms) => Number.isFinite(ms) && ms >= 0);
  const fallback = known.length > 0 ? known.toSorted((a, b) => a - b)[Math.floor(known.length / 2)] : 1_000;
  const weighted = files
    .map((file) => ({ file, ms: Number.isFinite(timings[file]) && timings[file] >= 0 ? timings[file] : fallback }))
    .toSorted((a, b) => b.ms - a.ms || a.file.localeCompare(b.file));
  const shards = Array.from({ length: count }, () => ({ files: [], ms: 0 }));
  for (const { file, ms } of weighted) {
    let target = shards[0];
    for (const shard of shards) if (shard.ms < target.ms) target = shard;
    target.files.push(file);
    target.ms += ms;
  }
  for (const shard of shards) shard.files.sort((a, b) => a.localeCompare(b));
  return shards;
}

/** Throws unless every file is in exactly one shard. */
export function assertCovers(files, shards) {
  const seen = new Map();
  for (const [index, shard] of shards.entries()) {
    for (const file of shard.files) {
      if (seen.has(file)) throw new Error(`${file} is in shards ${seen.get(file) + 1} and ${index + 1}.`);
      seen.set(file, index);
    }
  }
  const missing = files.filter((file) => !seen.has(file));
  const extra = [...seen.keys()].filter((file) => !files.includes(file));
  if (missing.length > 0) throw new Error(`No shard runs ${missing.join(', ')}.`);
  if (extra.length > 0) throw new Error(`Shards run files that are not tests: ${extra.join(', ')}.`);
}

export function fingerprint(files, shards) {
  return createHash('sha256')
    .update(JSON.stringify({ files, shards: shards.map((shard) => shard.files) }))
    .digest('hex');
}

/** The files vitest's JSON report lists, and any of them whose tests were all skipped. */
export function readReport(report) {
  const reported = [];
  const notRun = [];
  for (const result of report.testResults) {
    const file = path.relative(ROOT, result.name);
    reported.push(file);
    const ran = result.assertionResults.some((test) => test.status === 'passed' || test.status === 'failed');
    if (!ran && result.status !== 'failed') notRun.push(file);
  }
  return { reported: reported.toSorted((a, b) => a.localeCompare(b)), notRun };
}

/**
 * The test files the changes since `since` can reach. When `since` isn't the expected base commit,
 * or git can't tell what changed, every file runs.
 */
function selectSince(since, expectedBase, listed) {
  let commit;
  try {
    commit = execFileSync('git', ['rev-parse', '--verify', `${since}^{commit}`], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return { all: true, reason: `${since} is not a commit in this checkout` };
  }
  if (expectedBase && commit !== expectedBase) {
    return {
      all: true,
      reason: `${since} is ${commit.slice(0, 12)}, not the base branch's ${expectedBase.slice(0, 12)}`,
    };
  }
  return selectTests({
    changed: changedSince(commit),
    testFiles: listed,
    sources: readSources(),
    packages: readPackages(),
  });
}

function writeSummary(selection, listed) {
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (!summary) return;
  const lines = selection.all
    ? [`Every test file runs: ${selection.reason}.`]
    : [
        `${selection.selected.length} of ${listed.length} test files can be reached from this pull request's changes. The merge queue runs all of them.`,
        '',
        '| Test file | Why it runs |',
        '| --- | --- |',
        ...selection.selected.map((file) => `| \`${file}\` | ${selection.reasons[file]} |`),
      ];
  appendFileSync(summary, `${lines.join('\n')}\n`);
}

// Times from a run of every file on CI, for when main hasn't recorded any, as in a new repository or
// after the cache drops them. Every shard reads the same file, so they still agree.
const SEED_TIMINGS = path.join(import.meta.dirname, 'test-timings-seed.json');

function readTimings(file) {
  if (file && existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  console.log(`main has no recorded test times, so the shards use ${path.relative(ROOT, SEED_TIMINGS)}.`);
  return JSON.parse(readFileSync(SEED_TIMINGS, 'utf8'));
}

function main() {
  const { values } = parseArgs({
    options: {
      shard: { type: 'string' },
      of: { type: 'string' },
      timings: { type: 'string' },
      out: { type: 'string' },
      since: { type: 'string' },
      'expect-base': { type: 'string' },
    },
  });
  const index = Number(values.shard) - 1;
  const count = Number(values.of);
  if (!Number.isInteger(count) || count < 1 || !Number.isInteger(index) || index < 0 || index >= count) {
    throw new Error('Pass --shard <n> --of <count> with 1 <= n <= count.');
  }
  const out = path.resolve(values.out ?? '.context/test-shard');
  mkdirSync(out, { recursive: true });

  const listed = listTestFiles();
  // Pull requests pass --since to run only the files their changes can reach. Everything else runs
  // every file.
  const selection = values.since
    ? selectSince(values.since, values['expect-base'], listed)
    : { all: true, reason: 'this run tests every file' };
  const files = selection.all ? listed : selection.selected;
  if (selection.all) console.log(`Every test file runs: ${selection.reason}.`);
  else console.log(`${files.length} of ${listed.length} test files can be reached from this pull request's changes.`);
  if (index === 0) writeSummary(selection, listed);
  const timings = readTimings(values.timings);
  const shards = partition(files, timings, count);
  assertCovers(files, shards);
  const mine = shards[index].files;
  const print = fingerprint(files, shards);
  const timed = files.filter((file) => file in timings).length;
  // Files without a recorded time, such as new ones, are guessed at the median, so the shard can run
  // over its budget until main records them. CI only warns about the budget then.
  const untimed = mine.filter((file) => !(file in timings));
  writeFileSync(path.join(out, 'untimed.txt'), `${untimed.length}\n`);
  if (untimed.length > 0) console.log(`No recorded time yet for: ${untimed.join(', ')}.`);
  console.log(
    `Shard ${index + 1} of ${count}: ${mine.length} of ${files.length} test files, about ${Math.round(shards[index].ms / 1000)}s of file time. ` +
      `${timed} files have a recorded time. Partition ${print.slice(0, 12)}.`,
  );

  const report = path.join(out, 'vitest.json');
  const times = path.join(out, 'timings.json');
  const workers = String(os.availableParallelism());
  // With no files, vitest would run every file, so a shard with nothing to do doesn't start it.
  if (mine.length === 0) {
    writeFileSync(report, JSON.stringify({ testResults: [] }));
    writeFileSync(times, '{}\n');
  }
  const run =
    mine.length === 0
      ? { status: 0 }
      : spawnSync(
          path.join(ROOT, 'node_modules/.bin/vitest'),
          [
            'run',
            `--maxWorkers=${workers}`,
            '--reporter=default',
            '--reporter=json',
            `--outputFile.json=${report}`,
            `--reporter=${path.join(ROOT, 'scripts/ci/file-times-reporter.mjs')}`,
            ...mine,
          ],
          { cwd: ROOT, stdio: 'inherit', env: { ...process.env, FILE_TIMES_OUTPUT: times } },
        );

  const problems = [];
  if (!existsSync(report) || !existsSync(times)) problems.push('vitest wrote no report.');
  else {
    const { reported: ran, notRun } = readReport(JSON.parse(readFileSync(report, 'utf8')));
    const durations = JSON.parse(readFileSync(times, 'utf8'));
    const unexpected = ran.filter((file) => !mine.includes(file));
    const absent = mine.filter((file) => !ran.includes(file));
    if (absent.length > 0) problems.push(`vitest did not report ${absent.join(', ')}.`);
    if (unexpected.length > 0) problems.push(`vitest ran files outside this shard: ${unexpected.join(', ')}.`);
    if (notRun.length > 0) problems.push(`Every test was skipped in ${notRun.join(', ')}.`);
    // A file's tests run one after another, so one slow file sets a floor under its shard's time.
    // Its time moves with how busy the runner is, so this warns rather than fails.
    for (const [file, ms] of Object.entries(durations)) {
      if (ms > SLOW_FILE_MS)
        console.log(
          `::warning file=${file}::${file} took ${(ms / 1000).toFixed(1)}s. Split test files that take over 20s.`,
        );
    }
    writeFileSync(
      path.join(out, 'shard.json'),
      `${JSON.stringify({ shard: index + 1, of: count, fingerprint: print, selection: selection.all ? 'all' : 'selected', listed, files, ran }, null, 2)}\n`,
    );
  }
  for (const problem of problems) console.error(`::error::${problem}`);
  if (run.status !== 0) console.error(`::error::vitest exited with ${run.status ?? run.signal}.`);
  process.exitCode = run.status === 0 && problems.length === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
