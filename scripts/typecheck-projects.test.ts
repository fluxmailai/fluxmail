import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { repositoryRoot } from './release-config.mjs';

describe('typecheck', () => {
  it('checks every workspace package', () => {
    // `bun check` at the root checks only the projects tsconfig.json references, so a new package
    // has to be added there.
    const config = JSON.parse(readFileSync(path.join(repositoryRoot, 'tsconfig.json'), 'utf8'));
    const referenced = config.references.map((reference: { path: string }) => reference.path);
    const packages = readdirSync(path.join(repositoryRoot, 'packages'))
      .filter((name) => existsSync(path.join(repositoryRoot, 'packages', name, 'tsconfig.json')))
      .map((name) => `packages/${name}`);
    expect(packages.length).toBeGreaterThan(0);
    for (const project of packages) expect(referenced, project).toContain(project);
  });
});
