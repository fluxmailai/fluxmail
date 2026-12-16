import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHECKS, failures, runChecks } from './ci/checks.mjs';
import { repositoryRoot } from './release-config.mjs';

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
