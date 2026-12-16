#!/usr/bin/env node
// Runs one CI test job's vitest projects.
//
//   node scripts/ci/run-tests.mjs --project core --project scripts [--since <commit> --expect-base <sha>]
//
// Without --since every test file in the projects runs. With it, only the files that the changes
// since <commit> can reach run (scripts/ci/select-tests.mjs), and every file runs if <commit> isn't
// <sha> or git can't tell what changed. When it runs a selection, it checks from vitest's report
// that every selected file ran.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { changedSince, readPackages, readSources, selectTests } from './select-tests.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const VITEST = path.join(ROOT, 'node_modules/.bin/vitest');

/** The test files of the given vitest projects, or of every project, relative to the root and sorted. */
export function listTestFiles(projects = [], root = ROOT) {
  const output = execFileSync(
    path.join(root, 'node_modules/.bin/vitest'),
    ['list', '--filesOnly', '--json', ...projects.flatMap((project) => ['--project', project])],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  const files = JSON.parse(output).map((entry) => path.relative(root, entry.file));
  return [...new Set(files)].toSorted((a, b) => a.localeCompare(b));
}

/**
 * The test files the changes since `since` can reach. When `since` isn't the expected base commit,
 * or git can't tell what changed, every file runs.
 */
export function selectSince(since, expectedBase, listed, root = ROOT) {
  let commit;
  try {
    commit = execFileSync('git', ['rev-parse', '--verify', `${since}^{commit}`], {
      cwd: root,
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
    changed: changedSince(commit, root),
    testFiles: listed,
    sources: readSources(root),
    packages: readPackages(root),
  });
}

/** The selected files that vitest's JSON report doesn't list. */
export function notReported(selected, report, root = ROOT) {
  const reported = new Set(report.testResults.map((result) => path.relative(root, result.name)));
  return selected.filter((file) => !reported.has(file));
}

function writeSummary(projects, selection, listed) {
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (!summary) return;
  const heading = `### Tests in ${projects.join(', ')}`;
  const lines = selection.all
    ? [heading, '', `Every test file runs: ${selection.reason}.`]
    : [
        heading,
        '',
        `${selection.selected.length} of ${listed.length} test files can be reached from this pull request's changes. The merge queue runs all of them.`,
        ...(selection.selected.length > 0
          ? [
              '',
              '| Test file | Why it runs |',
              '| --- | --- |',
              ...selection.selected.map((file) => `| \`${file}\` | ${selection.reasons[file]} |`),
            ]
          : []),
      ];
  appendFileSync(summary, `${lines.join('\n')}\n\n`);
}

function main() {
  const { values } = parseArgs({
    options: {
      project: { type: 'string', multiple: true },
      since: { type: 'string' },
      'expect-base': { type: 'string' },
    },
  });
  const projects = values.project ?? [];
  if (projects.length === 0) throw new Error('Pass at least one --project <name>.');
  const projectArgs = projects.flatMap((project) => ['--project', project]);

  if (!values.since) {
    const run = spawnSync(VITEST, ['run', ...projectArgs], { cwd: ROOT, stdio: 'inherit' });
    process.exitCode = run.status ?? 1;
    return;
  }

  const listed = listTestFiles(projects);
  const selection = selectSince(values.since, values['expect-base'], listed);
  writeSummary(projects, selection, listed);
  if (selection.all) {
    console.log(`Every test file runs: ${selection.reason}.`);
    const run = spawnSync(VITEST, ['run', ...projectArgs], { cwd: ROOT, stdio: 'inherit' });
    process.exitCode = run.status ?? 1;
    return;
  }

  const files = selection.selected;
  console.log(`${files.length} of ${listed.length} test files can be reached from this pull request's changes.`);
  for (const file of files) console.log(`  ${file}: ${selection.reasons[file]}`);
  // With no files, vitest would run every file, so a job with nothing to run doesn't start it.
  if (files.length === 0) return;

  const report = path.join(mkdtempSync(path.join(os.tmpdir(), 'run-tests-')), 'vitest.json');
  const run = spawnSync(
    VITEST,
    ['run', ...projectArgs, '--reporter=default', '--reporter=json', `--outputFile.json=${report}`, ...files],
    { cwd: ROOT, stdio: 'inherit' },
  );
  const problems = [];
  if (!existsSync(report)) problems.push('vitest wrote no report.');
  else {
    const missing = notReported(files, JSON.parse(readFileSync(report, 'utf8')));
    if (missing.length > 0) problems.push(`vitest did not run ${missing.join(', ')}.`);
  }
  for (const problem of problems) console.error(`::error::${problem}`);
  if (run.status !== 0) console.error(`::error::vitest exited with ${run.status ?? run.signal}.`);
  process.exitCode = run.status === 0 && problems.length === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
