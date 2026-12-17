import { beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '@/core/logger';
import { MemoryThrottleStore, deleteMergedBranch, sweepRepository } from '@/jobs/branches';
import { FakeGitHub, FakeStatus, base64 } from '@test/helpers';

const repo = { owner: 'acme', repo: 'app' };
const log = createLogger('silent');
const MERGED = 'a'.repeat(40);
const LATER = 'b'.repeat(40);

interface Pull {
  number: number;
  state: 'open' | 'closed';
  merged_at: string | null;
  head: { ref: string; sha: string };
  base: { ref: string };
}

function github(options: { tips: Record<string, string>; pulls?: Pull[]; config?: string; protectedBranches?: string[]; contained?: string[] }) {
  const tips = { ...options.tips };
  const pulls = options.pulls ?? [];
  const gh = new FakeGitHub()
    .on('GET /repos/acme/app/git/ref/heads/*', (request) => {
      const name = request.path.replace('/repos/acme/app/git/ref/heads/', '');
      return tips[name] ? { ref: `refs/heads/${name}`, object: { sha: tips[name] } } : undefined;
    })
    .on('DELETE /repos/acme/app/git/refs/heads/*', (request) => {
      const name = request.path.replace('/repos/acme/app/git/refs/heads/', '');
      if (options.protectedBranches?.includes(name)) return new FakeStatus(422, 'Cannot delete this protected branch');
      if (!tips[name]) return new FakeStatus(422, 'Reference does not exist');
      delete tips[name];
      return {};
    })
    .on('GET /repos/acme/app/pulls', (_request, url) => {
      const state = url.searchParams.get('state');
      const head = url.searchParams.get('head')?.replace('acme:', '');
      const base = url.searchParams.get('base');
      return pulls.filter(
        (pull) => (state === 'all' || pull.state === state) && (!head || pull.head.ref === head) && (!base || pull.base.ref === base),
      );
    })
    .on('PATCH /repos/acme/app/pulls/:number', (request) => {
      const pull = pulls.find((candidate) => candidate.number === Number(request.path.split('/').pop()));
      if (pull) pull.base.ref = (request.body as { base: string }).base;
      return pull;
    })
    .on('GET /repos/acme/app/branches/*', (request) => {
      const name = request.path.replace('/repos/acme/app/branches/', '');
      return tips[name] ? { name, commit: { sha: tips[name] }, protected: options.protectedBranches?.includes(name) ?? false } : undefined;
    })
    .on('GET /repos/acme/app/compare/*', (request) => {
      const sha = request.path.split('...').pop()!;
      return { status: options.contained?.includes(sha) ? 'behind' : 'diverged', ahead_by: 0, behind_by: 1, commits: [], files: [] };
    })
    .on('GET /repos/acme/app/branches', () =>
      Object.entries(tips).map(([name, sha]) => ({ name, commit: { sha }, protected: false })),
    )
    .on('GET /repos/acme/app/contents/.lyzard.yml', () =>
      options.config ? { type: 'file', encoding: 'base64', content: base64(options.config), path: '.lyzard.yml' } : undefined,
    );
  return { gh, tips, pulls, octokit: gh.octokit() };
}

const merged = (number: number, ref: string, sha = MERGED, base = 'main'): Pull => ({
  number,
  state: 'closed',
  merged_at: '2026-12-17T00:00:00Z',
  head: { ref, sha },
  base: { ref: base },
});

describe('deleteMergedBranch', () => {
  it('deletes a merged branch after moving the pull requests stacked on it', async () => {
    const stacked: Pull = { number: 9, state: 'open', merged_at: null, head: { ref: 'feature-2', sha: LATER }, base: { ref: 'feature' } };
    const env = github({ tips: { main: LATER, feature: MERGED, 'feature-2': LATER }, pulls: [merged(1, 'feature'), stacked] });
    expect(await deleteMergedBranch(env.octokit, repo, 'main', { headRef: 'feature', headSha: MERGED, baseRef: 'main' })).toBe('deleted');
    expect(env.tips.feature).toBeUndefined();
    expect(stacked.base.ref).toBe('main');
  });

  it('keeps the default branch, moved branches, branches with an open PR and protected ones', async () => {
    const reopened: Pull = { number: 3, state: 'open', merged_at: null, head: { ref: 'shared', sha: MERGED }, base: { ref: 'main' } };
    const env = github({ tips: { main: MERGED, moved: LATER, shared: MERGED, release: MERGED }, pulls: [reopened], protectedBranches: ['release'] });
    const branch = (headRef: string) => ({ headRef, headSha: MERGED, baseRef: 'main' });
    expect(await deleteMergedBranch(env.octokit, repo, 'main', branch('main'))).toBe('default-branch');
    expect(await deleteMergedBranch(env.octokit, repo, 'main', branch('moved'))).toBe('moved');
    expect(await deleteMergedBranch(env.octokit, repo, 'main', branch('shared'))).toBe('open-pull-request');
    expect(await deleteMergedBranch(env.octokit, repo, 'main', branch('release'))).toBe('protected');
    expect(await deleteMergedBranch(env.octokit, repo, 'main', branch('gone'))).toBe('gone');
    expect(Object.keys(env.tips).sort()).toEqual(['main', 'moved', 'release', 'shared']);
  });

  it('deletes a branch that moved only by taking in work its base already has', async () => {
    const STACKED = 'c'.repeat(40);
    const env = github({ tips: { main: LATER, stack: STACKED, wip: LATER }, contained: [STACKED] });
    expect(await deleteMergedBranch(env.octokit, repo, 'main', { headRef: 'stack', headSha: MERGED, baseRef: 'main' })).toBe('deleted');
    expect(await deleteMergedBranch(env.octokit, repo, 'main', { headRef: 'wip', headSha: MERGED, baseRef: 'main' })).toBe('moved');
    expect(Object.keys(env.tips).sort()).toEqual(['main', 'wip']);
  });
});

describe('sweepRepository', () => {
  let throttles: MemoryThrottleStore;
  beforeEach(() => {
    throttles = new MemoryThrottleStore();
  });

  it('deletes branches merged earlier, once a day, only when the config asks for it', async () => {
    const tips = { main: LATER, done: MERGED, 'moved-on': LATER, 'no-pr': MERGED };
    const pulls = [merged(1, 'done'), merged(2, 'moved-on', MERGED)];

    const off = github({ tips, pulls, config: 'language: en\n' });
    expect(await sweepRepository(off.octokit, repo, 'main', log, throttles)).toBeNull();
    expect(off.gh.sent('DELETE', '/git/refs/')).toHaveLength(0);

    const on = github({ tips, pulls, config: 'cleanup:\n  merged_branches: true\n' });
    const now = Date.parse('2026-12-17T12:00:00Z');
    expect(await sweepRepository(on.octokit, repo, 'main', log, throttles, undefined, now)).toBe(1);
    expect(Object.keys(on.tips).sort()).toEqual(['main', 'moved-on', 'no-pr']);

    // Swept an hour ago: nothing to do until tomorrow.
    expect(await sweepRepository(on.octokit, repo, 'main', log, throttles, undefined, now + 3_600_000)).toBeNull();
    expect(await sweepRepository(on.octokit, repo, 'main', log, throttles, undefined, now + 25 * 3_600_000)).toBe(0);
  });

  it('keeps no mark when the sweep fails or the config turns it off, so the next one runs', async () => {
    const now = Date.parse('2026-12-17T12:00:00Z');
    const off = github({ tips: { main: LATER }, pulls: [], config: 'language: en\n' });
    expect(await sweepRepository(off.octokit, repo, 'main', log, throttles, undefined, now)).toBeNull();
    expect(throttles.marks.size).toBe(0);

    const broken = github({ tips: { main: LATER }, pulls: [], config: 'cleanup:\n  merged_branches: true\n' });
    broken.gh.override('GET /repos/acme/app/branches', () => new FakeStatus(500, 'boom'));
    await expect(sweepRepository(broken.octokit, repo, 'main', log, throttles, undefined, now)).rejects.toThrow();
    expect(throttles.marks.size).toBe(0);
  });
});
