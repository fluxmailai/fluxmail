import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agentPluginFiles,
  buildClaudePlugin,
  checkClaudePlugin,
  publishClaudePlugin,
  syncClaudePlugin,
  validatePluginLock,
} from './claude-code-plugin.mjs';
import { repositoryRoot } from './release-config.mjs';

// oxlint-disable-next-line typescript/no-explicit-any -- The tests read whichever plugin fields they check.
type Marketplace = { name: string; plugins: Array<Record<string, any>> };

const execute = promisify(execFile);
const temporaryDirectories: string[] = [];
const git = async (root: string, ...args: string[]) => (await execute('git', args, { cwd: root })).stdout.trim();

// Reads several objects with one git process. Names that don't exist are left out of the map.
async function readObjects(root: string, names: string[]) {
  const running = execute('git', ['cat-file', '--batch'], { cwd: root, encoding: 'buffer' });
  running.child.stdin!.end(names.map((name) => `${name}\n`).join(''));
  const { stdout } = await running;
  const objects = new Map<string, { sha: string; content: string }>();
  let offset = 0;
  for (const name of names) {
    const end = stdout.indexOf('\n', offset);
    const header = stdout.toString('utf8', offset, end);
    const [sha, type, size] = header.split(' ');
    offset = end + 1;
    if (size === undefined) {
      if (type !== 'missing') throw new Error(`git cat-file could not read ${name}: ${header}`);
      continue;
    }
    objects.set(name, { sha, content: stdout.toString('utf8', offset, offset + Number(size)) });
    offset += Number(size) + 1;
  }
  return objects;
}

async function fixture(version = '0.11.2') {
  const temporary = await mkdtemp(path.join(tmpdir(), 'fluxmail-plugin-test-'));
  temporaryDirectories.push(temporary);
  const root = path.join(temporary, 'checkout');
  await mkdir(path.join(root, 'packages/server'), { recursive: true });
  await mkdir(path.join(root, 'integrations'), { recursive: true });
  await cp(path.join(repositoryRoot, 'integrations/claude-code'), path.join(root, 'integrations/claude-code'), {
    recursive: true,
  });
  await cp(path.join(repositoryRoot, '.claude-plugin'), path.join(root, '.claude-plugin'), { recursive: true });
  await writeFile(
    path.join(root, 'packages/server/package.json'),
    JSON.stringify({
      name: 'fluxmail',
      version,
      repository: { url: 'git+https://github.com/fluxmailai/fluxmail.git', directory: 'packages/server' },
    }),
  );
  await syncClaudePlugin(root);
  return { root, temporary };
}

async function fixtureLock(directory: string) {
  const manifest = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'));
  const version = manifest.dependencies.fluxmail;
  await writeFile(
    path.join(directory, 'package-lock.json'),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { dependencies: { fluxmail: version } },
        'node_modules/fluxmail': {
          version,
          resolved: `https://registry.npmjs.org/fluxmail/-/fluxmail-${version}.tgz`,
          integrity: 'sha512-dGVzdA==',
        },
      },
    }),
  );
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('Claude Code plugin release automation', () => {
  it('updates both the manifest and runtime dependency when the Fluxmail version changes', async () => {
    const { root } = await fixture();
    const packagePath = path.join(root, 'packages/server/package.json');
    const manifest = JSON.parse(await readFile(packagePath, 'utf8'));
    await writeFile(packagePath, JSON.stringify({ ...manifest, version: '0.12.0' }));
    await expect(checkClaudePlugin(root)).rejects.toThrow('must use Fluxmail version 0.12.0');
    const manifestPath = path.join(root, 'integrations/claude-code/.claude-plugin/plugin.json');
    const manifestSource = await readFile(manifestPath, 'utf8');
    await syncClaudePlugin(root);
    await expect(checkClaudePlugin(root)).resolves.toBe('0.12.0');
    expect(await readFile(manifestPath, 'utf8')).toBe(manifestSource.replace('0.11.2', '0.12.0'));
    const config = JSON.parse(await readFile(path.join(root, 'integrations/claude-code/.mcp.json'), 'utf8'));
    expect(config.mcpServers.fluxmail.args).toEqual(['${CLAUDE_PLUGIN_ROOT}/launch.mjs', 'stdio', '--profile', 'full']);
    expect(config.mcpServers.fluxmail.env?.FLUXMAIL_TELEMETRY).toBeUndefined();
    expect(config.mcpServers.fluxmail.env?.DO_NOT_TRACK).toBeUndefined();
  });

  it.each(['latest', '^0.11.2', '0.11.1'])(
    'rejects an unreviewed or stale launcher package: %s',
    async (packageName) => {
      const { root } = await fixture();
      const packagePath = path.join(root, 'integrations/claude-code/runtime/package.json');
      const config = await readFile(packagePath, 'utf8');
      await writeFile(packagePath, config.replace('0.11.2', packageName));
      await expect(checkClaudePlugin(root)).rejects.toThrow('must depend on fluxmail@0.11.2');
    },
  );

  it('rejects registry launchers and any profile other than full', async () => {
    const { root } = await fixture();
    const file = path.join(root, 'integrations/claude-code/.mcp.json');
    const config = JSON.parse(await readFile(file, 'utf8'));
    config.mcpServers.fluxmail.command = 'npx';
    await writeFile(file, JSON.stringify(config));
    await expect(checkClaudePlugin(root)).rejects.toThrow('local launcher');
    config.mcpServers.fluxmail.command = 'node';
    for (const args of [
      ['${CLAUDE_PLUGIN_ROOT}/launch.mjs', 'stdio', '--profile', 'read-only'],
      ['${CLAUDE_PLUGIN_ROOT}/launch.mjs', 'stdio'],
      // Permanent deletion is never part of the bundled profile.
      ['${CLAUDE_PLUGIN_ROOT}/launch.mjs', 'stdio', '--profile', 'full', '--allow', 'mail.delete'],
    ]) {
      config.mcpServers.fluxmail.args = args;
      await writeFile(file, JSON.stringify(config));
      await expect(checkClaudePlugin(root)).rejects.toThrow('full permission profile');
    }
  });

  it.each([
    [
      'a GitHub source that Codex skips',
      (marketplace: Marketplace) =>
        (marketplace.plugins[0].source = { source: 'github', repo: 'fluxmailai/fluxmail', ref: 'claude-code-plugin' }),
      'pinned commit',
    ],
    [
      'a relative source',
      (marketplace: Marketplace) => (marketplace.plugins[0].source = './integrations/claude-code'),
      'pinned commit',
    ],
    [
      'another repository',
      (marketplace: Marketplace) => (marketplace.plugins[0].source.url = 'https://github.com/someone/fluxmail.git'),
      'pinned commit',
    ],
    ['another branch', (marketplace: Marketplace) => (marketplace.plugins[0].source.ref = 'main'), 'pinned commit'],
    [
      'a pinned commit',
      (marketplace: Marketplace) => (marketplace.plugins[0].source.sha = 'a'.repeat(40)),
      'pinned commit',
    ],
    [
      'an extra source path',
      (marketplace: Marketplace) => (marketplace.plugins[0].source.path = './plugin'),
      'pinned commit',
    ],
    [
      'a duplicate entry',
      (marketplace: Marketplace) =>
        marketplace.plugins.push({
          ...marketplace.plugins[0],
          source: { source: 'url', url: 'https://example.com/x.git' },
        }),
      'plugin once',
    ],
    [
      'a frozen version',
      (marketplace: Marketplace) => (marketplace.plugins[0].version = '0.11.2'),
      'must not set a version',
    ],
    ['a stale description', (marketplace: Marketplace) => (marketplace.plugins[0].description = 'Old'), 'description'],
    [
      'a missing plugin',
      (marketplace: Marketplace) => (marketplace.plugins = []),
      'must list the fluxmail plugin once',
    ],
    ['another name', (marketplace: Marketplace) => (marketplace.name = 'fluxmailai'), 'must be named fluxmail'],
  ])('rejects a marketplace with %s', async (_case, change, message) => {
    const { root } = await fixture();
    const file = path.join(root, '.claude-plugin/marketplace.json');
    const marketplace = JSON.parse(await readFile(file, 'utf8'));
    change(marketplace);
    await writeFile(file, JSON.stringify(marketplace));
    await expect(checkClaudePlugin(root)).rejects.toThrow(message);
  });

  it('derives the Codex manifest and launcher configuration from the Claude Code manifest', async () => {
    const { root, temporary } = await fixture();
    const destination = path.join(temporary, 'bundle');
    await buildClaudePlugin({ root, destination, resolveLock: fixtureLock });
    const manifest = JSON.parse(await readFile(path.join(destination, '.claude-plugin/plugin.json'), 'utf8'));
    const plugin = JSON.parse(await readFile(path.join(destination, 'plugin.json'), 'utf8'));
    expect(plugin).toMatchObject({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: manifest.name,
      version: '0.11.2',
      description: manifest.description,
    });
    const { interface: display } = plugin.extensions['com.openai'];
    expect(display.displayName).toBe(manifest.displayName);
    expect(display.shortDescription.length).toBeLessThanOrEqual(30);
    expect(display.logo).toBe(manifest.icon);
    expect(display.composerIcon).toBe(manifest.icon);
    expect(agentPluginFiles(manifest)['mcp.json']).toEqual(
      JSON.parse(await readFile(path.join(destination, 'mcp.json'), 'utf8')),
    );
    expect(JSON.parse(await readFile(path.join(destination, 'mcp.json'), 'utf8')).mcpServers).toEqual({
      fluxmail: {
        type: 'stdio',
        command: 'node',
        args: ['${PLUGIN_ROOT}/launch.mjs', 'stdio', '--profile', 'full'],
        cwd: '${PLUGIN_ROOT}',
      },
    });
  });

  it('builds a locked bundle and reuses its resolution until the release changes', async () => {
    const { root, temporary } = await fixture();
    const destination = path.join(temporary, 'bundle');
    await buildClaudePlugin({ root, destination, resolveLock: fixtureLock });
    const lockPath = path.join(destination, 'runtime/package-lock.json');
    const before = await readFile(lockPath, 'utf8');
    await buildClaudePlugin({
      root,
      destination,
      resolveLock: async () => {
        throw new Error('Must reuse the lock');
      },
    });
    expect(await readFile(lockPath, 'utf8')).toBe(before);
    await writeFile(lockPath, before.replaceAll('0.11.2', '0.11.1'));
    await buildClaudePlugin({ root, destination, resolveLock: fixtureLock });
    expect(await readFile(lockPath, 'utf8')).toBe(before);
  });

  it.each([
    { version: '^1.0.0' },
    { resolved: 'file:../local' },
    { resolved: 'https://untrusted.example/package.tgz' },
    { integrity: undefined },
    { link: true },
  ])('rejects dependencies without a fixed registry artifact: %j', async (invalid) => {
    const { root, temporary } = await fixture();
    const destination = path.join(temporary, 'bundle');
    await buildClaudePlugin({ root, destination, resolveLock: fixtureLock });
    const lock = JSON.parse(await readFile(path.join(destination, 'runtime/package-lock.json'), 'utf8'));
    lock.packages['node_modules/transitive'] = { ...lock.packages['node_modules/fluxmail'], ...invalid };
    expect(() => validatePluginLock(lock, { dependencies: { fluxmail: '0.11.2' } })).toThrow('exact npm version');
  });

  it('rejects a damaged published lock instead of silently changing dependencies', async () => {
    const { root, temporary } = await fixture();
    const destination = path.join(temporary, 'bundle');
    await buildClaudePlugin({ root, destination, resolveLock: fixtureLock });
    const lockPath = path.join(destination, 'runtime/package-lock.json');
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    delete lock.packages['node_modules/fluxmail'].integrity;
    await expect(
      buildClaudePlugin({
        root,
        destination,
        previousLock: JSON.stringify(lock),
        resolveLock: async () => {
          throw new Error('Must not resolve new dependencies');
        },
      }),
    ).rejects.toThrow('SHA-512 integrity');
  });

  it('rejects a bundle file beyond the review size limit', async () => {
    const { root, temporary } = await fixture();
    await writeFile(path.join(root, 'integrations/claude-code/launch.mjs'), ' '.repeat(256 * 1024));
    await expect(
      buildClaudePlugin({ root, destination: path.join(temporary, 'bundle'), resolveLock: fixtureLock }),
    ).rejects.toThrow('smaller than 256 KiB');
  });

  it('fails the bundle build when dependency resolution fails', async () => {
    const { root, temporary } = await fixture();
    await expect(
      buildClaudePlugin({
        root,
        destination: path.join(temporary, 'bundle'),
        resolveLock: async () => {
          throw new Error('Registry unavailable');
        },
      }),
    ).rejects.toThrow('Registry unavailable');
  });

  it('rejects missing local icons', async () => {
    const { root } = await fixture();
    const bundle = path.join(root, 'integrations/claude-code');
    await rm(path.join(bundle, 'icon.png'));
    await expect(checkClaudePlugin(root)).rejects.toThrow();
  });

  it('skips historical retries and rejects prerelease or unreleased manual refreshes before Git writes', async () => {
    const { root } = await fixture();
    await expect(
      publishClaudePlugin({ root, latestVersion: async () => '0.12.0', skipStale: true }),
    ).resolves.toMatchObject({ status: 'skipped' });
    await expect(publishClaudePlugin({ root, latestVersion: async () => '0.12.0' })).rejects.toThrow(
      'must match stable npm latest',
    );
    const prerelease = await fixture('0.12.0-beta.1');
    await syncClaudePlugin(prerelease.root);
    await expect(
      publishClaudePlugin({ root: prerelease.root, latestVersion: async () => '0.12.0-beta.1' }),
    ).rejects.toThrow('must match stable npm latest');
  });

  it('publishes an ordinary commit, removes stale bundle files, and makes retries idempotent without changing the checkout', async () => {
    const { root, temporary } = await fixture();
    const remote = path.join(temporary, 'remote.git');
    const marks = path.join(temporary, 'remote-marks');
    // Each git process is slow on a busy machine, so the setup starts as few as it can. The remote gets
    // its previous bundle commit from one fast-import instead of a checkout, commit and push.
    const seedRemote = async () => {
      await execute('git', ['init', '--bare', remote]);
      const message = 'Previous bundle';
      const content = 'Old bundle';
      const importing = execute('git', ['fast-import', '--quiet', `--export-marks=${marks}`], { cwd: remote });
      importing.child.stdin!.end(
        [
          'commit refs/heads/claude-code-plugin',
          'mark :1',
          'committer Plugin test <plugin-test@example.com> 0 +0000',
          `data ${Buffer.byteLength(message)}`,
          message,
          'M 100644 inline obsolete.txt',
          `data ${Buffer.byteLength(content)}`,
          content,
          '',
        ].join('\n'),
      );
      await importing;
      return (await readFile(marks, 'utf8')).match(/^:1 ([0-9a-f]+)$/m)![1];
    };
    const commitSource = async () => {
      await git(root, 'init', '-b', 'main');
      await git(root, 'remote', 'add', 'origin', remote);
      await git(root, 'add', '.');
      await git(
        root,
        '-c',
        'user.name=Plugin test',
        '-c',
        'user.email=plugin-test@example.com',
        'commit',
        '-m',
        'Source',
      );
      return git(root, 'rev-parse', 'HEAD');
    };
    // Wait for both before failing, so the temporary directory isn't removed while git still writes to it.
    const [remoteSetup, sourceSetup] = await Promise.allSettled([seedRemote(), commitSource()]);
    if (remoteSetup.status === 'rejected') throw remoteSetup.reason;
    if (sourceSetup.status === 'rejected') throw sourceSetup.reason;
    const [previousSha, sourceSha] = [remoteSetup.value, sourceSetup.value];

    const options = { root, latestVersion: async () => '0.11.2', resolveLock: fixtureLock };
    const result = await publishClaudePlugin(options);
    expect(result.status).toBe('published');
    const objects = await readObjects(root, [
      `${result.sha}^:obsolete.txt`,
      `${result.sha}^`,
      `${result.sha}:obsolete.txt`,
      `${result.sha}:.claude-plugin/plugin.json`,
      `${result.sha}:runtime/package-lock.json`,
      `${result.sha}:.mcp.json`,
      `${result.sha}:plugin.json`,
      `${result.sha}:mcp.json`,
      'HEAD',
    ]);
    const json = (name: string) => {
      const object = objects.get(`${result.sha}:${name}`);
      if (!object) throw new Error(`The published bundle has no ${name}.`);
      return JSON.parse(object.content);
    };
    expect(objects.get(`${result.sha}^:obsolete.txt`)?.content).toBe('Old bundle');
    expect(objects.get(`${result.sha}^`)?.sha).toBe(previousSha);
    expect(objects.has(`${result.sha}:obsolete.txt`)).toBe(false);
    expect(json('.claude-plugin/plugin.json').version).toBe('0.11.2');
    expect(json('runtime/package-lock.json').packages['node_modules/fluxmail'].version).toBe('0.11.2');
    expect(json('.mcp.json').mcpServers.fluxmail.command).toBe('node');
    expect(json('plugin.json').version).toBe('0.11.2');
    expect(json('mcp.json').mcpServers.fluxmail.type).toBe('stdio');
    expect(objects.get('HEAD')?.sha).toBe(sourceSha);
    expect(await git(root, 'status', '--porcelain')).toBe('');
    expect(
      await publishClaudePlugin({
        ...options,
        resolveLock: async () => {
          throw new Error('Retry must reuse the published lock');
        },
      }),
    ).toEqual({ status: 'unchanged', version: '0.11.2', sha: result.sha });
    expect((await git(root, 'worktree', 'list', '--porcelain')).match(/^worktree /gm)).toHaveLength(1);
  });
});
