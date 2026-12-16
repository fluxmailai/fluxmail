#!/usr/bin/env node
// Runs the small CI checks one after another and reports every failure, not just the first.
// A check that takes longer than its budget gets a warning. Its time depends on how busy the
// runner is, so the budget that fails is the whole job's (scripts/ci/budget.sh).
//
//   node scripts/ci/checks.mjs
//
// Each check is a script in package.json, so CI runs exactly what `pnpm <script>` runs locally.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '../..');

// Budgets are in seconds and add up to less than the job's 35s, less its 15s of setup. The build
// runs first, because the type-aware lint rules, the typecheck and the contract and docs checks read
// its output.
export const CHECKS = [
  { name: 'Build', script: 'build', budget: 4 },
  { name: 'Lint', script: 'lint', budget: 1 },
  { name: 'Format', script: 'format:check', budget: 1 },
  { name: 'Typecheck', script: 'typecheck', budget: 5 },
  { name: 'Claude Code plugin', script: 'plugin:check', budget: 1 },
  { name: 'Shared MCP tool contract', script: 'contract:check', budget: 3 },
  { name: 'Public docs', script: 'docs:check', budget: 4 },
];

export function runChecks(checks, run) {
  const results = [];
  for (const check of checks) {
    console.log(`::group::${check.name}`);
    const started = performance.now();
    const status = run(check);
    const seconds = (performance.now() - started) / 1000;
    console.log('::endgroup::');
    results.push({ name: check.name, status, seconds, budget: check.budget });
  }
  return results;
}

/** Runs a package.json script the way pnpm does, without pnpm's own startup time. */
function runScript(scripts) {
  const env = { ...process.env, PATH: `${path.join(ROOT, 'node_modules/.bin')}${path.delimiter}${process.env.PATH}` };
  return (check) => {
    const command = scripts[check.script];
    if (!command) {
      console.error(`package.json has no "${check.script}" script.`);
      return 1;
    }
    console.log(`$ ${command}`);
    const result = spawnSync('sh', ['-c', command], { cwd: ROOT, env, stdio: 'inherit' });
    return result.status ?? 1;
  };
}

export function failures(results) {
  return results.filter((result) => result.status !== 0).map((result) => `${result.name} failed.`);
}

export function overruns(results) {
  return results
    .filter((result) => result.seconds > result.budget)
    .map((result) => `${result.name} took ${result.seconds.toFixed(1)}s, over its ${result.budget}s budget.`);
}

function main() {
  const { scripts } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const results = runChecks(CHECKS, runScript(scripts));
  for (const result of results) {
    // A check that failed is FAIL. One that passed but ran over its budget is SLOW, which only warns.
    const label = result.status !== 0 ? 'FAIL' : result.seconds > result.budget ? 'SLOW' : 'ok  ';
    console.log(`${label} ${result.name.padEnd(26)} ${result.seconds.toFixed(1).padStart(5)}s of ${result.budget}s`);
  }
  for (const overrun of overruns(results)) console.log(`::warning::${overrun}`);
  const found = failures(results);
  for (const failure of found) console.error(`::error::${failure}`);
  process.exitCode = found.length > 0 ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
