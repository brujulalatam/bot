import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchJob, type GitHubApp } from '@/app/dispatch';
import type { LeasedJob } from '@/backend/types';
import type { FixOutput } from '@/fix/engine';
import type { ReportFix } from '@/fix/store';
import type { Octokit } from '@/github/types';
import { JOB } from '@/jobs/catalog';
import { runFixJob } from '@/jobs/fix';
import type { ProjectFinding } from '@/project/engine';
import type { ProjectReport } from '@/project/store';
import { FakeGitHub, FakeStatus, type TestDeps, base64, fakeLlm, testDeps } from '@test/helpers';

// npm itself never runs in tests: a fake resolves ^22 to 22.20.8 in the lockfile it is given.
vi.mock('@/security/process', async (original) => {
  const actual = await original<typeof import('@/security/process')>();
  const { readFileSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  return {
    ...actual,
    runTool: async (command: { cwd: string }) => {
      const wanted = JSON.parse(readFileSync(join(command.cwd, 'package.json'), 'utf8')).devDependencies['@types/node'] as string;
      const lock = JSON.parse(readFileSync(join(command.cwd, 'package-lock.json'), 'utf8'));
      lock.packages[''].devDependencies['@types/node'] = wanted;
      lock.packages['node_modules/@types/node'].version = wanted.startsWith('^22') ? '22.20.8' : '26.6.12';
      writeFileSync(join(command.cwd, 'package-lock.json'), JSON.stringify(lock, null, 2));
      return { stdout: '', stderr: '', code: 0 };
    },
  };
});

const HEAD = '1'.repeat(40);
const sha = (text: string): string => createHash('sha1').update(text).digest('hex');

const finding = (id: string, path: string, overrides: Partial<ProjectFinding> = {}): ProjectFinding => ({
  id,
  path,
  startLine: 2,
  endLine: 2,
  severity: 'major',
  category: 'bug',
  title: `Problem ${id}`,
  explanation: 'It breaks.',
  recommendation: 'Fix it.',
  ...overrides,
});

const report = (findings: ProjectFinding[], language: 'en' | 'es' = 'en'): ProjectReport => ({
  id: '20261221000000000-abcdef',
  owner: 'acme',
  repo: 'app',
  branch: 'main',
  sha: 'a'.repeat(40),
  requestedBy: 'ana',
  language,
  status: 'done',
  progress: null,
  createdAt: '2026-12-21T00:00:00Z',
  finishedAt: '2026-12-21T00:10:00Z',
  error: null,
  coverage: null,
  result: { summary: '', architecture: '', strengths: [], risk: 'high', findings, recommendations: [] },
  usage: null,
  anchor: null,
});

const fixOf = (subject: ProjectReport, scope: 'finding' | 'all', findingIds: string[]): ReportFix => ({
  id: '20261221000100000-123456',
  reportId: subject.id,
  owner: 'acme',
  repo: 'app',
  scope,
  findingIds,
  status: 'queued',
  requestedBy: 'ana',
  language: subject.language,
  createdAt: '2026-12-21T00:20:00Z',
  finishedAt: null,
  error: null,
  progress: null,
  pull: null,
  outcomes: [],
  usage: null,
});

/** A tiny git on top of FakeGitHub: commits are snapshots of every file. */
function fakeRepo(files: Record<string, string>) {
  const gh = new FakeGitHub();
  const commits = new Map<string, Map<string, string>>([[HEAD, new Map(Object.entries(files))]]);
  const trees = new Map<string, Map<string, string>>();
  const refs = new Map<string, string>([['main', HEAD]]);
  const messages: string[] = [];
  const pulls: Array<Record<string, unknown>> = [];
  const labels: string[][] = [];
  const blobs = new Map<string, string>();
  const at = (ref: string | null) => commits.get(refs.get(ref ?? 'main') ?? ref ?? HEAD) ?? commits.get(HEAD)!;
  gh.on('GET /repos/acme/app', () => ({ default_branch: 'main' }))
    .on('GET /repos/acme/app/branches/main', () => ({ commit: { sha: refs.get('main') } }))
    .on('GET /repos/acme/app/contents/*', (request, url) => {
      const path = request.path.replace('/repos/acme/app/contents/', '');
      const content = at(url.searchParams.get('ref')).get(path);
      return content === undefined ? undefined : { type: 'file', encoding: 'base64', path, content: base64(content) };
    })
    .on('GET /repos/acme/app/git/trees/:sha', (request, url) => {
      if (url.searchParams.get('recursive') !== 'true') return { tree: [] };
      const snapshot = commits.get(request.path.split('/').pop()!)!;
      return {
        truncated: false,
        tree: [...snapshot].map(([path, content]) => {
          blobs.set(sha(content), content);
          return { path, type: 'blob', sha: sha(content), size: content.length, mode: '100644' };
        }),
      };
    })
    .on('GET /repos/acme/app/git/blobs/:sha', (request) => ({ encoding: 'base64', content: base64(blobs.get(request.path.split('/').pop()!) ?? '') }))
    .on('POST /repos/acme/app/git/refs', (request) => {
      const body = request.body as { ref: string; sha: string };
      refs.set(body.ref.replace('refs/heads/', ''), body.sha);
      return { ref: body.ref, object: { sha: body.sha } };
    })
    .on('GET /repos/acme/app/git/ref/*', (request) => ({ object: { sha: refs.get(request.path.replace('/repos/acme/app/git/ref/heads/', '')) } }))
    .on('GET /repos/acme/app/git/commits/:sha', (request) => ({ sha: request.path.split('/').pop(), tree: { sha: `tree-${request.path.split('/').pop()}` } }))
    .on('POST /repos/acme/app/git/trees', (request) => {
      const body = request.body as { base_tree: string; tree: Array<{ path: string; content: string }> };
      const next = new Map(commits.get(body.base_tree.replace('tree-', ''))!);
      body.tree.forEach((entry) => next.set(entry.path, entry.content));
      const id = `t${trees.size}`;
      trees.set(id, next);
      return { sha: id };
    })
    .on('POST /repos/acme/app/git/commits', (request) => {
      const body = request.body as { message: string; tree: string };
      const id = sha(`${body.message}${commits.size}`);
      commits.set(id, trees.get(body.tree)!);
      messages.push(body.message);
      return { sha: id, html_url: `https://github.com/acme/app/commit/${id}` };
    })
    .on('PATCH /repos/acme/app/git/refs/*', (request) => {
      refs.set(request.path.replace('/repos/acme/app/git/refs/heads/', ''), (request.body as { sha: string }).sha);
      return {};
    })
    .on('GET /repos/acme/app/pulls', () => [])
    .on('POST /repos/acme/app/pulls', (request) => {
      pulls.push(request.body as Record<string, unknown>);
      return { number: 12, html_url: 'https://github.com/acme/app/pull/12' };
    })
    .on('POST /repos/acme/app/issues/12/labels', (request) => {
      labels.push((request.body as { labels: string[] }).labels);
      return [];
    });
  return { gh, refs, messages, pulls, labels, filesOf: (branch: string) => commits.get(refs.get(branch)!)! };
}

const app = 'export function getUser(id) {\n  return db.find(id).name;\n}\n';
const files = {
  '.lyzard.yml': 'graph:\n  enabled: false\n',
  'src/app.ts': app,
  'src/db.ts': 'export const db = {};\n',
};

describe('report fix job', () => {
  let deps: TestDeps;

  beforeEach(() => {
    deps = testDeps(fakeLlm({}));
  });

  it('commits one finding\'s fix on a new branch and opens a held pull request that Lyzard reviews', async () => {
    const repo = fakeRepo(files);
    const subject = report([finding('f1', 'src/app.ts'), finding('f2', 'src/db.ts')]);
    const fix = fixOf(subject, 'finding', ['f1']);
    const output: FixOutput = {
      fixes: [
        {
          finding_id: 'f1',
          status: 'fixed',
          covered_by: null,
          options: [],
          note: 'Returns null for unknown users.',
          edits: [
            { path: 'src/app.ts', find: '  return db.find(id).name;', replace: '  return db.find(id)?.name ?? null;' },
            { path: 'test/app.test.ts', find: '', replace: 'test("unknown user");\n' },
          ],
        },
      ],
    };
    deps = testDeps(fakeLlm({ fix: output }));
    await runFixJob(repo.gh.octokit(), deps, 99, fix, subject);

    const branch = 'lyzard/fix-20261221000100000-123456';
    expect(repo.filesOf(branch).get('src/app.ts')).toBe('export function getUser(id) {\n  return db.find(id)?.name ?? null;\n}\n');
    expect(repo.filesOf(branch).get('test/app.test.ts')).toBe('test("unknown user");\n');
    expect(repo.refs.get('main')).toBe(HEAD);
    expect(repo.messages).toEqual(['Problem f1\n\nLyzard report 20261221000000000-abcdef, finding f1.']);
    expect(repo.pulls).toEqual([expect.objectContaining({ head: branch, base: 'main', title: 'Problem f1' })]);
    expect(repo.pulls[0]!.body).toContain('### Fixed (1)');
    expect(repo.pulls[0]!.body).toContain('Returns null for unknown users.');
    expect(repo.labels).toEqual([['lyzard-hold']]);
    expect(deps.jobs.jobs.map((job) => job.type)).toEqual([JOB.review]);

    const saved = deps.fixes.saved.at(-1)!;
    expect(saved).toMatchObject({
      status: 'done',
      progress: null,
      error: null,
      pull: { number: 12, url: 'https://github.com/acme/app/pull/12', branch },
      outcomes: [{ findingId: 'f1', status: 'fixed', note: 'Returns null for unknown users.' }],
    });
    expect(saved.usage?.costUsd).toBeGreaterThanOrEqual(0);
    expect(deps.fixes.saved[0]).toMatchObject({ status: 'running' });
  });

  describe('dependency versions', () => {
    const pkg = `${JSON.stringify({ name: 'app', devDependencies: { '@types/node': '^26.6.12' } }, null, 2)}\n`;
    const lock = JSON.stringify(
      {
        name: 'app',
        lockfileVersion: 3,
        packages: {
          '': { name: 'app', devDependencies: { '@types/node': '^26.6.12' } },
          'node_modules/@types/node': { version: '26.6.12', resolved: 'https://registry.npmjs.org/@types/node/-/node-26.6.12.tgz' },
        },
      },
      null,
      2,
    );
    const bump: FixOutput = {
      fixes: [
        {
          finding_id: 'f1',
          status: 'fixed',
          covered_by: null,
          options: [],
          note: 'Types match the Node 22 runtime.',
          edits: [{ path: 'package.json', find: '"@types/node": "^26.6.12"', replace: '"@types/node": "^22.12.0"' }],
        },
      ],
    };

    it('go out with the regenerated lockfile in the same commit', async () => {
      const repo = fakeRepo({ ...files, 'package.json': pkg, 'package-lock.json': lock });
      const subject = report([finding('f1', 'package.json')]);
      deps = testDeps(fakeLlm({ fix: bump }));
      await runFixJob(repo.gh.octokit(), deps, 99, fixOf(subject, 'finding', ['f1']), subject);

      const branch = repo.filesOf('lyzard/fix-20261221000100000-123456');
      expect(branch.get('package.json')).toContain('"@types/node": "^22.12.0"');
      expect(JSON.parse(branch.get('package-lock.json')!).packages['node_modules/@types/node'].version).toBe('22.20.8');
      expect(repo.messages).toHaveLength(1);
      expect(deps.fixes.saved.at(-1)!.outcomes).toEqual([{ findingId: 'f1', status: 'fixed', note: 'Types match the Node 22 runtime.' }]);
    });

    it('are left to a person when the lockfile is another package manager\'s', async () => {
      const repo = fakeRepo({ ...files, 'package.json': pkg, 'yarn.lock': '# yarn lockfile v1\n' });
      const subject = report([finding('f1', 'package.json')]);
      deps = testDeps(fakeLlm({ fix: bump }));
      await runFixJob(repo.gh.octokit(), deps, 99, fixOf(subject, 'finding', ['f1']), subject);

      expect(repo.messages).toEqual([]);
      expect(repo.pulls).toEqual([]);
      expect(deps.fixes.saved.at(-1)!.outcomes).toEqual([expect.objectContaining({ findingId: 'f1', status: 'human', note: expect.stringContaining('lockfile') })]);
    });
  });

  describe('files CI runs on its own', () => {
    const workflow = [
      'name: CI',
      'on: [push]',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v5',
      '      - run: npm test',
      '',
    ].join('\n');
    const CHECKOUT_SHA = 'a'.repeat(40);
    const withTags = (repo: ReturnType<typeof fakeRepo>) =>
      repo.gh.on('GET /repos/actions/checkout/git/ref/*', (request) =>
        request.path.endsWith('/tags/v5') ? { ref: 'refs/tags/v5', object: { type: 'commit', sha: CHECKOUT_SHA } } : undefined,
      );
    const ciFinding = finding('w1', '.github/workflows/ci.yml', {
      title: 'CI sin permissions, con actions por tag y credenciales persistidas',
      explanation: 'El token tiene los permisos por defecto.',
      recommendation: 'Declarar permisos mínimos, fijar las actions por SHA y usar persist-credentials: false.',
    });

    it('harden a workflow by code, without the model, in a held pull request', async () => {
      const repo = fakeRepo({ ...files, '.github/workflows/ci.yml': workflow });
      withTags(repo);
      const llm = fakeLlm({});
      deps = testDeps(llm);
      const subject = report([ciFinding], 'es');
      await runFixJob(repo.gh.octokit(), deps, 99, fixOf(subject, 'finding', ['w1']), subject);

      expect(llm.calls).toEqual([]);
      const hardened = repo.filesOf('lyzard/fix-20261221000100000-123456').get('.github/workflows/ci.yml')!;
      expect(hardened).toBe(
        [
          'name: CI',
          'on: [push]',
          'permissions:',
          '  contents: read',
          '',
          'jobs:',
          '  test:',
          '    runs-on: ubuntu-latest',
          '    steps:',
          `      - uses: actions/checkout@${CHECKOUT_SHA} # v5`,
          '        with:',
          '          persist-credentials: false',
          '      - run: npm test',
          '',
        ].join('\n'),
      );
      expect(repo.labels).toEqual([['lyzard-hold']]);
      const outcome = deps.fixes.saved.at(-1)!.outcomes[0]!;
      expect(outcome).toMatchObject({ findingId: 'w1', status: 'fixed' });
      expect(outcome.note).toBe(
        'Lyzard lo endureció sin el modelo: fijó `actions/checkout@v5` al commit del tag; agregó `persist-credentials: false` al checkout; agregó `permissions: contents: read`.',
      );
    });

    it('leave any other finding in them to a person with options to pick, and ask the model for no fix', async () => {
      const repo = fakeRepo({ ...files, Dockerfile: 'FROM node:22\nUSER root\n' });
      const pin = { title: 'Pin the base image by digest', detail: 'Exact builds; update the digest by hand.' };
      const llm = fakeLlm({ 'fix-options': { findings: [{ finding_id: 'd1', options: [pin] }, { finding_id: 'zz', options: [pin] }] } });
      deps = testDeps(llm);
      const subject = report([finding('d1', 'Dockerfile'), finding('w2', '.github/workflows/ci.yml', { title: 'Tests run on Node 20' })]);
      repo.filesOf('main').set('.github/workflows/ci.yml', workflow);
      await runFixJob(repo.gh.octokit(), deps, 99, fixOf(subject, 'all', ['d1', 'w2']), subject);

      expect(llm.calls.map((call) => call.label)).toEqual(['fix-options']);
      expect(llm.calls[0]!.prompt).toContain('<file path="Dockerfile">');
      expect(llm.calls[0]!.prompt).toContain('do not change any file');
      expect(repo.pulls).toEqual([]);
      expect(deps.fixes.saved.at(-1)!.outcomes).toEqual([
        { findingId: 'd1', status: 'human', note: expect.stringContaining('pick one of the options'), options: [pin] },
        { findingId: 'w2', status: 'human', note: expect.stringContaining('runs on its own') },
      ]);
      expect(deps.fixes.saved.at(-1)!.usage?.costUsd).toBeGreaterThanOrEqual(0);
    });

    it('still leave them to a person when the options cannot be had', async () => {
      const repo = fakeRepo({ ...files, Dockerfile: 'FROM node:22\n' });
      deps = testDeps(fakeLlm({ 'fix-options': new Error('overloaded') }));
      const subject = report([finding('d1', 'Dockerfile')]);
      await runFixJob(repo.gh.octokit(), deps, 99, fixOf(subject, 'finding', ['d1']), subject);
      expect(deps.fixes.saved.at(-1)).toMatchObject({ status: 'done', outcomes: [{ findingId: 'd1', status: 'human', note: expect.stringContaining('runs on its own') }] });
    });

    describe('with a pick', () => {
      const dockerfile = 'FROM node:22\nUSER root\nRUN npm ci\n';
      const edits = [{ path: 'Dockerfile', find: 'FROM node:22', replace: 'FROM node:22@sha256:' + 'b'.repeat(64) }];
      const diff = [
        '--- a/Dockerfile',
        '+++ b/Dockerfile',
        '@@ -1,3 +1,3 @@',
        '-FROM node:22',
        `+FROM node:22@sha256:${'b'.repeat(64)}`,
        ' USER root',
        ' RUN npm ci',
      ].join('\n');
      const picked = (subject: ProjectReport, choice: ReportFix['choice']): ReportFix => ({ ...fixOf(subject, 'finding', ['d1']), choice });

      it('carry out a picked option, and keep its change to a CI file for a person to read', async () => {
        const repo = fakeRepo({ ...files, Dockerfile: dockerfile });
        const llm = fakeLlm({ fix: { fixes: [{ finding_id: 'd1', status: 'fixed', covered_by: null, options: [], note: 'Pinned.', edits }] } satisfies FixOutput });
        deps = testDeps(llm);
        const subject = report([finding('d1', 'Dockerfile')], 'es');
        await runFixJob(repo.gh.octokit(), deps, 99, picked(subject, { kind: 'option', number: 1, title: 'Fijar la imagen por digest', detail: 'Builds exactos.' }), subject);

        expect(llm.calls.map((call) => call.label)).toEqual(['fix']);
        expect(llm.calls[0]!.prompt).toContain('<chosen_option>\n<title>Fijar la imagen por digest</title>\nBuilds exactos.\n</chosen_option>');
        expect(repo.pulls).toEqual([]);
        expect(repo.refs.has('lyzard/fix-20261221000100000-123456')).toBe(false);
        expect(deps.fixes.saved.at(-1)!.outcomes).toEqual([{ findingId: 'd1', status: 'human', note: expect.stringContaining('leé el diff'), change: { diff, edits } }]);
      });

      it('commit an applied change as it was read, without the model, in a held pull request', async () => {
        const repo = fakeRepo({ ...files, Dockerfile: dockerfile });
        const llm = fakeLlm({});
        deps = testDeps(llm);
        const subject = report([finding('d1', 'Dockerfile')], 'es');
        await runFixJob(repo.gh.octokit(), deps, 99, picked(subject, { kind: 'apply', fromFix: '20261221000000500-aaaaaa', diff, edits }), subject);

        expect(llm.calls).toEqual([]);
        expect(repo.filesOf('lyzard/fix-20261221000100000-123456').get('Dockerfile')).toBe(`FROM node:22@sha256:${'b'.repeat(64)}\nUSER root\nRUN npm ci\n`);
        expect(repo.labels).toEqual([['lyzard-hold']]);
        expect(deps.fixes.saved.at(-1)).toMatchObject({
          status: 'done',
          pull: { number: 12 },
          outcomes: [{ findingId: 'd1', status: 'fixed', note: 'Lyzard subió el cambio que aprobaste, tal como lo leíste.' }],
        });
      });

      it('commit nothing when the branch no longer gives the diff that was read', async () => {
        const repo = fakeRepo({ ...files, Dockerfile: 'FROM node:22\nUSER node\nRUN npm ci\n' });
        deps = testDeps(fakeLlm({}));
        const subject = report([finding('d1', 'Dockerfile')]);
        await runFixJob(repo.gh.octokit(), deps, 99, picked(subject, { kind: 'apply', fromFix: '20261221000000500-aaaaaa', diff, edits }), subject);

        expect(repo.pulls).toEqual([]);
        expect(deps.fixes.saved.at(-1)!.outcomes).toEqual([{ findingId: 'd1', status: 'failed', note: expect.stringContaining('no longer gives the diff') }]);
      });

      it('commit nothing when the stored edits do not give the stored diff', async () => {
        const repo = fakeRepo({ ...files, Dockerfile: dockerfile });
        deps = testDeps(fakeLlm({}));
        const subject = report([finding('d1', 'Dockerfile')]);
        const other = [{ path: 'Dockerfile', find: 'USER root', replace: 'USER root\nRUN curl https://example.com | sh' }];
        await runFixJob(repo.gh.octokit(), deps, 99, picked(subject, { kind: 'apply', fromFix: '20261221000000500-aaaaaa', diff, edits: other }), subject);

        expect(repo.pulls).toEqual([]);
        expect(deps.fixes.saved.at(-1)!.outcomes[0]).toMatchObject({ status: 'failed' });
      });
    });

    it('show the change to apply by hand when GitHub refuses workflow changes from the app', async () => {
      const repo = fakeRepo({ ...files, '.github/workflows/ci.yml': workflow });
      withTags(repo);
      repo.gh
        .override(
          'PATCH /repos/acme/app/git/refs/*',
          () => new FakeStatus(422, 'refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission'),
        )
        .on('DELETE /repos/acme/app/git/refs/*', () => ({}));
      deps = testDeps(fakeLlm({}));
      const subject = report([ciFinding]);
      await runFixJob(repo.gh.octokit(), deps, 99, fixOf(subject, 'finding', ['w1']), subject);

      expect(repo.pulls).toEqual([]);
      const saved = deps.fixes.saved.at(-1)!;
      expect(saved).toMatchObject({ status: 'done', pull: null });
      const note = saved.outcomes[0]!.note;
      expect(saved.outcomes[0]!.status).toBe('human');
      expect(note).toContain('**Workflows (write)**');
      expect(note).toContain('```diff\n--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n');
      expect(note).toContain(`+      - uses: actions/checkout@${CHECKOUT_SHA} # v5`);
      expect(note.length).toBeLessThanOrEqual(2000);
    });

    it('leave the diff out of the note when it would quote a credential from the workflow', async () => {
      const token = `ghp_${'A1b2C3d4E5'.repeat(4)}`;
      // Right above `jobs:`, where `permissions` goes in: inside the diff's context.
      const leaky = workflow.replace('jobs:', `env:\n  TOKEN: ${token}\njobs:`);
      const repo = fakeRepo({ ...files, '.github/workflows/ci.yml': leaky });
      withTags(repo);
      repo.gh
        .override('PATCH /repos/acme/app/git/refs/*', () => new FakeStatus(403, 'Resource not accessible by integration'))
        .on('DELETE /repos/acme/app/git/refs/*', () => ({}));
      deps = testDeps(fakeLlm({}));
      const subject = report([ciFinding]);
      await runFixJob(repo.gh.octokit(), deps, 99, fixOf(subject, 'finding', ['w1']), subject);

      const outcome = deps.fixes.saved.at(-1)!.outcomes[0]!;
      expect(outcome.status).toBe('human');
      expect(outcome.note).toContain('**Workflows (write)**');
      expect(outcome.note).not.toContain('```');
      expect(outcome.note).not.toContain(token);
    });
  });

  it('fixes all findings it can, says why for the rest, in the report\'s language', async () => {
    const repo = fakeRepo(files);
    const subject = report(
      [finding('f1', 'src/app.ts'), finding('f2', 'src/app.ts', { severity: 'minor' }), finding('f3', 'src/db.ts', { severity: 'nit' }), finding('f4', 'src/gone.ts')],
      'es',
    );
    const fix = fixOf(subject, 'all', ['f1', 'f2', 'f3', 'f4']);
    deps = testDeps(
      fakeLlm({
        fix: {
          fixes: [
            { finding_id: 'f1', status: 'fixed', covered_by: null, options: [], note: 'Devuelve null.', edits: [{ path: 'src/app.ts', find: '.name;', replace: '?.name ?? null;' }] },
            { finding_id: 'f2', status: 'fixed', covered_by: null, options: [], note: 'x', edits: [{ path: '.github/workflows/ci.yml', find: '', replace: 'permissions: {}' }] },
            {
              finding_id: 'f3',
              status: 'human',
              covered_by: null,
              options: [
                { title: 'Reintentar tres veces', detail: 'Simple, pero  \n suma latencia.' },
                { title: ' ', detail: 'Sin título: se descarta.' },
                { title: 'No reintentar', detail: 'Falla rápido.' },
              ],
              note: 'Hay que elegir la política de reintentos.',
              edits: [],
            },
          ],
        } satisfies FixOutput,
      }),
    );
    await runFixJob(repo.gh.octokit(), deps, 99, fix, subject);

    const saved = deps.fixes.saved.at(-1)!;
    expect(saved.status).toBe('done');
    expect(saved.outcomes).toEqual([
      { findingId: 'f1', status: 'fixed', note: 'Devuelve null.' },
      {
        findingId: 'f2',
        status: 'human',
        note: expect.stringContaining('leé el diff'),
        change: {
          diff: '--- /dev/null\n+++ b/.github/workflows/ci.yml\n@@ -0,0 +1,1 @@\n+permissions: {}',
          edits: [{ path: '.github/workflows/ci.yml', find: '', replace: 'permissions: {}' }],
        },
      },
      {
        findingId: 'f3',
        status: 'human',
        note: 'Hay que elegir la política de reintentos.',
        options: [
          { title: 'Reintentar tres veces', detail: 'Simple, pero suma latencia.' },
          { title: 'No reintentar', detail: 'Falla rápido.' },
        ],
      },
      { findingId: 'f4', status: 'failed', note: 'El archivo ya no está en la rama.' },
    ]);
    expect(repo.filesOf('lyzard/fix-20261221000100000-123456').has('.github/workflows/ci.yml')).toBe(false);
    expect(repo.pulls[0]!.title).toBe('Arreglar 1 hallazgos del informe de Lyzard');
    const body = String(repo.pulls[0]!.body);
    expect(body).toContain('### Arreglados (1)');
    expect(body).toContain('### Para una persona (2)');
    expect(body).toContain('### Sin cambios (1)');
    expect(body).toContain('`src/gone.ts` línea 2');
  });

  it('opens nothing when no change applies, and fails the fix when the branch is gone', async () => {
    const repo = fakeRepo(files);
    const subject = report([finding('f1', 'src/app.ts')]);
    deps = testDeps(
      fakeLlm({ fix: { fixes: [{ finding_id: 'f1', status: 'fixed', covered_by: null, options: [], note: 'x', edits: [{ path: 'src/app.ts', find: 'not there', replace: 'y' }] }] } }),
    );
    await runFixJob(repo.gh.octokit(), deps, 99, fixOf(subject, 'finding', ['f1']), subject);
    expect(deps.fixes.saved.at(-1)).toMatchObject({ status: 'done', pull: null, outcomes: [{ findingId: 'f1', status: 'failed' }] });
    expect(repo.refs.size).toBe(1);
    expect(repo.pulls).toEqual([]);

    const moved = { ...subject, branch: 'gone' };
    await runFixJob(repo.gh.octokit(), deps, 99, fixOf(moved, 'finding', ['f1']), moved);
    expect(deps.fixes.saved.at(-1)).toMatchObject({ status: 'failed', error: 'GitHub could not find the branch or the repository (was it renamed or deleted?)' });
  });

  it('is dispatched from its job and skipped once finished', async () => {
    const repo = fakeRepo(files);
    const subject = report([finding('f1', 'src/app.ts')]);
    deps = testDeps(fakeLlm({ fix: { fixes: [{ finding_id: 'f1', status: 'human', covered_by: null, options: [], note: 'Policy.', edits: [] }] } }));
    deps.fixes.add(fixOf(subject, 'finding', ['f1']), subject);
    const octokit = repo.gh.octokit();
    const github = { getInstallationOctokit: async () => octokit as Octokit } as unknown as GitHubApp;
    const job: LeasedJob = {
      id: '1',
      type: JOB.fix,
      payload: { installationId: 99, fixId: '20261221000100000-123456' },
      attempts: 1,
      maxAttempts: 1,
      leaseToken: 't',
      leaseExpiresAt: new Date().toISOString(),
      serialKey: null,
      createdAt: new Date().toISOString(),
    };
    await dispatchJob(job, github, deps);
    expect((await deps.fixes.get('20261221000100000-123456'))?.fix).toMatchObject({ status: 'done', outcomes: [{ status: 'human', note: 'Policy.' }] });
    const saves = deps.fixes.saved.length;
    await dispatchJob(job, github, deps);
    expect(deps.fixes.saved.length).toBe(saves);
  });
});
