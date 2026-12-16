import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { missingTypes } from './lint.mjs';

describe('lint', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const workspace = (packages: Record<string, { manifest: object; built?: boolean }>) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'lint-test-'));
    roots.push(root);
    for (const [name, { manifest, built }] of Object.entries(packages)) {
      const dir = path.join(root, 'packages', name);
      mkdirSync(path.join(dir, 'dist'), { recursive: true });
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
      if (built) writeFileSync(path.join(dir, 'dist/index.d.ts'), '');
    }
    return root;
  };

  it('names each package whose types have not been built', () => {
    const root = workspace({
      core: { manifest: { types: './dist/index.d.ts' }, built: true },
      server: { manifest: { exports: { '.': { types: './dist/index.d.ts' } } } },
      plain: { manifest: {} },
    });
    expect(missingTypes(root)).toEqual([path.join('packages', 'server', 'dist', 'index.d.ts')]);
  });

  it('finds nothing missing once every package is built', () => {
    const root = workspace({ core: { manifest: { types: './dist/index.d.ts' }, built: true } });
    expect(missingTypes(root)).toEqual([]);
  });
});
