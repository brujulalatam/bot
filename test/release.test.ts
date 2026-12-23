import { describe, expect, it } from 'vitest';
import type { PrJobContext } from '@/app/deps';
import { gitPins, planRelease, relockBun } from '@/ci/release';
import { parseCommand } from '@/chat/commands';
import { JOB, PAYLOADS, type ReleaseWatch } from '@/jobs/catalog';
import { analyzeCiFailures } from '@/jobs/ci';
import { handleMention } from '@/jobs/mention';
import { RELEASE_LIMIT_MS, runRelease } from '@/jobs/release';
import { FakeStatus, base64, fakeLlm, testDeps } from '@test/helpers';
import { NEW_COMMIT, setup } from '@test/pr-fixture';

const URL_WEB = 'git+ssh://git@github.com/acme/web.git';
const BASE = '1'.repeat(40);
const BUMP = '2'.repeat(40);
const TAGGED = '3'.repeat(40);
const OLD = '4'.repeat(40);
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const WEB = { name: '@acme/web', version: '1.0.0', dependencies: { react: '^19.2.0' } };
const CHANGESET = { path: '.changeset/own-session.md', content: '---\n"@acme/web": major\n---\n\nThe session is ours.\nNo more keys.\n' };
const FILES = { packageJson: json(WEB), changelog: null, changesetConfig: '{"changelog":"@changesets/cli/changelog"}', changesets: [CHANGESET] };
const LOCK = [
  '{',
  '  "workspaces": {',
  '    "": {',
  '      "dependencies": {',
  `        "@acme/web": "${URL_WEB}#${OLD}",`,
  '      },',
  '    },',
  '  },',
  '  "packages": {',
  `    "@acme/web": ["@acme/web@${URL_WEB}#${OLD}", { "dependencies": { "react": "^19.2.0" } }, "${OLD}"],`,
  '    "react": ["react@19.2.0", "", {}, "sha512-x"],',
  '  }',
  '}',
  '',
].join('\n');
const PIN = { name: '@acme/web', url: URL_WEB, tag: 'v2.0.0', owner: 'acme', repo: 'web' };

describe('release planning', () => {
  it('reads version tags of GitHub dependencies, and nothing else', () => {
    const manifest = json({
      dependencies: { '@acme/web': `${URL_WEB}#v2.0.0`, short: 'acme/short#1.2.3', branch: 'acme/b#main', other: 'git+ssh://git@example.com/acme/x.git#v1.0.0', zod: '^4.0.0' },
    });
    expect(gitPins(manifest)).toEqual([PIN, { name: 'short', url: 'acme/short', tag: '1.2.3', owner: 'acme', repo: 'short' }]);
    expect(gitPins('not json')).toEqual([]);
  });

  it('applies the pending changesets', () => {
    const plan = planRelease('@acme/web', 'v2.0.0', FILES)!;
    expect(plan.from).toBe('1.0.0');
    expect(JSON.parse(plan.writes[0]!.content)).toEqual({ ...WEB, version: '2.0.0' });
    expect(plan.writes[1]).toEqual({ path: 'CHANGELOG.md', content: '# @acme/web\n\n## 2.0.0\n\n### Major Changes\n\n- The session is ours.\n  No more keys.\n' });
    expect(plan.removes).toEqual([CHANGESET.path]);
    const again = planRelease('@acme/web', 'v2.0.0', { ...FILES, changelog: '# @acme/web\n\n## 1.0.0\n\nFirst.\n' })!;
    expect(again.writes[1]!.content).toMatch(/^# @acme\/web\n\n## 2\.0\.0\n[\s\S]*No more keys\.\n\n## 1\.0\.0\n\nFirst\.\n$/);
  });

  it('refuses whatever is not one plain bump to that version', () => {
    const refused = (overrides: Partial<typeof FILES>, tag = 'v2.0.0', name = '@acme/web') => expect(planRelease(name, tag, { ...FILES, ...overrides })).toBeNull();
    refused({}, 'v1.1.0');
    refused({}, 'v2.0.0-beta.1');
    refused({}, 'v2.0.0', '@acme/other');
    refused({ changesets: [] });
    refused({ changesets: [{ ...CHANGESET, content: '---\n"@acme/web": major\n"@acme/b": minor\n---\n\nx' }] });
    refused({ packageJson: json({ ...WEB, workspaces: ['packages/*'] }) });
    refused({ packageJson: json({ ...WEB, version: '2.0.0' }) });
    refused({ packageJson: json({ config: { version: '1.0.0' }, ...WEB }) });
    // Without changesets, any single step goes.
    expect(planRelease('@acme/web', 'v1.1.0', { ...FILES, changesetConfig: null, changesets: [] })?.writes).toHaveLength(1);
    expect(planRelease('@acme/web', 'v3.0.0', { ...FILES, changesetConfig: null, changesets: [] })).toBeNull();
  });

  it('moves bun.lock to the tag only when nothing else changes', () => {
    const relocked = relockBun(LOCK, PIN, TAGGED, json({ ...WEB, version: '2.0.0' }))!;
    expect(relocked).toContain(`"@acme/web": "${URL_WEB}#v2.0.0",`);
    expect(relocked).toContain(`["@acme/web@${URL_WEB}#${TAGGED}", { "dependencies": { "react": "^19.2.0" } }, "${TAGGED}"],`);
    expect(relocked).not.toContain(OLD);
    expect(relocked.split('\n')).toHaveLength(LOCK.split('\n').length);
    expect(relockBun(LOCK, PIN, TAGGED, json({ ...WEB, dependencies: { react: '^20.0.0' } }))).toBeNull();
    expect(relockBun(LOCK.replace(/ {4}"@acme\/web": \[.*\n/, ''), PIN, TAGGED, json(WEB))).toBeNull();
  });
});

function releaseSetup(options: { access?: string; targetConfig?: string; log?: string; originPrivate?: boolean } = {}) {
  const env = setup();
  const state = {
    tag: null as string | null,
    pull: { state: 'open', merged: false, head: BUMP, labels: [] as Array<{ name: string }>, mergeable_state: 'clean' },
    checks: [{ name: 'CI', status: 'completed', conclusion: 'success' }],
    access: options.access ?? 'write',
    branch: false,
  };
  const file = (path: string, text: string) => ({ type: 'file', encoding: 'base64', content: base64(text), path, size: text.length });
  const web: Record<string, string> = { 'package.json': FILES.packageJson, '.changeset/config.json': FILES.changesetConfig, [CHANGESET.path]: CHANGESET.content };
  if (options.targetConfig) web['.lyzard.yml'] = options.targetConfig;
  env.gh
    .on('GET /repos/acme/app', () => ({ private: options.originPrivate ?? true, default_branch: 'main' }))
    .on('GET /repos/acme/app/contents/package.json', () => file('package.json', json({ dependencies: { '@acme/web': `${URL_WEB}#v2.0.0` } })))
    .on('GET /repos/acme/app/contents/bun.lock', () => file('bun.lock', LOCK))
    .on('GET /repos/acme/app/actions/runs', () => ({ total_count: 1, workflow_runs: [{ id: 9, name: 'CI', status: 'completed', conclusion: 'failure' }] }))
    .on('GET /repos/acme/app/actions/runs/9/jobs', () => ({ total_count: 1, jobs: [{ id: 5, name: 'quality', conclusion: 'failure', steps: [] }] }))
    .on('GET /repos/acme/app/actions/jobs/5/logs', () => options.log ?? 'error: no commit matching "v2.0.0" found for "@acme/web" (but repository exists)')
    .on('GET /repos/acme/app/commits/:ref/check-runs', () => ({ total_count: 0, check_runs: [] }))
    .on('GET /repos/acme/web', () => ({ private: true, default_branch: 'main' }))
    .on('GET /repos/acme/web/collaborators/:user/permission', () => ({ permission: state.access, role_name: state.access }))
    .on('GET /repos/acme/web/git/ref/tags/v2.0.0', () => (state.tag ? { object: { type: 'tag', sha: 'annotated' } } : undefined))
    .on('GET /repos/acme/web/git/tags/annotated', () => ({ object: { type: 'commit', sha: state.tag } }))
    .on('GET /repos/acme/web/git/ref/heads/main', () => ({ object: { sha: BASE } }))
    .on('GET /repos/acme/web/git/ref/heads/lyzard/release-v2.0.0', () => ({ object: { sha: BASE } }))
    .on('GET /repos/acme/web/contents/.changeset', () => Object.keys(web).filter((path) => path.startsWith('.changeset/')).map((path) => ({ type: 'file', path })))
    .on('GET /repos/acme/web/contents/*', (request, url) => {
      const path = request.path.slice('/repos/acme/web/contents/'.length);
      if (path === 'package.json' && url.searchParams.get('ref') === state.tag) return file(path, json({ ...WEB, version: '2.0.0' }));
      return web[path] === undefined ? undefined : file(path, web[path]);
    })
    .on('POST /repos/acme/web/git/refs', () => {
      if (state.branch) return new FakeStatus(422, 'Reference already exists');
      state.branch = true;
      return { ref: 'x' };
    })
    .on(`GET /repos/acme/web/git/commits/${BASE}`, () => ({ sha: BASE, tree: { sha: 'webtree' } }))
    .on('GET /repos/acme/web/git/trees/webtree', () => ({ tree: [{ path: 'package.json', type: 'blob', sha: 'p', mode: '100644' }] }))
    .on('POST /repos/acme/web/git/trees', () => ({ sha: 'webtree2' }))
    .on('POST /repos/acme/web/git/commits', () => ({ sha: BUMP, html_url: 'https://github.com/acme/web/commit/x' }))
    .on('PATCH /repos/acme/web/git/refs/heads/lyzard/release-v2.0.0', () => ({}))
    .on('DELETE /repos/acme/web/git/refs/heads/lyzard/release-v2.0.0', () => ({}))
    .on('POST /repos/acme/web/pulls', () => ({ number: 3 }))
    .on('GET /repos/acme/web/pulls/3', () => ({
      number: 3,
      title: 'Release v2.0.0',
      state: state.pull.state,
      merged: state.pull.merged,
      mergeable: true,
      mergeable_state: state.pull.mergeable_state,
      labels: state.pull.labels,
      base: { ref: 'main', sha: BASE, repo: { full_name: 'acme/web', default_branch: 'main' } },
      head: { ref: 'lyzard/release-v2.0.0', sha: state.pull.head, repo: { full_name: 'acme/web' } },
    }))
    .on('GET /repos/acme/web/commits/:ref/check-runs', () => ({ total_count: state.checks.length, check_runs: state.checks }))
    .on('GET /repos/acme/web/commits/:ref/check-suites', () => ({ total_count: 0, check_suites: [] }))
    .on('GET /repos/acme/web/commits/:ref/status', () => ({ state: 'pending', total_count: 0 }))
    .on('PUT /repos/acme/web/pulls/3/merge', () => {
      state.pull.state = 'closed';
      state.pull.merged = true;
      return { merged: true };
    });
  const llm = fakeLlm({
    ci: {
      groups: [
        { failure_keys: ['job:5'], category: 'code', title: 'v2.0.0 does not exist', root_cause: 'No tag.', evidence: '', suggested_fix: 'Release it.', edits: [], commit_message: null },
      ],
    },
  });
  const deps = testDeps(llm);
  const context: PrJobContext = { octokit: env.gh.octokit(), pr: { owner: 'acme', repo: 'app', number: 1 }, deps, installationId: 77 };
  const dashboard = () => env.comments.find((comment) => comment.body.includes('lyzard:dashboard'))!.body;
  const tick = () => handleMention(context, { kind: 'issue', commentId: 100, author: 'dev', request: 'release dependency', source: 'checkbox' });
  const watch = (): ReleaseWatch => PAYLOADS[JOB.release].parse(deps.jobs.jobs.at(-1)!.payload).watch;
  const step = (now?: number) => runRelease(context, watch(), { wait: async () => undefined, ...(now ? { now } : {}) });
  return { env, state, deps, context, dashboard, tick, watch, step };
}

describe('releasing a dependency from a CI failure', () => {
  it('opens the version pull request, merges it, waits for the tag and updates the lockfile', async () => {
    const s = releaseSetup();
    await analyzeCiFailures(s.context, { force: false, applyFix: false });
    expect(s.dashboard()).toMatch(/- \[ \] Release `v2\.0\.0` of acme\/web: .*lyzard:action:ci-release:/);
    expect(s.dashboard()).not.toContain('lyzard:action:ci-write:');

    await s.tick();
    const tree = s.env.gh.sent('POST', '/web/git/trees')[0]!.body as { tree: Array<{ path: string; sha?: null }> };
    expect(tree.tree.map((entry) => entry.path)).toEqual(['package.json', 'CHANGELOG.md', CHANGESET.path]);
    expect(tree.tree[2]!.sha).toBeNull();
    expect(s.env.gh.sent('POST', '/web/pulls')[0]!.body).toMatchObject({ base: 'main', head: 'lyzard/release-v2.0.0', title: 'Release v2.0.0' });
    expect(s.env.comments.at(-1)!.body).toContain('acme/web#3');
    expect(s.dashboard()).toContain('Working on it');

    s.state.checks[0]!.status = 'in_progress';
    await s.step();
    expect(s.env.gh.sent('PUT', '/merge')).toHaveLength(0);
    s.state.checks[0]!.status = 'completed';
    await s.step();
    expect(s.env.gh.sent('PUT', '/web/pulls/3/merge')[0]!.body).toEqual({ sha: BUMP, merge_method: 'merge' });

    // Merged, no tag yet: it keeps looking, and merges nothing twice.
    await s.step();
    const queued = s.deps.jobs.jobs.length;
    s.state.tag = TAGGED;
    await s.step();
    expect(s.env.gh.sent('PUT', '/merge')).toHaveLength(1);
    expect(s.deps.jobs.jobs).toHaveLength(queued);
    const lock = (s.env.trees[0] as { tree: Array<{ path: string; content: string }> }).tree[0]!;
    expect(lock.path).toBe('bun.lock');
    expect(lock.content).toContain(TAGGED);
    expect(s.env.comments.at(-1)!.body).toContain(NEW_COMMIT.slice(0, 7));
    expect(s.dashboard()).toContain('Applied in');
  });

  it('does not name a private repository in a public version pull request', async () => {
    const s = releaseSetup();
    s.env.gh.override('GET /repos/acme/web', () => ({ private: false, default_branch: 'main' }));
    await analyzeCiFailures(s.context, { force: false, applyFix: false });
    await s.tick();
    const sent = JSON.stringify([s.env.gh.sent('POST', '/web/git/commits')[0]!.body, s.env.gh.sent('POST', '/web/pulls')[0]!.body]);
    expect(sent).not.toContain('acme/app');
    expect(sent).toContain('a private repository');
  });

  it('refuses a person without write access to the other repository', async () => {
    const s = releaseSetup({ access: 'read' });
    await analyzeCiFailures(s.context, { force: false, applyFix: false });
    await s.tick();
    expect(s.env.gh.sent('POST', '/web/')).toHaveLength(0);
    expect(s.deps.jobs.jobs).toHaveLength(0);
    // The box stays, to try again.
    expect(s.dashboard()).toMatch(/no write access[\s\S]*- \[ \] Release/);
  });

  it.each([
    ['another commit', (s: ReturnType<typeof releaseSetup>) => void (s.state.pull.head = OLD), {}],
    ['failed checks', (s: ReturnType<typeof releaseSetup>) => void (s.state.checks[0]!.conclusion = 'failure'), {}],
    ['the hold label', (s: ReturnType<typeof releaseSetup>) => void s.state.pull.labels.push({ name: 'lyzard-hold' }), {}],
    ['a required review', (s: ReturnType<typeof releaseSetup>) => void (s.state.pull.mergeable_state = 'blocked'), {}],
    ['access taken away', (s: ReturnType<typeof releaseSetup>) => void (s.state.access = 'read'), {}],
    ['merge.releases off', () => undefined, { targetConfig: 'merge:\n  releases: false\n' }],
    ['an invalid configuration', () => undefined, { targetConfig: 'merge:\n  releases: false\n  method: nope\n' }],
  ])('leaves the merge to a person with %s, says so once and keeps watching', async (_name, change, options) => {
    const s = releaseSetup(options);
    await analyzeCiFailures(s.context, { force: false, applyFix: false });
    await s.tick();
    change(s);
    const before = s.env.comments.length;
    await s.step();
    await s.step();
    expect(s.env.gh.sent('PUT', '/merge')).toHaveLength(0);
    expect(s.env.comments).toHaveLength(before + 1);
    expect(s.watch().handedOff).toBe(true);
  });

  it('gives up when no tag appears, and when its pull request is closed', async () => {
    const s = releaseSetup();
    await analyzeCiFailures(s.context, { force: false, applyFix: false });
    await s.tick();
    await s.step();
    const queued = s.deps.jobs.jobs.length;
    await s.step(Date.now() + RELEASE_LIMIT_MS + 1000);
    expect(s.env.comments.at(-1)!.body).toContain('no tag appeared');
    s.state.pull.merged = false;
    await s.step();
    expect(s.env.comments.at(-1)!.body).toContain('closed without merging');
    expect(s.deps.jobs.jobs).toHaveLength(queued);
  });

  it('says so when the release branch already exists', async () => {
    const s = releaseSetup();
    await analyzeCiFailures(s.context, { force: false, applyFix: false });
    s.state.branch = true;
    await s.tick();
    expect(s.env.comments.at(-1)!.body).toContain('already exists there');
    expect(s.env.gh.sent('DELETE', '/web/')).toHaveLength(0);
  });

  it.each([
    ['takes up its own pull request again', [], true],
    ['refuses one that changes anything else', ['.github/workflows/release.yml'], false],
  ])('on a retry, %s', async (_name, extra, adopted) => {
    const s = releaseSetup();
    await analyzeCiFailures(s.context, { force: false, applyFix: false });
    s.state.branch = true;
    const plan = planRelease('@acme/web', 'v2.0.0', FILES)!;
    s.env.gh
      .on('GET /repos/acme/web/pulls', () => [{ number: 3, head: { sha: BUMP } }])
      .on('GET /repos/acme/web/pulls/3/files', () =>
        [...plan.writes.map(({ path }) => path), ...plan.removes, ...extra].map((filename) => ({ filename, status: 'modified', additions: 1, deletions: 1 })),
      )
      .override('GET /repos/acme/web/contents/*', (request, url) => {
        const path = request.path.slice('/repos/acme/web/contents/'.length);
        if (path === '.changeset') return Object.keys({ [CHANGESET.path]: 1, '.changeset/config.json': 1 }).map((name) => ({ type: 'file', path: name }));
        const before: Record<string, string> = { 'package.json': FILES.packageJson, '.changeset/config.json': FILES.changesetConfig, [CHANGESET.path]: CHANGESET.content };
        const text = url.searchParams.get('ref') === BUMP ? plan.writes.find((write) => write.path === path)?.content : before[path];
        return text === undefined ? undefined : { type: 'file', encoding: 'base64', content: base64(text), path };
      });
    await s.tick();
    expect(s.deps.jobs.jobs).toHaveLength(adopted ? 1 : 0);
    expect(s.env.comments.at(-1)!.body).toContain(adopted ? 'acme/web#3' : 'already exists there');
  });

  it('offers nothing for an unrelated failure, a tag that exists, or a private repository the origin or the author may not see', async () => {
    for (const options of [{ log: 'TypeError: x is undefined' }, { originPrivate: false }, { access: 'none' }]) {
      const s = releaseSetup(options);
      await analyzeCiFailures(s.context, { force: false, applyFix: false });
      expect(s.dashboard()).not.toContain('ci-release');
    }
    const s = releaseSetup();
    s.state.tag = TAGGED;
    await analyzeCiFailures(s.context, { force: false, applyFix: false });
    expect(s.dashboard()).not.toContain('ci-release');
  });

  it('parses the command', () => {
    expect(parseCommand('release dependency')).toEqual({ kind: 'release' });
    expect(parseCommand('release dependency a1b2c3d4')).toEqual({ kind: 'release', groupId: 'a1b2c3d4' });
    expect(parseCommand('publicá la dependencia')).toEqual({ kind: 'release' });
  });
});
