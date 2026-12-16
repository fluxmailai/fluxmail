#!/usr/bin/env node
// Checks the reports of every CI test shard:
//
//   node scripts/ci/verify-shards.mjs <dir with one test-shard-*/ folder per shard> [--timings <out.json>]
//
// The shards must have selected the same files and computed the same partition from the same list of
// test files, there must be one report for each shard, and together they must have run each selected
// file exactly once. A run that wasn't narrowed to a pull request's changes must have selected every
// file. With --timings, a run of every file merges the shards' file durations into one file for later
// runs to balance on.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export function verify(reports) {
  const problems = [];
  if (reports.length === 0) return ['No shard reports were found.'];
  const [first] = reports;
  const count = first.of;
  const shards = reports.map((report) => report.shard).toSorted((a, b) => a - b);
  const expected = Array.from({ length: count }, (_, i) => i + 1);
  if (JSON.stringify(shards) !== JSON.stringify(expected)) {
    problems.push(`Expected reports from shards ${expected.join(', ')} but got ${shards.join(', ')}.`);
  }
  for (const report of reports) {
    if (report.of !== count) problems.push(`Shard ${report.shard} split the files ${report.of} ways, not ${count}.`);
    if (report.fingerprint !== first.fingerprint) {
      problems.push(`Shard ${report.shard} computed a different partition from shard ${first.shard}.`);
    }
    if (JSON.stringify(report.listed) !== JSON.stringify(first.listed)) {
      problems.push(`Shard ${report.shard} found different test files from shard ${first.shard}.`);
    }
    if (report.selection !== first.selection || JSON.stringify(report.files) !== JSON.stringify(first.files)) {
      problems.push(`Shard ${report.shard} picked different test files to run from shard ${first.shard}.`);
    }
  }
  // A run without a selection must run every listed file. A selection can only leave files out.
  if (first.selection === 'all' && JSON.stringify(first.files) !== JSON.stringify(first.listed)) {
    problems.push('The shards were to run every test file but left some out.');
  }
  const outside = first.files.filter((file) => !first.listed.includes(file));
  if (outside.length > 0) problems.push(`The shards picked files that are not tests: ${outside.join(', ')}.`);
  const runs = new Map();
  for (const report of reports) {
    for (const file of report.ran) runs.set(file, [...(runs.get(file) ?? []), report.shard]);
  }
  for (const [file, by] of runs) if (by.length > 1) problems.push(`${file} ran in shards ${by.join(' and ')}.`);
  const missing = first.files.filter((file) => !runs.has(file));
  if (missing.length > 0) problems.push(`No shard ran ${missing.join(', ')}.`);
  return problems;
}

function main() {
  const { values, positionals } = parseArgs({ options: { timings: { type: 'string' } }, allowPositionals: true });
  const dir = positionals[0];
  if (!dir) throw new Error('Pass the directory that holds the shard reports.');
  const folders = readdirSync(dir).filter((name) => name.startsWith('test-shard-'));
  // A shard that stopped before it could check its run uploads no shard.json. verify() then reports
  // that shard as missing.
  const reports = folders
    .filter((name) => {
      if (existsSync(path.join(dir, name, 'shard.json'))) return true;
      console.error(`${name} has no shard.json, so it did not report the files it ran.`);
      return false;
    })
    .map((name) => JSON.parse(readFileSync(path.join(dir, name, 'shard.json'), 'utf8')));
  const problems = verify(reports);
  for (const problem of problems) console.error(`::error::${problem}`);
  if (problems.length > 0) {
    process.exitCode = 1;
    return;
  }
  const { selection, files, listed } = reports[0];
  console.log(
    selection === 'all'
      ? `${reports.length} shards ran all ${files.length} test files, each exactly once.`
      : `${reports.length} shards ran the ${files.length} of ${listed.length} test files this pull request's changes can reach, each exactly once.`,
  );
  // Only a full run times every file, so only a full run records times.
  if (values.timings && selection === 'all') {
    const merged = {};
    for (const name of folders)
      Object.assign(merged, JSON.parse(readFileSync(path.join(dir, name, 'timings.json'), 'utf8')));
    const sorted = Object.fromEntries(Object.entries(merged).toSorted(([a], [b]) => a.localeCompare(b)));
    writeFileSync(values.timings, `${JSON.stringify(sorted, null, 2)}\n`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
