import { type PrJobContext, dashboardContext } from '@/app/deps';
import type { RepoConfig } from '@/config/repo-config';
import { truncate } from '@/core/text';
import { loadDashboard } from '@/dashboard/store';
import { retargetAndDelete } from '@/jobs/branches';
import { hasWriteAccess } from '@/github/permissions';
import { loadRepoConfig } from '@/github/repo-context';
import { type Octokit, type PrRef, type PullRequestInfo, fetchPullRequest, isStatus, prKey } from '@/github/types';
import { messagesFor } from '@/i18n/messages';

/** What an automatic merge attempt did, for logs and tests. */
export type MergeOutcome =
  | 'disabled'
  | 'closed'
  | 'held'
  | 'not-eligible'
  | 'not-reviewed'
  | 'findings'
  | 'checks-pending'
  | 'checks-failed'
  | 'not-mergeable'
  | 'failed'
  | 'merged';

export interface MergeOptions {
  /** Pause between polls of GitHub's mergeability, which it computes in the background. */
  wait?: (ms: number) => Promise<void>;
}

/** Check conclusions that let a pull request through. */
const PASSING = new Set(['success', 'neutral', 'skipped']);

/** Merge states that are ready: `has_hooks` is clean with pre-receive hooks. */
export const READY_STATES = new Set(['clean', 'has_hooks']);

/** Merge states worth telling the author about, once per head commit. */
const REPORTED_STATES = new Set(['dirty', 'blocked', 'behind']);

/**
 * How long a reason given for a head commit counts as given. The marks live in the backend
 * (`merge-notice:owner/repo#n@sha:reason`), so retries, restarts and other workers stay quiet.
 */
const NOTICE_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;

const defaultWait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type CheckVerdict = 'passed' | 'pending' | 'failed';

/** Every check run and commit status on the commit, with GitHub Actions suites that have not started any job yet. */
export async function checksVerdict(octokit: Octokit, pr: PrRef, sha: string): Promise<CheckVerdict> {
  const runs = await octokit.paginate(octokit.rest.checks.listForRef, {
    owner: pr.owner,
    repo: pr.repo,
    ref: sha,
    filter: 'latest',
    per_page: 100,
  });
  if (runs.some((run) => run.status !== 'completed')) return 'pending';
  if (runs.some((run) => !PASSING.has(run.conclusion ?? ''))) return 'failed';

  // A workflow run gets its suite before its first job: without this, a merge could beat CI to it.
  const suites = await octokit.paginate(octokit.rest.checks.listSuitesForRef, {
    owner: pr.owner,
    repo: pr.repo,
    ref: sha,
    per_page: 100,
  });
  if (suites.some((suite) => suite.app?.slug === 'github-actions' && suite.status !== 'completed')) return 'pending';

  const { data: status } = await octokit.rest.repos.getCombinedStatusForRef({ owner: pr.owner, repo: pr.repo, ref: sha });
  if (status.total_count === 0 || status.state === 'success') return 'passed';
  return status.state === 'pending' ? 'pending' : 'failed';
}

/** GitHub's merge state, polled while it is still computing it. */
export async function mergeState(octokit: Octokit, pr: PrRef, wait: (ms: number) => Promise<void>): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    const { data } = await octokit.rest.pulls.get({ owner: pr.owner, repo: pr.repo, pull_number: pr.number });
    if (data.mergeable !== null || attempt >= 3) return data.mergeable === false ? 'dirty' : data.mergeable_state;
    await wait(3000);
  }
}

/**
 * Deletes the merged branch. Open pull requests based on it move to its base first: deleting the
 * branch through the API would close them.
 */
async function deleteBranch(octokit: Octokit, info: PullRequestInfo): Promise<boolean> {
  // Gone already counts: the repository may delete merged branches itself.
  const result = await retargetAndDelete(octokit, { owner: info.ref.owner, repo: info.ref.repo }, info.headRef, info.baseRef);
  return result !== 'protected';
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return truncate(message.replace(/\s+/g, ' ').replace(/ - https:\/\/docs\.github\.com\S*/, ''), 200);
}

/**
 * Merges a pull request whose head commit Lyzard reviewed without anything that holds it back
 * (open findings of a `merge.hold_on` severity) and whose checks all passed, then
 * deletes its branch. Opt-in per repository with `merge.auto`, read from the default branch.
 */
export async function autoMerge(context: PrJobContext, options: MergeOptions = {}): Promise<MergeOutcome> {
  const { octokit, pr, deps } = context;
  const log = deps.logger.child({ pr: `${pr.owner}/${pr.repo}#${pr.number}`, job: 'merge' });
  const info = await fetchPullRequest(octokit, pr);
  if (info.state !== 'open') return 'closed';

  const { config } = await loadRepoConfig(octokit, pr, info.defaultBranch);
  const settings: RepoConfig['merge'] = config.merge;
  if (!settings.auto) return 'disabled';
  const outcome = (result: MergeOutcome, detail?: Record<string, unknown>): MergeOutcome => {
    log.info({ outcome: result, sha: info.headSha, ...detail }, 'auto-merge');
    return result;
  };

  if (info.draft || info.labels.includes(settings.hold_label)) return outcome('held');
  // Never merge code from forks or from people who could not merge it themselves.
  if (!info.sameRepo || !(await hasWriteAccess(octokit, pr, info.author))) return outcome('not-eligible');

  const { state } = await loadDashboard(dashboardContext(context));
  const review = state.review;
  if (state.paused) return outcome('held');
  if (!review || review.sha !== info.headSha || review.error !== null || state.reviewingSha !== null) {
    return outcome('not-reviewed');
  }
  const holding = review.findings.filter((finding) => finding.status === 'open' && settings.hold_on.includes(finding.severity));
  // Only `merge.hold_on` decides: the verdict asks for changes on any major finding, so it would keep the option from relaxing.
  if (holding.length > 0) return outcome('findings', { holding: holding.length, verdict: review.verdict });

  const checks = await checksVerdict(octokit, pr, info.headSha);
  if (checks !== 'passed') return outcome(checks === 'pending' ? 'checks-pending' : 'checks-failed');

  const m = messagesFor(config.language);
  const notifyOnce = async (reason: string, body: string): Promise<void> => {
    const key = `merge-notice:${prKey(pr)}@${info.headSha}:${reason}`;
    if (!(await deps.throttles.claim(key, NOTICE_INTERVAL_MS))) return;
    try {
      await octokit.rest.issues.createComment({ owner: pr.owner, repo: pr.repo, issue_number: pr.number, body });
    } catch (error) {
      // Not posted: a retry may say it.
      await deps.throttles.release(key).catch(() => undefined);
      throw error;
    }
  };

  const ready = await mergeState(octokit, pr, options.wait ?? defaultWait);
  if (!READY_STATES.has(ready)) {
    if (REPORTED_STATES.has(ready)) {
      await notifyOnce(ready, m.autoMerge.notMerged(m.autoMerge.reasons[ready as 'dirty' | 'blocked' | 'behind']));
    }
    return outcome('not-mergeable', { mergeState: ready });
  }

  try {
    // `sha` makes GitHub refuse the merge if anything was pushed after the review.
    await octokit.rest.pulls.merge({
      owner: pr.owner,
      repo: pr.repo,
      pull_number: pr.number,
      sha: info.headSha,
      merge_method: settings.method,
    });
  } catch (error) {
    if (!isStatus(error, 403, 405, 409, 422)) throw error;
    // 409: a new commit arrived; its own review and checks will try again.
    if (!isStatus(error, 409)) {
      await notifyOnce('refused', m.autoMerge.notMerged(m.autoMerge.reasons.refused(errorMessage(error))));
    }
    return outcome('failed', { err: errorMessage(error) });
  }

  let deleted = false;
  if (settings.delete_branch && info.headRef !== info.defaultBranch) {
    try {
      deleted = await deleteBranch(octokit, info);
    } catch (error) {
      log.warn({ err: error, branch: info.headRef }, 'merged, but could not delete the branch');
    }
  }
  await octokit.rest.issues.createComment({
    owner: pr.owner,
    repo: pr.repo,
    issue_number: pr.number,
    body: m.autoMerge.merged(info.headSha.slice(0, 7), deleted ? info.headRef : null),
  });
  return outcome('merged', { method: settings.method, branchDeleted: deleted });
}
