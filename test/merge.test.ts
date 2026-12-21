import { beforeEach, describe, expect, it } from 'vitest';
import type { PrJobContext } from '@/app/deps';
import { autoMerge } from '@/jobs/merge';
import { reviewPullRequest } from '@/jobs/review';
import { FakeStatus, base64, fakeLlm, testDeps } from '@test/helpers';
import { HEAD, NEW_COMMIT, REVIEW_OUTPUT, setup } from '@test/pr-fixture';

const CLEAN_REVIEW = { ...REVIEW_OUTPUT, findings: [] };
const noWait = { wait: async () => undefined };

interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
}

function mergeSetup(review: unknown = CLEAN_REVIEW, config = 'merge:\n  auto: true\n') {
  const env = setup();
  const pr = env.pr as typeof env.pr & { mergeable: boolean | null; mergeable_state: string };
  pr.mergeable = true;
  pr.mergeable_state = 'clean';
  const checks = {
    runs: [{ name: 'Lyzard', status: 'completed', conclusion: 'success' }] as CheckRun[],
    suites: [] as Array<{ status: string; app: { slug: string } }>,
    status: { state: 'pending', total_count: 0 },
    merge: (): unknown => ({ merged: true, sha: 'e'.repeat(40) }),
  };
  env.gh
    .on('GET /repos/acme/app/contents/.lyzard.yml', (_request, url) =>
      url.searchParams.get('ref') === 'main' ? { type: 'file', encoding: 'base64', content: base64(config), path: '.lyzard.yml' } : undefined,
    )
    .on('GET /repos/acme/app/commits/:ref/check-runs', () => ({ total_count: checks.runs.length, check_runs: checks.runs }))
    .on('GET /repos/acme/app/commits/:ref/check-suites', () => ({ total_count: checks.suites.length, check_suites: checks.suites }))
    .on('GET /repos/acme/app/commits/:ref/status', () => checks.status)
    .on('PUT /repos/acme/app/pulls/1/merge', () => checks.merge())
    .on('GET /repos/acme/app/pulls', (_request, url) => (url.searchParams.get('base') === 'feature' ? [{ number: 2 }] : []))
    .on('PATCH /repos/acme/app/pulls/2', (request) => ({ number: 2, ...(request.body as object) }))
    .on('DELETE /repos/acme/app/git/refs/heads/feature', () => ({}));
  const llm = fakeLlm({ review });
  const context: PrJobContext = { octokit: env.gh.octokit(), pr: { owner: 'acme', repo: 'app', number: 1 }, deps: testDeps(llm) };
  return { env, pr, checks, context };
}

describe('automatic merge', () => {
  let s: ReturnType<typeof mergeSetup>;
  beforeEach(() => {
    s = mergeSetup();
  });

  it('merges a reviewed pull request whose checks passed, then deletes its branch', async () => {
    await reviewPullRequest(s.context, 'auto');
    expect(await autoMerge(s.context, noWait)).toBe('merged');

    expect(s.env.gh.sent('PUT', '/pulls/1/merge')[0]!.body).toEqual({ sha: HEAD, merge_method: 'merge' });
    // The stacked pull request moves to main before its base branch goes away.
    expect(s.env.gh.sent('PATCH', '/pulls/2')[0]!.body).toEqual({ base: 'main' });
    expect(s.env.gh.sent('DELETE', '/git/refs/heads/feature')).toHaveLength(1);
    expect(s.env.comments.at(-1)!.body).toContain('Merged automatically: the review of ccccccc');
    expect(s.env.comments.at(-1)!.body).toContain('Deleted the branch `feature`.');
  });

  it('does nothing unless merge.auto is on', async () => {
    const off = mergeSetup(CLEAN_REVIEW, 'language: en\n');
    await reviewPullRequest(off.context, 'auto');
    expect(await autoMerge(off.context, noWait)).toBe('disabled');
    expect(off.env.gh.sent('PUT', '/merge')).toHaveLength(0);
  });

  it('holds a pull request with an open finding of a hold_on severity', async () => {
    const held = mergeSetup(REVIEW_OUTPUT);
    await reviewPullRequest(held.context, 'auto');
    expect(await autoMerge(held.context, noWait)).toBe('findings');
    expect(held.env.gh.sent('PUT', '/merge')).toHaveLength(0);
  });

  it('holds on a minor finding by default and merges once a new commit makes the change', async () => {
    const minor = { ...REVIEW_OUTPUT, findings: [{ ...REVIEW_OUTPUT.findings[0]!, severity: 'minor' }] };
    let reviews = 0;
    const held = mergeSetup(() => (reviews++ === 0 ? minor : CLEAN_REVIEW));
    await reviewPullRequest(held.context, 'auto');
    expect(await autoMerge(held.context, noWait)).toBe('findings');
    expect(held.env.gh.sent('PUT', '/merge')).toHaveLength(0);

    // The author (or Lyzard's fix checkbox) pushes the change; the next review finds nothing open.
    held.pr.head.sha = NEW_COMMIT;
    await reviewPullRequest(held.context, 'auto');
    expect(await autoMerge(held.context, noWait)).toBe('merged');
    expect(held.env.gh.sent('PUT', '/pulls/1/merge')[0]!.body).toEqual({ sha: NEW_COMMIT, merge_method: 'merge' });

    // Only the severities listed in hold_on hold it back.
    const relaxed = mergeSetup(minor, 'merge:\n  auto: true\n  hold_on: [critical, major]\n');
    await reviewPullRequest(relaxed.context, 'auto');
    expect(await autoMerge(relaxed.context, noWait)).toBe('merged');

    // A major finding does not hold it back when hold_on lists only critical ones.
    const major = { ...REVIEW_OUTPUT, findings: [{ ...REVIEW_OUTPUT.findings[0]!, severity: 'major' }] };
    const criticalOnly = mergeSetup(major, 'merge:\n  auto: true\n  hold_on: [critical]\n');
    await reviewPullRequest(criticalOnly.context, 'auto');
    expect(await autoMerge(criticalOnly.context, noWait)).toBe('merged');
  });

  it('waits for a review of the head commit', async () => {
    expect(await autoMerge(s.context, noWait)).toBe('not-reviewed');
    await reviewPullRequest(s.context, 'auto');
    s.pr.head.sha = NEW_COMMIT;
    expect(await autoMerge(s.context, noWait)).toBe('not-reviewed');
  });

  it('waits for running checks and for GitHub Actions suites with no job yet, and stops on a failure', async () => {
    await reviewPullRequest(s.context, 'auto');
    s.checks.runs.push({ name: 'CI', status: 'in_progress', conclusion: null });
    expect(await autoMerge(s.context, noWait)).toBe('checks-pending');

    s.checks.runs = [{ name: 'Lyzard', status: 'completed', conclusion: 'success' }];
    s.checks.suites = [{ status: 'queued', app: { slug: 'github-actions' } }];
    expect(await autoMerge(s.context, noWait)).toBe('checks-pending');

    s.checks.suites = [{ status: 'queued', app: { slug: 'some-app-without-runs' } }];
    s.checks.runs.push({ name: 'CI', status: 'completed', conclusion: 'failure' });
    expect(await autoMerge(s.context, noWait)).toBe('checks-failed');

    s.checks.runs.pop();
    s.checks.status = { state: 'failure', total_count: 1 };
    expect(await autoMerge(s.context, noWait)).toBe('checks-failed');
    expect(s.env.gh.sent('PUT', '/merge')).toHaveLength(0);
  });

  it('never merges held pull requests, forks or pull requests by people without write access', async () => {
    await reviewPullRequest(s.context, 'auto');
    (s.pr.labels as Array<{ name: string }>).push({ name: 'lyzard-hold' });
    expect(await autoMerge(s.context, noWait)).toBe('held');
    s.pr.labels = [];

    s.pr.user.login = 'stranger';
    expect(await autoMerge(s.context, noWait)).toBe('not-eligible');
    s.pr.user.login = 'dev';

    s.pr.head.repo.full_name = 'someone/app';
    expect(await autoMerge(s.context, noWait)).toBe('not-eligible');
    expect(s.env.gh.sent('PUT', '/merge')).toHaveLength(0);
  });

  it('says once why a ready pull request cannot merge', async () => {
    await reviewPullRequest(s.context, 'auto');
    const before = s.env.comments.length;
    s.pr.mergeable = false;
    s.pr.mergeable_state = 'dirty';
    expect(await autoMerge(s.context, noWait)).toBe('not-mergeable');
    expect(await autoMerge(s.context, noWait)).toBe('not-mergeable');
    expect(s.env.comments.length).toBe(before + 1);
    expect(s.env.comments.at(-1)!.body).toContain('it has conflicts with its base branch.');

    s.pr.mergeable = true;
    s.pr.mergeable_state = 'clean';
    s.checks.merge = () => new FakeStatus(405, 'Merge commits are not allowed on this repository.');
    expect(await autoMerge(s.context, noWait)).toBe('failed');
    expect(s.env.comments.at(-1)!.body).toContain('GitHub refused the merge (Merge commits are not allowed on this repository.)');
    expect(s.env.gh.sent('DELETE', '/git/refs')).toHaveLength(0);
  });
});
