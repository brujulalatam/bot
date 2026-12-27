import Anthropic from '@anthropic-ai/sdk';
import { Webhooks } from '@octokit/webhooks';
import { RequestError } from 'octokit';
import { beforeEach, describe, expect, it } from 'vitest';
import { InvalidJobError, type GitHubApp, dispatchJob, isTransient } from '@/app/dispatch';
import { registerHandlers } from '@/app/handlers';
import { BackendError } from '@/backend/client';
import type { LeasedJob } from '@/backend/types';
import type { Octokit } from '@/github/types';
import { JOB } from '@/jobs/catalog';
import type { ProjectReport } from '@/project/store';
import { FakeGitHub, type TestDeps, base64, fakeLlm, testDeps } from '@test/helpers';

const leased = (type: string, payload: unknown): LeasedJob => ({
  id: '1',
  type,
  payload,
  attempts: 1,
  maxAttempts: 5,
  leaseToken: 'token',
  leaseExpiresAt: new Date().toISOString(),
  serialKey: null,
  createdAt: new Date().toISOString(),
});

const repository = { name: 'app', full_name: 'acme/app', owner: { login: 'acme' }, default_branch: 'main' };
const installation = { id: 99 };
const dev = { login: 'dev', type: 'User' };

function event(name: string, payload: Record<string, unknown>, deliveryId = 'delivery-1'): LeasedJob {
  return leased(JOB.githubEvent, {
    event: name,
    action: typeof payload.action === 'string' ? payload.action : null,
    deliveryId,
    installationId: installation.id,
    payload: { installation, repository, sender: dev, ...payload },
  });
}

describe('dispatchJob', () => {
  let gh: FakeGitHub;
  let deps: TestDeps;
  let github: GitHubApp;

  beforeEach(() => {
    gh = new FakeGitHub()
      .on('GET /repos/acme/app/collaborators/:user/permission', (request) =>
        request.path.includes('/dev/') ? { permission: 'write', role_name: 'write' } : { permission: 'read', role_name: 'read' },
      )
      .on('GET /repos/acme/app/pulls', () => [
        { number: 3, head: { sha: 'f'.repeat(40) } },
        { number: 4, head: { sha: 'e'.repeat(40) } },
      ])
      .on('GET /repos/acme/app/commits/:sha/pulls', () => [
        { number: 3, state: 'open', head: { sha: 'f'.repeat(40) } },
        { number: 2, state: 'closed', head: { sha: 'f'.repeat(40) } },
      ])
      .on('GET /repos/acme/app/contents/.lyzard.yml', () => ({
        type: 'file',
        encoding: 'base64',
        path: '.lyzard.yml',
        content: base64('merge:\n  auto: true\ncleanup:\n  merged_branches: true\n'),
      }));
    const octokit = gh.octokit();
    deps = testDeps(fakeLlm({}));
    const webhooks = new Webhooks<{ octokit: Octokit }>({ secret: 'unused', transform: (incoming) => ({ ...incoming, octokit }) });
    registerHandlers(webhooks as never, deps);
    github = {
      app: {} as never,
      getInstallationOctokit: async () => octokit,
      receive: (incoming) => webhooks.receive(incoming as never),
    };
  });

  const queued = () => deps.jobs.jobs.map((job) => `${job.type} ${job.serialKey ?? ''} ${job.coalesce ?? ''}`.trim());

  it('turns an opened pull request into a review and a debounced merge attempt on its serial key', async () => {
    await dispatchJob(event('pull_request', { action: 'opened', pull_request: { number: 7 } }), github, deps);
    expect(queued()).toEqual(['pr.review acme/app#7 review', 'pr.merge acme/app#7 merge']);
    expect(deps.jobs.jobs[0]!.payload).toEqual({ installationId: 99, pr: { owner: 'acme', repo: 'app', number: 7 } });
    expect(deps.jobs.jobs[1]).toMatchObject({ delayMs: 20_000, debounce: true });
  });

  it('queues a mention from a person, never from a bot', async () => {
    const comment = (sender: object) =>
      event('issue_comment', { action: 'created', sender, issue: { number: 7, pull_request: {} }, comment: { id: 5, body: '@lyzard rename this to fetchUser' } });
    await dispatchJob(comment(dev), github, deps);
    await dispatchJob(comment({ login: 'other[bot]', type: 'Bot' }), github, deps);
    expect(queued()).toEqual(['pr.mention acme/app#7']);
    expect(deps.jobs.jobs[0]!.payload).toMatchObject({ mention: { kind: 'issue', commentId: 5, author: 'dev', request: 'rename this to fetchUser' } });
  });

  it('turns the review label into a manual review request', async () => {
    await dispatchJob(event('pull_request', { action: 'labeled', label: { name: 'lyzard-review' }, pull_request: { number: 7 } }), github, deps);
    expect(queued()).toEqual(['pr.review-request acme/app#7 manual-review', 'pr.merge acme/app#7 merge']);
    expect(deps.jobs.jobs[0]!.payload).toMatchObject({ request: { requestedBy: 'dev', source: 'label' } });
  });

  it('finds the pull requests of a failed workflow by commit and queues one CI analysis each', async () => {
    await dispatchJob(
      event('workflow_run', { action: 'completed', workflow_run: { conclusion: 'failure', head_sha: 'f'.repeat(40), pull_requests: [] } }),
      github,
      deps,
    );
    expect(queued()).toEqual(['pr.ci acme/app#3 ci']);
    expect(deps.jobs.jobs[0]).toMatchObject({ delayMs: 30_000, debounce: true });
  });

  it('does not look up pull requests for a workflow on the default branch', async () => {
    await dispatchJob(
      event('workflow_run', {
        action: 'completed',
        workflow_run: { conclusion: 'failure', head_sha: 'f'.repeat(40), head_branch: 'main', head_repository: { full_name: 'acme/app' }, pull_requests: [] },
      }),
      github,
      deps,
    );
    expect(queued()).toEqual([]);
  });

  it('runs ticked checkboxes only for collaborators with write access', async () => {
    const before = '<!-- lyzard:dashboard -->\n- [ ] Apply this fix <!-- lyzard:action:fix:f1 -->\n- [ ] 🔁 Review this pull request again <!-- lyzard:action:review -->';
    const after = before.replace(/\[ \]/g, '[x]');
    const edited = (sender: object) =>
      event('issue_comment', {
        action: 'edited',
        sender,
        issue: { number: 7, pull_request: {} },
        comment: { id: 5, body: after, user: { login: 'lyzard[bot]' } },
        changes: { body: { from: before } },
      });
    await dispatchJob(edited({ login: 'reader', type: 'User' }), github, deps);
    expect(queued()).toEqual([]);
    await dispatchJob(edited(dev), github, deps);
    expect(queued()).toEqual(['pr.actions acme/app#7', 'pr.review-request acme/app#7 manual-review', 'pr.merge acme/app#7 merge']);
  });

  it('turns a ticked option on the dashboard into the apply-option command, one option per finding', async () => {
    const options = [1, 2, 3].map((n) => `- [ ] **Option ${n}** <!-- lyzard:action:option:a1b2c3d4:${n} -->`).join('\n');
    const before = `<!-- lyzard:dashboard -->\n${options}\n- [ ] Apply this fix <!-- lyzard:action:fix:f1 -->`;
    const after = before.replace('[ ] **Option 3**', '[x] **Option 3**').replace('[ ] **Option 1**', '[x] **Option 1**');
    await dispatchJob(
      event('issue_comment', {
        action: 'edited',
        sender: dev,
        issue: { number: 7, pull_request: {} },
        comment: { id: 5, body: after, user: { login: 'lyzard[bot]' } },
        changes: { body: { from: before } },
      }),
      github,
      deps,
    );
    expect(queued()).toEqual(['pr.mention acme/app#7']);
    expect(deps.jobs.jobs[0]!.payload).toMatchObject({
      mention: { kind: 'issue', commentId: 5, author: 'dev', request: 'apply option 1 a1b2c3d4', source: 'checkbox', ignoredOptions: [3] },
    });
  });

  it('turns a ticked CI fix to write into the write-ci-fix command, not the actions job', async () => {
    const before = '<!-- lyzard:dashboard -->\n- [ ] Write this CI fix <!-- lyzard:action:ci-write:a1b2c3d4 -->';
    await dispatchJob(
      event('issue_comment', {
        action: 'edited',
        sender: dev,
        issue: { number: 7, pull_request: {} },
        comment: { id: 5, body: before.replace('[ ]', '[x]'), user: { login: 'lyzard[bot]' } },
        changes: { body: { from: before } },
      }),
      github,
      deps,
    );
    expect(queued()).toEqual(['pr.mention acme/app#7']);
    expect(deps.jobs.jobs[0]!.payload).toMatchObject({ mention: { kind: 'issue', commentId: 5, author: 'dev', request: 'write ci fix a1b2c3d4', source: 'checkbox' } });
  });

  it('turns a ticked option in a finding review comment into the command in its thread, for collaborators only', async () => {
    const body = (marks: string) =>
      [
        '**🔴 Critical · Who may read names**',
        `- [${marks[0]}] **Option 1** <!-- lyzard:action:option:a1b2c3d4:1 -->`,
        `- [${marks[1]}] **Option 2** <!-- lyzard:action:option:a1b2c3d4:2 -->`,
        // A marker of another finding in the same comment does not count.
        `- [${marks[2]}] **Other** <!-- lyzard:action:option:ffffffff:1 -->`,
        '<!-- lyzard:finding:a1b2c3d4 -->',
      ].join('\n');
    const edited = (sender: object, user = 'lyzard[bot]') =>
      event('pull_request_review_comment', {
        action: 'edited',
        sender,
        pull_request: { number: 7 },
        comment: { id: 900, body: body(' xx'), user: { login: user }, path: 'src/user.ts', line: 3, diff_hunk: '@@', in_reply_to_id: undefined },
        changes: { body: { from: body('   ') } },
      });
    await dispatchJob(edited({ login: 'reader', type: 'User' }), github, deps);
    await dispatchJob(edited(dev, 'someone'), github, deps);
    await dispatchJob(edited({ login: 'other[bot]', type: 'Bot' }), github, deps);
    expect(queued()).toEqual([]);

    await dispatchJob(edited(dev), github, deps);
    expect(queued()).toEqual(['pr.mention acme/app#7']);
    expect(deps.jobs.jobs[0]!.payload).toMatchObject({
      mention: { kind: 'review', commentId: 900, inReplyTo: null, path: 'src/user.ts', line: 3, request: 'apply option 2 a1b2c3d4', source: 'checkbox' },
    });
    expect((deps.jobs.jobs[0]!.payload as { mention: object }).mention).not.toHaveProperty('ignoredOptions');
  });

  it('queues an approved change of the finding whose review comment was ticked, and of no other', async () => {
    const body = (mark: string) =>
      ['<!-- lyzard:finding:a1b2c3d4 -->', `- [${mark}] Apply <!-- lyzard:action:apply:a1b2c3d4:0123456789ab -->`, `- [${mark}] Apply <!-- lyzard:action:apply:ffffffff:0123456789ab -->`].join('\n');
    const edited = (login: string) =>
      event('pull_request_review_comment', {
        action: 'edited',
        sender: { login, type: 'User' },
        pull_request: { number: 7 },
        comment: { id: 900, body: body('x'), user: { login: 'lyzard[bot]' }, path: 'package.json', line: 3, diff_hunk: '@@' },
        changes: { body: { from: body(' ') } },
      });
    await dispatchJob(edited('reader'), github, deps);
    expect(queued()).toEqual([]);
    await dispatchJob(edited('dev'), github, deps);
    expect(deps.jobs.jobs.map((job) => job.payload)).toMatchObject([
      { mention: { kind: 'review', commentId: 900, author: 'dev', request: 'apply change a1b2c3d4 0123456789ab', source: 'checkbox' } },
    ]);
  });

  it('after a merge, cleans up the branch and reconsiders the open pull requests for auto-merge', async () => {
    await dispatchJob(
      event('pull_request', {
        action: 'closed',
        pull_request: { number: 7, merged: true, head: { ref: 'feature', sha: 'a'.repeat(40), repo: { full_name: 'acme/app' } }, base: { ref: 'main' } },
      }),
      github,
      deps,
    );
    expect(queued()).toEqual(['repo.branch-cleanup acme/app#branches delete:feature', 'pr.merge acme/app#3 merge', 'pr.merge acme/app#4 merge']);
  });

  it('ignores events without an installation', async () => {
    const job = event('pull_request', { action: 'opened', pull_request: { number: 7 } });
    (job.payload as { payload: Record<string, unknown> }).payload.installation = null;
    await dispatchJob(job, github, deps);
    expect(queued()).toEqual([]);
  });

  it('rejects unknown types and invalid payloads as final failures', async () => {
    await expect(dispatchJob(leased('nope', {}), github, deps)).rejects.toThrow(InvalidJobError);
    const invalid = await dispatchJob(leased(JOB.review, { pr: { owner: 'acme' } }), github, deps).catch((error: unknown) => error);
    expect(invalid).toBeInstanceOf(InvalidJobError);
    expect(isTransient(invalid)).toBe(false);
  });

  it('runs a queued project review and saves its failure through the store', async () => {
    const report: ProjectReport = {
      id: '20261217120000000-abcdef',
      owner: 'acme',
      repo: 'app',
      branch: 'gone',
      sha: null,
      requestedBy: 'dev',
      language: 'en',
      status: 'queued',
      progress: null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
      coverage: null,
      result: null,
      usage: null,
      anchor: null,
    };
    deps.projects.add(report);
    gh.on('GET /repos/acme/app', () => ({ default_branch: 'main' }));
    await dispatchJob(leased(JOB.project, { installationId: 99, reportId: report.id }), github, deps);
    expect(await deps.projects.get(report.id)).toMatchObject({
      status: 'failed',
      error: 'GitHub could not find the branch or the repository (was it renamed or deleted?)',
    });

    // A finished report is not run again.
    const saves = deps.projects.saves;
    await dispatchJob(leased(JOB.project, { installationId: 99, reportId: report.id }), github, deps);
    expect(deps.projects.saves).toBe(saves);
  });
});

describe('isTransient', () => {
  const requestError = (status: number, message = 'boom') =>
    new RequestError(message, status, { request: { method: 'GET', url: 'https://api.github.com/x', headers: {} } });

  it('retries what failed on the other side, never bugs or refusals', () => {
    expect(isTransient(requestError(502))).toBe(true);
    expect(isTransient(requestError(429))).toBe(true);
    expect(isTransient(requestError(403, 'API rate limit exceeded'))).toBe(true);
    expect(isTransient(requestError(404))).toBe(false);
    expect(isTransient(new BackendError(503, 'http_503', 'down'))).toBe(true);
    expect(isTransient(new BackendError(400, 'invalid_request', 'bad'))).toBe(false);
    expect(isTransient(new Anthropic.InternalServerError(529, undefined, 'Overloaded', new Headers()))).toBe(true);
    expect(isTransient(new Anthropic.AuthenticationError(401, undefined, 'bad key', new Headers()))).toBe(false);
    expect(isTransient(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isTransient(new TypeError('fetch failed'))).toBe(true);
    expect(isTransient(new AggregateError([new Error('bug'), requestError(500)]))).toBe(true);
    expect(isTransient(new Error('bug'))).toBe(false);
  });
});
