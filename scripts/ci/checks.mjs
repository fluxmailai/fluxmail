#!/usr/bin/env node
// Runs the small CI checks one after another and reports every failure, not just the first.
//
//   node scripts/ci/checks.mjs
//
// Each check is a script in package.json, so CI runs exactly what `pnpm <script>` runs locally.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '../..');

// The build runs first, because the type-aware lint rules, the typecheck and the contract and docs checks read
// its output.
export const CHECKS = [
  { name: 'Build', script: 'build' },
  { name: 'Lint', script: 'lint' },
  { name: 'Format', script: 'format:check' },
  { name: 'Typecheck', script: 'typecheck' },
  { name: 'Claude Code plugin', script: 'plugin:check' },
  { name: 'Shared MCP tool contract', script: 'contract:check' },
  { name: 'Public docs', script: 'docs:check' },
];

export function runChecks(checks, run) {
  const results = [];
  for (const check of checks) {
    console.log(`::group::${check.name}`);
    const started = performance.now();
    const status = run(check);
    const seconds = (performance.now() - started) / 1000;
    console.log('::endgroup::');
    results.push({ name: check.name, status, seconds });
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

function main() {
  const { scripts } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const results = runChecks(CHECKS, runScript(scripts));
  for (const result of results) {
    const label = result.status !== 0 ? 'FAIL' : 'ok  ';
    console.log(`${label} ${result.name.padEnd(26)} ${result.seconds.toFixed(1).padStart(5)}s`);
  }
  const found = failures(results);
  for (const failure of found) console.error(`::error::${failure}`);
  process.exitCode = found.length > 0 ? 1 : 0;
}

// Compares real paths, so the script still runs when it's reached through a symlink.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
