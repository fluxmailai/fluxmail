import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { repositoryRoot } from './release-config.mjs';

const workflowFiles = ['.github/workflows', '.github/actions'].flatMap((directory) =>
  readdirSync(path.join(repositoryRoot, directory), { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.ya?ml$/.test(file))
    .map((file) => path.join(directory, file)),
);

const thirdPartyUses = workflowFiles.flatMap((file) =>
  readFileSync(path.join(repositoryRoot, file), 'utf8')
    .split('\n')
    .flatMap((line, index) => {
      const match = line.match(/^\s*(?:-\s+)?uses:\s*['"]?([^'"\s]+)['"]?(.*)$/);
      if (!match || match[1].startsWith('./') || match[1].startsWith('actions/')) return [];
      return [{ where: `${file}:${index + 1}`, ref: match[1], comment: match[2].trim() }];
    }),
);

describe('GitHub Actions', () => {
  it('pins third-party actions to a commit SHA and an exact version', () => {
    // A tag can be moved to another commit, which the next run would use
    // without review. Renovate updates the SHA and the version together.
    expect(thirdPartyUses.length).toBeGreaterThan(0);
    for (const { where, ref, comment } of thirdPartyUses) {
      expect(ref, where).toMatch(/^[^@\s]+@[0-9a-f]{40}$/);
      expect(comment, where).toMatch(/^# v?\d+\.\d+\.\d+$/);
    }
  });
});
