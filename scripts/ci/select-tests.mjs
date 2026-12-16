#!/usr/bin/env node
// Picks the test files a pull request's changes can reach, for quicker feedback on pull requests.
// The merge queue and main always run every test file, so this only decides what a pull request
// sees first.
//
//   node scripts/ci/select-tests.mjs --since <commit>
//
// It errs toward running more. A change runs every test file when it touches anything other than
// a package's src or test folder, scripts/ outside scripts/ci, or the files in SCRIPTS_ONLY below:
// the lockfile, any package.json, any config, the workflows, test fixtures, the Dockerfile and the
// MCP bundle files, among others.
//
// Inside those folders it follows imports:
// - A test runs when it imports a changed file, directly or through other files.
// - Importing another workspace package (`@fluxmail/core`, or a path into its dist folder) counts as
//   importing every file in that package's src, because the build is what the test loads.
// - A file in a package that starts processes or names a dist folder counts as importing every file
//   in that package's src, because the process may run the build.
// - A change to a file in src that isn't code, such as a template, counts as a change to every file
//   in that src folder.
// - A test whose relative import can't be found always runs.
// - The tests in scripts/ run for any change, because they read the packages, the docs and each
//   other.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = path.resolve(import.meta.dirname, '../..');
const CODE = /\.(?:[cm]?[jt]s|tsx)$/;
// Files that no package's code or tests read. Only the tests in scripts/ look at them.
const SCRIPTS_ONLY =
  /^(?:docs\/|\.claude\/|\.agents\/|\.claude-plugin\/|integrations\/|[^/]+\.md$|server\.json$|glama\.json$)/;
// A file that starts processes may run its package's built code, so it depends on all of it.
const STARTS_PROCESSES = /\bchild_process\b|\bexeca\b|\/dist\//;
// A relative path in any string also counts, because files load workers and fixtures by path, as in
// `new URL('./worker.ts', import.meta.url)`, without importing them.
const RELATIVE_PATHS = /['"`](\.\.?\/[^'"`\s]*)['"`]/g;
const IMPORTS =
  /\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s+['"]([^'"]+)['"]|\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;

/** The specifiers a file imports, exports from or requires, and every relative path it names. */
export function importsOf(text) {
  const imports = [...text.matchAll(IMPORTS)].map((match) => match[1] ?? match[2] ?? match[3] ?? match[4]);
  const paths = [...text.matchAll(RELATIVE_PATHS)].map((match) => match[1]);
  return [...new Set([...imports, ...paths])];
}

/**
 * @param {object} input
 * @param {string[] | null} input.changed Changed paths, or null when they couldn't be found.
 * @param {string[]} input.testFiles Every test file, as vitest lists them.
 * @param {Map<string, string>} input.sources Every code file under packages/<name>/src,
 *   packages/<name>/test and scripts/, with its text.
 * @param {{ dir: string, name: string }[]} input.packages The workspace packages.
 * @returns {{ all: true, reason: string } | { all: false, selected: string[], reasons: Record<string, string> }}
 */
export function selectTests({ changed, testFiles, sources, packages }) {
  if (!changed) return { all: true, reason: 'git could not tell which files changed' };
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const packageOf = (file) => packages.find((pkg) => file.startsWith(`${pkg.dir}/`));
  const srcFiles = (pkg) => [...sources.keys()].filter((file) => file.startsWith(`${pkg.dir}/src/`));

  const changedFiles = new Set();
  const wholeSrc = new Set();
  const wholeTests = new Set();
  for (const file of changed) {
    const pkg = packageOf(file);
    if (pkg && file.startsWith(`${pkg.dir}/src/`)) {
      if (CODE.test(file) && sources.has(file)) changedFiles.add(file);
      else wholeSrc.add(pkg.dir);
    } else if (pkg && file.startsWith(`${pkg.dir}/test/`)) {
      if (CODE.test(file)) changedFiles.add(file);
      else wholeTests.add(pkg.dir);
    } else if (file.startsWith('scripts/') && !file.startsWith('scripts/ci/')) {
      changedFiles.add(file);
    } else if (SCRIPTS_ONLY.test(file)) {
      // The tests in scripts/ run for any change.
    } else {
      return { all: true, reason: `${file} can affect every test` };
    }
  }
  for (const dir of wholeSrc) for (const file of srcFiles({ dir })) changedFiles.add(file);

  // The files each file reaches in one step. A package stands for every file in its src.
  const edges = new Map();
  const unresolved = new Set();
  const resolve = (from, specifier) => {
    if (specifier.startsWith('.')) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
      const pkg = packageOf(target);
      if (pkg && (target.startsWith(`${pkg.dir}/dist/`) || target === `${pkg.dir}/package.json`))
        return `pkg:${pkg.dir}`;
      const stem = target.replace(/\.[cm]?js$/, '');
      const candidates = [
        target,
        `${stem}.ts`,
        `${stem}.mts`,
        `${stem}.cts`,
        `${stem}.tsx`,
        `${target}/index.ts`,
        `${target}/index.js`,
      ];
      const found = candidates.find((candidate) => sources.has(candidate));
      if (found) return found;
      // A data file, such as JSON, needs no edge: the folder rules above already cover a change to it.
      if (!CODE.test(target)) return undefined;
      unresolved.add(from);
      return undefined;
    }
    const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
    const pkg = byName.get(name);
    return pkg ? `pkg:${pkg.dir}` : undefined;
  };
  for (const [file, text] of sources) {
    const next = new Set();
    for (const specifier of importsOf(text)) {
      const target = resolve(file, specifier);
      if (target) next.add(target);
    }
    const pkg = packageOf(file);
    if (pkg && STARTS_PROCESSES.test(text)) next.add(`pkg:${pkg.dir}`);
    edges.set(file, next);
  }
  for (const pkg of packages) edges.set(`pkg:${pkg.dir}`, new Set(srcFiles(pkg)));

  const reaches = (test) => {
    const seen = new Set([test]);
    const queue = [test];
    while (queue.length > 0) {
      const file = queue.pop();
      if (unresolved.has(file)) return `${file} imports a file that could not be found`;
      if (changedFiles.has(file)) return file === test ? `${test} changed` : `it reaches ${file}`;
      for (const next of edges.get(file) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    return undefined;
  };

  const reasons = {};
  for (const test of testFiles) {
    const pkg = packageOf(test);
    if (test.startsWith('scripts/') && changed.length > 0) reasons[test] = 'the tests in scripts/ run for any change';
    else if (pkg && wholeTests.has(pkg.dir)) reasons[test] = `a file in ${pkg.dir}/test changed`;
    else {
      const reason = reaches(test);
      if (reason) reasons[test] = reason;
    }
  }
  const selected = Object.keys(reasons).toSorted((a, b) => a.localeCompare(b));
  return { all: false, selected, reasons };
}

/** Every code file the rules above look at, with its text. */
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

export function readSources(root = ROOT) {
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'packages', 'scripts'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\n')
    .filter((file) => CODE.test(file) && /^(?:packages\/[^/]+\/(?:src|test)\/|scripts\/)/.test(file));
  return new Map(
    files
      .filter((file) => existsSync(path.join(root, file)))
      .map((file) => [file, readFileSync(path.join(root, file), 'utf8')]),
  );
}

export function readPackages(root = ROOT) {
  return readdirSync(path.join(root, 'packages'))
    .filter((dir) => existsSync(path.join(root, 'packages', dir, 'package.json')))
    .map((dir) => ({
      dir: `packages/${dir}`,
      name: JSON.parse(readFileSync(path.join(root, 'packages', dir, 'package.json'), 'utf8')).name,
    }));
}

/** The files that differ between `since` and HEAD, or null when git can't tell. */
export function changedSince(since, root = ROOT) {
  try {
    const output = execFileSync('git', ['diff', '--name-only', '--no-renames', since, 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return output.split('\n').filter(Boolean);
  } catch {
    return null;
  }
}

function main() {
  const { values } = parseArgs({ options: { since: { type: 'string' } } });
  if (!values.since) throw new Error('Pass --since <commit>.');
  const result = selectTests({
    changed: changedSince(values.since),
    testFiles: listTestFiles(),
    sources: readSources(),
    packages: readPackages(),
  });
  if (result.all) console.log(`Every test file runs: ${result.reason}.`);
  else for (const file of result.selected) console.log(`${file}: ${result.reasons[file]}`);
}

// Compares real paths, so the script still runs when it's reached through a symlink.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
