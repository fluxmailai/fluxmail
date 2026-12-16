#!/usr/bin/env node
// Runs oxlint with its type-aware rules. Those rules read each workspace package's types from its
// build output, so without a build they report problems that aren't there. This stops first and
// says so instead.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');

export function missingTypes(root = ROOT) {
  const packages = path.join(root, 'packages');
  return readdirSync(packages)
    .map((name) => path.join(packages, name))
    .filter((dir) => existsSync(path.join(dir, 'package.json')))
    .flatMap((dir) => {
      const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
      const types = manifest.types ?? manifest.exports?.['.']?.types;
      return types && !existsSync(path.join(dir, types)) ? [path.relative(root, path.join(dir, types))] : [];
    });
}

// Compares real paths, so the script still runs when it's reached through a symlink.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const missing = missingTypes();
  if (missing.length > 0) {
    console.error(
      `Lint reads each package's types from its build, but ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} missing. Run pnpm build first.`,
    );
    process.exit(1);
  }
  const result = spawnSync(
    path.join(ROOT, 'node_modules/.bin/oxlint'),
    ['--type-aware', '--report-unused-disable-directives-severity=error', ...process.argv.slice(2)],
    { cwd: ROOT, stdio: 'inherit' },
  );
  process.exit(result.status ?? 1);
}
