import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrJobContext } from '@/app/deps';
import { handleMention } from '@/jobs/mention';
import { base64, fakeLlm, testDeps } from '@test/helpers';
import { HEAD, setup } from '@test/pr-fixture';

// npm itself never runs in tests: a fake resolves ^22 to 22.20.8 in the lockfile it is given.
const npmRuns = vi.hoisted(() => ({ count: 0 }));
vi.mock('@/security/process', async (original) => {
  const actual = await original<typeof import('@/security/process')>();
  const { readFileSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  return {
    ...actual,
    runTool: async (command: { cwd: string }) => {
      npmRuns.count += 1;
      const wanted = JSON.parse(readFileSync(join(command.cwd, 'package.json'), 'utf8')).devDependencies['@types/node'] as string;
      const lock = JSON.parse(readFileSync(join(command.cwd, 'package-lock.json'), 'utf8'));
      lock.packages[''].devDependencies['@types/node'] = wanted;
      lock.packages['node_modules/@types/node'].version = wanted.startsWith('^22') ? '22.20.8' : '26.6.12';
      writeFileSync(join(command.cwd, 'package-lock.json'), `${JSON.stringify(lock, null, 2)}\n`);
      return { stdout: '', stderr: '', code: 0 };
    },
  };
});

const pkg = `${JSON.stringify({ name: 'app', devDependencies: { '@types/node': '^22.12.0' } }, null, 2)}\n`;
const lockFor = (range: string, version: string): string =>
  `${JSON.stringify(
    {
      name: 'app',
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', devDependencies: { '@types/node': range } },
        'node_modules/@types/node': { version, resolved: `https://registry.npmjs.org/@types/node/-/node-${version}.tgz` },
      },
    },
    null,
    2,
  )}\n`;

describe('update lockfile', () => {
  let env: ReturnType<typeof setup>;
  let context: PrJobContext;

  const serve = (files: Record<string, string>) => {
    env.gh.override('GET /repos/acme/app/pulls/1/files', () => [{ filename: 'package.json', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@' }]);
    for (const [path, content] of Object.entries(files)) {
      env.gh.override(`GET /repos/acme/app/contents/${path}`, (_request, url) =>
        url.searchParams.get('ref') === HEAD || url.searchParams.get('ref') === 'feature' ? { type: 'file', encoding: 'base64', content: base64(content), path, sha: `sha-${path}` } : undefined,
      );
    }
  };

  beforeEach(() => {
    npmRuns.count = 0;
    env = setup();
    context = { octokit: env.gh.octokit(), pr: { owner: 'acme', repo: 'app', number: 1 }, deps: testDeps(fakeLlm({})) };
  });

  it('pushes the package-lock.json a dependency change left behind', async () => {
    serve({ 'package.json': pkg, 'package-lock.json': lockFor('^26.6.12', '26.6.12') });
    await handleMention(context, { kind: 'issue', commentId: 700, author: 'dev', request: 'update lockfile' });

    const tree = env.trees[0] as { tree: Array<{ path: string; content: string }> };
    expect(tree.tree.map((entry) => entry.path)).toEqual(['package-lock.json']);
    expect(JSON.parse(tree.tree[0]!.content).packages['node_modules/@types/node'].version).toBe('22.20.8');
    expect(env.comments.at(-1)!.body).toContain('Pushed [ddddddd]');
  });

  it('says when the lockfile already matches, and when it cannot regenerate it', async () => {
    serve({ 'package.json': pkg, 'package-lock.json': lockFor('^22.12.0', '22.20.8') });
    await handleMention(context, { kind: 'issue', commentId: 701, author: 'dev', request: 'actualizá el lockfile' });
    expect(env.trees).toHaveLength(0);
    expect(env.comments.at(-1)!.body).toContain('already matches');

    serve({ 'package.json': pkg, 'yarn.lock': '# yarn\n' });
    await handleMention(context, { kind: 'issue', commentId: 702, author: 'dev', request: 'update lockfile' });
    expect(env.trees).toHaveLength(0);
    expect(env.comments.at(-1)!.body).toContain('yarn.lock is not an npm lockfile');
  });

  it('is a command for collaborators only', async () => {
    serve({ 'package.json': pkg, 'package-lock.json': lockFor('^26.6.12', '26.6.12') });
    await handleMention(context, { kind: 'issue', commentId: 703, author: 'stranger', request: 'update lockfile' });
    expect(npmRuns.count).toBe(0);
    expect(env.trees).toHaveLength(0);
  });
});
