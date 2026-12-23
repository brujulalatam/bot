import type { App } from 'octokit';
import type { AppDeps } from '@/app/deps';
import { extractMention } from '@/chat/commands';
import { type PickedOption, newlyCheckedActionIds, parseActionId, pickedOptions } from '@/dashboard/actions';
import { DASHBOARD_MARKER } from '@/dashboard/render';
import { CHECK_NAME, REVIEW_AGAIN_ACTION } from '@/github/checks';
import { hasWriteAccess } from '@/github/permissions';
import { loadRepoConfig } from '@/github/repo-context';
import { type Octokit, type PrRef, prKey } from '@/github/types';
import { actionsJob, branchCleanupJob, ciJob, mentionJob, mergeJob, reviewJob, reviewRequestJob } from '@/jobs/catalog';
import type { Mention } from '@/jobs/mention';
import { REVIEW_LABEL, type ReviewRequest, ensureReviewLabel } from '@/jobs/request';
import { FINDING_MARKER } from '@/review/inline';

/** Open pull requests reconsidered for an automatic merge after another one merges. */
const MAX_MERGE_FOLLOW_UPS = 30;

interface Sender {
  login: string;
  type?: string;
}

type Webhooks = NonNullable<App['webhooks']>;

const isBot = (sender: Sender | null | undefined): boolean => !sender || sender.type === 'Bot' || sender.login.endsWith('[bot]');

/** A ticked option, as the `apply option` command it stands for: both run the same way. */
function optionMention(pick: PickedOption, author: string, where: Pick<Mention, 'kind' | 'commentId' | 'path' | 'line' | 'diffHunk' | 'inReplyTo'>): Mention {
  return {
    ...where,
    author,
    request: `apply option ${pick.option} ${pick.findingId}`,
    source: 'checkbox',
    ...(pick.ignored.length > 0 ? { ignoredOptions: pick.ignored } : {}),
  };
}

/** Ticked "apply this change" boxes, as the commands they stand for; with `findingId`, only that finding's. */
function applyRequests(ids: string[], findingId?: string): string[] {
  return ids.flatMap((id) => {
    const action = parseActionId(id);
    if (action?.kind !== 'apply' || (findingId !== undefined && action.findingId !== findingId)) return [];
    return [`apply change ${action.findingId} ${action.digest}`];
  });
}

/** Open pull requests whose head is `sha`, in one request instead of listing every open pull request. */
async function pullRequestsForSha(octokit: Octokit, owner: string, repo: string, sha: string): Promise<number[]> {
  const { data: pulls } = await octokit.rest.repos.listPullRequestsAssociatedWithCommit({ owner, repo, commit_sha: sha, per_page: 100 });
  const associated = pulls.filter((pull) => pull.state === 'open' && pull.head.sha === sha).map((pull) => pull.number);
  if (associated.length > 0) return associated;
  // Pull requests from forks are not always associated with the commit in the base repository.
  const open = await octokit.paginate(octokit.rest.pulls.list, { owner, repo, state: 'open', per_page: 100 });
  return open.filter((pull) => pull.head.sha === sha).map((pull) => pull.number);
}

/**
 * Routes GitHub events into jobs. The backend receives the webhooks and hands each delivery to the
 * worker as a `github.event` job, which is replayed here through octokit's `webhooks.receive` (no
 * signature check: the backend verified it). Handlers queue the per-PR work on the backend
 * (`deps.jobs`), so it runs one job at a time per pull request, in order, on any worker.
 */
export function registerHandlers(webhooks: Webhooks, deps: AppDeps): void {
  // Automatic merges (`merge.auto`) are tried after anything that can make a pull request ready:
  // a review, a passing check, a removed label, another merge. Jobs of one pull request run in order,
  // so an attempt scheduled with a review runs after it.
  const scheduleMerge = (installationId: number, pr: PrRef): Promise<void> => deps.jobs.enqueue(mergeJob(installationId, pr));
  const requestReview = async (installationId: number, pr: PrRef, request: ReviewRequest): Promise<void> => {
    await deps.jobs.enqueue(reviewRequestJob(installationId, pr, request));
    await scheduleMerge(installationId, pr);
  };
  const installationOf = (payload: { installation?: { id: number } | null }, event: string): number | null => {
    const id = payload.installation?.id ?? null;
    if (id === null) deps.logger.warn({ event }, 'event without an installation; ignoring it');
    return id;
  };

  webhooks.on(
    ['pull_request.opened', 'pull_request.reopened', 'pull_request.synchronize', 'pull_request.ready_for_review'],
    async ({ payload }) => {
      const installationId = installationOf(payload, 'pull_request');
      if (installationId === null) return;
      const pr = { owner: payload.repository.owner.login, repo: payload.repository.name, number: payload.pull_request.number };
      await deps.jobs.enqueue(reviewJob(installationId, pr));
      await scheduleMerge(installationId, pr);
    },
  );

  // Removing the hold label (or any other) may make a pull request ready to merge.
  webhooks.on('pull_request.unlabeled', async ({ payload }) => {
    if (isBot(payload.sender)) return;
    const installationId = installationOf(payload, 'pull_request.unlabeled');
    if (installationId === null) return;
    await scheduleMerge(installationId, { owner: payload.repository.owner.login, repo: payload.repository.name, number: payload.pull_request.number });
  });

  // After a merge, the other open pull requests may be ready too (stacked ones just got a new base).
  webhooks.on('pull_request.closed', async ({ octokit, payload }) => {
    if (!payload.pull_request.merged) return;
    const installationId = installationOf(payload, 'pull_request.closed');
    if (installationId === null) return;
    const owner = payload.repository.owner.login;
    const repo = payload.repository.name;
    const defaultBranch = payload.repository.default_branch;
    const { config } = await loadRepoConfig(octokit, { owner, repo }, defaultBranch);

    // `cleanup.merged_branches`: delete the branch of a pull request merged by hand too (Lyzard's own
    // merges delete it already), then catch up on branches merged before, once a day at most.
    const head = payload.pull_request.head;
    if (config.cleanup.merged_branches && head.repo?.full_name === payload.repository.full_name) {
      const branch = { headRef: head.ref, headSha: head.sha, baseRef: payload.pull_request.base.ref };
      await deps.jobs.enqueue(branchCleanupJob(installationId, { owner, repo }, defaultBranch, branch));
    }

    if (!config.merge.auto) return;
    const { data: pulls } = await octokit.rest.pulls.list({ owner, repo, state: 'open', per_page: MAX_MERGE_FOLLOW_UPS });
    for (const pull of pulls) await scheduleMerge(installationId, { owner, repo, number: pull.number });
  });

  // The review label, added from the pull request's sidebar.
  webhooks.on('pull_request.labeled', async ({ payload }) => {
    if (payload.label?.name !== REVIEW_LABEL.name || isBot(payload.sender)) return;
    const installationId = installationOf(payload, 'pull_request.labeled');
    if (installationId === null) return;
    const pr = { owner: payload.repository.owner.login, repo: payload.repository.name, number: payload.pull_request.number };
    await requestReview(installationId, pr, { requestedBy: payload.sender.login, source: 'label' });
  });

  // "Review again" on the check run page, or its "Re-run" link. GitHub only sends these to the app
  // that created the check run.
  const reviewFromCheckRun = async (
    octokit: Octokit,
    installationId: number,
    owner: string,
    repo: string,
    run: { name: string; head_sha: string; pull_requests: Array<{ number: number }> },
    sender: Sender,
  ): Promise<void> => {
    if (run.name !== CHECK_NAME || isBot(sender)) return;
    let numbers = run.pull_requests.map((pull) => pull.number);
    if (numbers.length === 0) numbers = await pullRequestsForSha(octokit, owner, repo, run.head_sha);
    for (const number of numbers) await requestReview(installationId, { owner, repo, number }, { requestedBy: sender.login, source: 'check-run' });
  };
  webhooks.on('check_run.requested_action', async ({ octokit, payload }) => {
    if (payload.requested_action?.identifier !== REVIEW_AGAIN_ACTION) return;
    const installationId = installationOf(payload, 'check_run.requested_action');
    if (installationId === null) return;
    await reviewFromCheckRun(octokit, installationId, payload.repository.owner.login, payload.repository.name, payload.check_run, payload.sender);
  });
  webhooks.on('check_run.rerequested', async ({ octokit, payload }) => {
    const installationId = installationOf(payload, 'check_run.rerequested');
    if (installationId === null) return;
    await reviewFromCheckRun(octokit, installationId, payload.repository.owner.login, payload.repository.name, payload.check_run, payload.sender);
  });

  // New installations and repositories get the review label right away.
  const labelRepositories = async (octokit: Octokit, repositories: Array<{ full_name: string }>): Promise<void> => {
    for (const repository of repositories) {
      const [owner, repo] = repository.full_name.split('/') as [string, string];
      await ensureReviewLabel(octokit, { owner, repo }).catch((error: unknown) =>
        deps.logger.warn({ err: error, repo: repository.full_name }, 'could not create the review label'),
      );
    }
  };
  webhooks.on('installation.created', async ({ octokit, payload }) => {
    await labelRepositories(octokit, payload.repositories ?? []);
  });
  webhooks.on('installation_repositories.added', async ({ octokit, payload }) => {
    await labelRepositories(octokit, payload.repositories_added);
  });

  webhooks.on('issue_comment.created', async ({ payload }) => {
    if (!payload.issue.pull_request || isBot(payload.sender)) return;
    const request = extractMention(payload.comment.body, deps.mentionNames);
    if (request === null) return;
    const installationId = installationOf(payload, 'issue_comment.created');
    if (installationId === null) return;
    const pr = { owner: payload.repository.owner.login, repo: payload.repository.name, number: payload.issue.number };
    await deps.jobs.enqueue(
      mentionJob(installationId, pr, {
        kind: 'issue',
        commentId: payload.comment.id,
        author: payload.sender.login,
        request,
      }),
    );
  });

  webhooks.on('pull_request_review_comment.created', async ({ payload }) => {
    if (isBot(payload.sender)) return;
    const request = extractMention(payload.comment.body, deps.mentionNames);
    if (request === null) return;
    const installationId = installationOf(payload, 'pull_request_review_comment.created');
    if (installationId === null) return;
    const pr = { owner: payload.repository.owner.login, repo: payload.repository.name, number: payload.pull_request.number };
    await deps.jobs.enqueue(
      mentionJob(installationId, pr, {
        kind: 'review',
        commentId: payload.comment.id,
        author: payload.sender.login,
        request,
        path: payload.comment.path,
        line: payload.comment.line ?? null,
        diffHunk: payload.comment.diff_hunk,
        inReplyTo: payload.comment.in_reply_to_id ?? null,
      }),
    );
  });

  // Ticking a checkbox edits Lyzard's dashboard comment.
  webhooks.on('issue_comment.edited', async ({ octokit, payload }) => {
    if (!payload.issue.pull_request || isBot(payload.sender)) return;
    if (payload.comment.user?.login !== deps.botLogin || !payload.comment.body.includes(DASHBOARD_MARKER)) return;
    const ids = newlyCheckedActionIds(payload.changes.body?.from ?? '', payload.comment.body);
    if (ids.length === 0) return;
    const installationId = installationOf(payload, 'issue_comment.edited');
    if (installationId === null) return;
    const pr = { owner: payload.repository.owner.login, repo: payload.repository.name, number: payload.issue.number };
    if (!(await hasWriteAccess(octokit, pr, payload.sender.login))) {
      deps.logger.warn({ pr: prKey(pr), sender: payload.sender.login }, 'checkbox ticked without write access');
      return;
    }
    // Options of findings that need a person run as the `apply option` command, one per finding.
    for (const pick of pickedOptions(ids)) {
      await deps.jobs.enqueue(mentionJob(installationId, pr, optionMention(pick, payload.sender.login, { kind: 'issue', commentId: payload.comment.id })));
    }
    // A CI fix to write runs as a chat request (`write ci fix <group>`), which reads and pushes like one; the
    // release of a dependency runs as its command too, since it answers with a comment.
    for (const id of ids) {
      const action = parseActionId(id);
      if (action?.kind !== 'ci-write' && action?.kind !== 'ci-release') continue;
      const command = action.kind === 'ci-write' ? 'write ci fix' : 'release dependency';
      const where = { kind: 'issue' as const, commentId: payload.comment.id };
      await deps.jobs.enqueue(mentionJob(installationId, pr, { ...where, author: payload.sender.login, request: `${command} ${action.groupId}`, source: 'checkbox' }));
    }
    for (const request of applyRequests(ids)) {
      const where = { kind: 'issue' as const, commentId: payload.comment.id };
      await deps.jobs.enqueue(mentionJob(installationId, pr, { ...where, author: payload.sender.login, request, source: 'checkbox' }));
    }
    const asMention = new Set(['option', 'apply', 'ci-write', 'ci-release']);
    const others = ids.filter((id) => id !== 'review' && !asMention.has(parseActionId(id)?.kind ?? ''));
    if (others.length > 0) await deps.jobs.enqueue(actionsJob(installationId, pr, others, payload.sender.login));
    if (ids.includes('review')) await requestReview(installationId, pr, { requestedBy: payload.sender.login, source: 'checkbox' });
  });

  // Ticking an option of a finding that needs a person, in the finding's own review comment.
  webhooks.on('pull_request_review_comment.edited', async ({ octokit, payload }) => {
    if (isBot(payload.sender) || payload.comment.user?.login !== deps.botLogin) return;
    const findingId = FINDING_MARKER.exec(payload.comment.body)?.[1];
    if (!findingId) return;
    // Only the options and the prepared change of this comment's own finding count.
    const ids = newlyCheckedActionIds(payload.changes.body?.from ?? '', payload.comment.body);
    const picks = pickedOptions(ids).filter((pick) => pick.findingId === findingId);
    const applies = applyRequests(ids, findingId);
    if (picks.length === 0 && applies.length === 0) return;
    const installationId = installationOf(payload, 'pull_request_review_comment.edited');
    if (installationId === null) return;
    const pr = { owner: payload.repository.owner.login, repo: payload.repository.name, number: payload.pull_request.number };
    if (!(await hasWriteAccess(octokit, pr, payload.sender.login))) {
      deps.logger.warn({ pr: prKey(pr), sender: payload.sender.login }, 'option ticked without write access');
      return;
    }
    const where = {
      kind: 'review' as const,
      commentId: payload.comment.id,
      path: payload.comment.path,
      line: payload.comment.line ?? null,
      diffHunk: payload.comment.diff_hunk,
      inReplyTo: payload.comment.in_reply_to_id ?? null,
    };
    for (const pick of picks) await deps.jobs.enqueue(mentionJob(installationId, pr, optionMention(pick, payload.sender.login, where)));
    for (const request of applies) {
      await deps.jobs.enqueue(mentionJob(installationId, pr, { ...where, author: payload.sender.login, request, source: 'checkbox' }));
    }
  });

  webhooks.on('workflow_run.completed', async ({ octokit, payload }) => {
    const run = payload.workflow_run;
    const failed = ['failure', 'timed_out', 'startup_failure'].includes(run.conclusion ?? '');
    const passed = run.conclusion === 'success';
    if (!failed && !passed) return;
    const installationId = installationOf(payload, 'workflow_run.completed');
    if (installationId === null) return;
    const owner = payload.repository.owner.login;
    const repo = payload.repository.name;
    let numbers = (run.pull_requests ?? []).flatMap((pull) => (pull ? [pull.number] : []));
    // A push to the default branch of this repository has no pull request to look up.
    const onDefaultBranch =
      run.head_branch === payload.repository.default_branch && run.head_repository?.full_name === payload.repository.full_name;
    if (numbers.length === 0 && !onDefaultBranch) numbers = await pullRequestsForSha(octokit, owner, repo, run.head_sha);
    for (const number of numbers) {
      const pr = { owner, repo, number };
      await deps.jobs.enqueue(passed ? mergeJob(installationId, pr) : ciJob(installationId, pr));
    }
  });

  // Other CI providers (CircleCI, Buildkite, Vercel…) report through check runs.
  webhooks.on('check_run.completed', async ({ octokit, payload }) => {
    const run = payload.check_run;
    const slug = run.app?.slug;
    // GitHub Actions results arrive as `workflow_run` above.
    if (slug === 'github-actions') return;
    const failed = ['failure', 'timed_out'].includes(run.conclusion ?? '') && slug !== deps.appSlug;
    const passed = run.conclusion === 'success';
    if (!failed && !passed) return;
    const installationId = installationOf(payload, 'check_run.completed');
    if (installationId === null) return;
    const owner = payload.repository.owner.login;
    const repo = payload.repository.name;
    let numbers = run.pull_requests.map((pull) => pull.number);
    if (numbers.length === 0) numbers = await pullRequestsForSha(octokit, owner, repo, run.head_sha);
    for (const number of numbers) {
      const pr = { owner, repo, number };
      await deps.jobs.enqueue(passed ? mergeJob(installationId, pr) : ciJob(installationId, pr));
    }
  });
}
