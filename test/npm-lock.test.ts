import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseCommand } from '@/chat/commands';
import type { FileChange } from '@/github/commit';
import {
  LockfileError,
  NPM_REGISTRY,
  changesDependencies,
  lockfileBlocker,
  lockfileUpdates,
  regenerateNpmLock,
  syncLockfiles,
} from '@/fixes/npm-lock';
import type { ToolCommand, ToolRunner } from '@/security/process';

const manifest = (types = '^26.6.12', extra: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ name: 'app', version: '1.0.0', devDependencies: { '@types/node': types }, ...extra }, null, 2)}\n`;
const lock = (version = '26.6.12', resolved = `${NPM_REGISTRY}@types/node/-/node-${version}.tgz`): string =>
  `${JSON.stringify(
    {
      name: 'app',
      lockfileVersion: 3,
      packages: { '': { name: 'app', devDependencies: { '@types/node': '^26.6.12' } }, 'node_modules/@types/node': { version, resolved } },
    },
    null,
    2,
  )}\n`;

/** A fake npm: resolves @types/node to the newest 22.x when the manifest asks for ^22, like the registry would. */
function fakeNpm(seen: ToolCommand[] = []): ToolRunner {
  return async (command) => {
    seen.push(command);
    const wanted = JSON.parse(readFileSync(join(command.cwd, 'package.json'), 'utf8')).devDependencies['@types/node'] as string;
    const version = wanted.startsWith('^22') ? '22.20.8' : '26.6.12';
    const current = JSON.parse(readFileSync(join(command.cwd, 'package-lock.json'), 'utf8'));
    current.packages[''].devDependencies['@types/node'] = wanted;
    current.packages['node_modules/@types/node'] = { version, resolved: `${NPM_REGISTRY}@types/node/-/node-${version}.tgz` };
    writeFileSync(join(command.cwd, 'package-lock.json'), `${JSON.stringify(current, null, 2)}\n`);
    return { stdout: '', stderr: '', code: 0 };
  };
}

const setTo = (path: string, content: string): FileChange => ({ path, transform: () => ({ ok: true, content }) });

describe('lockfileBlocker', () => {
  it('accepts an npm v2/v3 lockfile from the public registry with registry versions', () => {
    expect(lockfileBlocker(manifest('^22.12.0'), lock())).toBeNull();
    expect(lockfileBlocker(manifest('npm:@types/node@^22.12.0'), lock())).toBeNull();
  });

  it('accepts real lockfiles: this repository\'s, and one with npm: aliases and long ranges in published packages', () => {
    expect(lockfileBlocker(readFileSync('package.json', 'utf8'), readFileSync('package-lock.json', 'utf8'))).toBeNull();
    const published = JSON.parse(lock());
    published.packages['node_modules/@types/node'].dependencies = {
      '@typescript/native': 'npm:typescript@>=7.1.0-dev.20261009.1 || >=7.1.0-beta <7.1.0-dev',
      '@emnapi/core': '^1.7.1 || 2.0.0-beta.2 || 2.0.0-beta.3 || 2.0.0-beta.4 || 2.0.0-beta.5 || 2.0.0-beta.6',
      'any-version': '',
      preact: '>= 10.25.0 || >=11.0.0-0',
    };
    published.packages['node_modules/@types/node/node_modules/bundled'] = { version: '1.0.0', inBundle: true };
    expect(lockfileBlocker(manifest(), JSON.stringify(published))).toBeNull();
  });

  it('refuses a lockfile entry that would make npm fetch from anywhere but the registry', () => {
    const withEntry = (path: string, entry: Record<string, unknown>): string => {
      const parsed = JSON.parse(lock());
      parsed.packages[path] = entry;
      return JSON.stringify(parsed);
    };
    const registry = { version: '1.0.0', resolved: `${NPM_REGISTRY}x/-/x-1.0.0.tgz` };
    const refused = [
      withEntry('node_modules/x', { ...registry, dependencies: { y: 'https://internal.example/y.tgz' } }),
      withEntry('node_modules/x', { ...registry, optionalDependencies: { y: 'git+ssh://git@example.com/y.git' } }),
      withEntry('node_modules/x', { ...registry, peerDependencies: { y: 'github:owner/y' } }),
      withEntry('node_modules/x', { ...registry, dependencies: { y: 'file:../y' } }),
      withEntry('node_modules/x', { ...registry, dependencies: { y: 'npm:../y@1' } }),
      withEntry('node_modules/x', { ...registry, version: 'https://internal.example/x.tgz' }),
      withEntry('node_modules/x', { version: '1.0.0' }),
      withEntry('packages/x', registry),
      withEntry('node_modules/../x', registry),
      withEntry('node_modules/x', { ...registry, link: true }),
    ];
    for (const text of refused) expect(lockfileBlocker(manifest(), text)).not.toBeNull();
    const root = JSON.parse(lock());
    root.packages[''].dependencies = { y: 'http://169.254.169.254/latest' };
    expect(lockfileBlocker(manifest(), JSON.stringify(root))).toContain('not a registry version');
  });

  it('refuses what would make npm run or fetch anything but registry metadata', () => {
    expect(lockfileBlocker(manifest('^22', { workspaces: ['packages/*'] }), lock())).toBe('package.json uses "workspaces"');
    expect(lockfileBlocker(manifest('^22', { overrides: { a: '1' } }), lock())).toBe('package.json uses "overrides"');
    expect(lockfileBlocker(manifest('git+https://example.com/x.git'), lock())).toBe('"@types/node" is not a registry version');
    expect(lockfileBlocker(manifest('file:../x'), lock())).toContain('not a registry version');
    expect(lockfileBlocker(manifest(), lock('26.6.12', 'https://npm.example.com/x.tgz'))).toContain('outside https://registry.npmjs.org/');
    expect(lockfileBlocker(manifest(), JSON.stringify({ lockfileVersion: 1, dependencies: {} }))).toBe('package-lock.json is not version 2 or 3');
    expect(lockfileBlocker('{', lock())).toBe('package.json does not parse');
  });
});

describe('regenerateNpmLock', () => {
  it('runs npm on a copy with no scripts, no user config and only the public registry', async () => {
    const seen: ToolCommand[] = [];
    const updated = await regenerateNpmLock(manifest('^22.12.0'), lock(), fakeNpm(seen));

    expect(JSON.parse(updated).packages['node_modules/@types/node'].version).toBe('22.20.8');
    const [command] = seen;
    expect(command!.binary).toBe('npm');
    expect(command!.args).toEqual(['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', `--registry=${NPM_REGISTRY}`]);
    expect(command!.env).toMatchObject({ npm_config_ignore_scripts: 'true', npm_config_registry: NPM_REGISTRY });
    // Two empty files: npm refuses to load one file as both the user and the global config.
    expect(command!.env!.npm_config_userconfig).not.toBe(command!.env!.npm_config_globalconfig);
    // Nothing of the worker's environment but PATH: no keys reach npm.
    expect(Object.keys(command!.env!).filter((key) => /KEY|TOKEN|SECRET/.test(key))).toEqual([]);
    // The temporary folder is gone.
    expect(existsSync(command!.cwd)).toBe(false);
  });

  it('fails when npm fails, or refuses before running it', async () => {
    const failing: ToolRunner = async () => ({ stdout: '', stderr: 'npm error ETARGET\nnpm error No matching version', code: 1 });
    await expect(regenerateNpmLock(manifest('^22'), lock(), failing)).rejects.toThrow(LockfileError);
    const seen: ToolCommand[] = [];
    await expect(regenerateNpmLock(manifest('^22', { workspaces: [] }), lock(), fakeNpm(seen))).rejects.toThrow('workspaces');
    expect(seen).toHaveLength(0);
  });
});

describe('lockfileUpdates', () => {
  const tree = (extra: Record<string, string> = {}) => {
    const files: Record<string, string> = { 'package.json': manifest(), 'package-lock.json': lock(), ...extra };
    return async (path: string): Promise<string | null> => files[path] ?? null;
  };
  const regenerate = (next: string, current: string) => regenerateNpmLock(next, current, fakeNpm());

  it('regenerates the lockfile next to a manifest whose dependency versions change', async () => {
    const update = await lockfileUpdates([setTo('package.json', manifest('^22.12.0'))], tree(), regenerate);
    expect(update.problem).toBeNull();
    expect(update.changes.map((change) => change.path)).toEqual(['package-lock.json']);
    const written = update.changes[0]!.transform(lock());
    expect(written.ok && JSON.parse(written.content).packages['node_modules/@types/node'].version).toBe('22.20.8');
  });

  it('needs nothing for other edits, or without a lockfile', async () => {
    expect(changesDependencies(manifest(), manifest().replace('"version": "1.0.0"', '"version": "1.0.1"'))).toBe(false);
    expect(await lockfileUpdates([setTo('src/a.ts', 'x')], tree(), regenerate)).toEqual({ changes: [], problem: null });
    const noLock = async (path: string) => (path === 'package.json' ? manifest() : null);
    expect(await lockfileUpdates([setTo('package.json', manifest('^22'))], noLock, regenerate)).toEqual({ changes: [], problem: null });
  });

  it('refuses another package manager\'s lockfile or one it cannot regenerate', async () => {
    const yarn = await lockfileUpdates([setTo('package.json', manifest('^22'))], tree({ 'yarn.lock': '# yarn' }), regenerate);
    expect(yarn).toEqual({ changes: [], problem: 'yarn.lock is not an npm lockfile' });
    const privateRegistry = tree({ 'package-lock.json': lock('26.6.12', 'https://npm.example.com/x.tgz') });
    expect((await lockfileUpdates([setTo('package.json', manifest('^22'))], privateRegistry, regenerate)).problem).toContain('outside');
  });
});

describe('syncLockfiles', () => {
  it('brings a lockfile left behind in line with its manifest, and says when it already is', async () => {
    const behind = async (path: string) => ({ 'package.json': manifest('^22.12.0'), 'package-lock.json': lock() })[path] ?? null;
    const sync = await syncLockfiles(['package.json', 'src/a.ts'], behind, (next, current) => regenerateNpmLock(next, current, fakeNpm()));
    expect(sync).toMatchObject({ checked: 1, problem: null });
    expect(sync.changes.map((change) => change.path)).toEqual(['package-lock.json']);

    const same = await syncLockfiles(['package.json'], behind, async (_next, current) => current);
    expect(same).toEqual({ changes: [], problem: null, checked: 1 });
    expect(await syncLockfiles(['src/package.json'], behind, async (_next, current) => current)).toEqual({ changes: [], problem: null, checked: 0 });
  });
});

describe('update lockfile command', () => {
  it('parses in English and Spanish', () => {
    for (const text of ['update lockfile', 'Update the lockfile.', 'regenerate package-lock.json', 'actualizá el lockfile', 'regenerá el package-lock']) {
      expect(parseCommand(text)).toEqual({ kind: 'lockfile' });
    }
    expect(parseCommand('why is the lockfile so big?')).toMatchObject({ kind: 'ask' });
  });
});
