import type { App } from 'octokit';
import type { PrJobContext } from '@/app/deps';
import type { Logger } from '@/core/logger';
import { type InstallationAccess, enabledRepositories } from '@/github/installations';
import { hasWriteAccess } from '@/github/permissions';
import { type Octokit, type RepoRef, isStatus } from '@/github/types';
import { reviewPullRequest } from '@/jobs/review';

/** Adding this label to a pull request asks Lyzard for a review; Lyzard removes it when it starts. */
export const REVIEW_LABEL = {
  name: 'lyzard-review',
  color: '2da44e',
  description: 'Add this label to ask Lyzard for a review',
} as const;

/** Repositories checked for the review label when Lyzard starts. */
const MAX_LABEL_SWEEP = 500;

export type ReviewRequestSource = 'label' | 'check-run' | 'checkbox' | 'web';

export interface ReviewRequest {
  requestedBy: string;
  source: ReviewRequestSource;
}

/**
 * A review requested by hand: from GitHub's web UI (the review label, the "Review again" button on
 * the check run, the checkbox on the dashboard) or from Lyzard's own web app. Only collaborators
 * with write access can trigger one.
 */
export async function requestManualReview(context: PrJobContext, request: ReviewRequest): Promise<void> {
  const { octokit, pr, deps } = context;
  const log = deps.logger.child({ pr: `${pr.owner}/${pr.repo}#${pr.number}`, job: 'review-request', source: request.source });
  if (request.source === 'label') {
    await octokit.rest.issues
      .removeLabel({ owner: pr.owner, repo: pr.repo, issue_number: pr.number, name: REVIEW_LABEL.name })
      .catch((error: unknown) => {
        if (!isStatus(error, 404)) log.warn({ err: error }, 'could not remove the review label');
      });
  }
  if (!(await hasWriteAccess(octokit, pr, request.requestedBy))) {
    log.warn({ sender: request.requestedBy }, 'review requested without write access');
    return;
  }
  log.info({ sender: request.requestedBy }, 'review requested');
  await reviewPullRequest(context, 'manual');
}

/** Creates the review label in a repository when it is missing. Returns true when it created it. */
export async function ensureReviewLabel(octokit: Octokit, repo: RepoRef): Promise<boolean> {
  try {
    await octokit.rest.issues.getLabel({ owner: repo.owner, repo: repo.repo, name: REVIEW_LABEL.name });
    return false;
  } catch (error) {
    if (!isStatus(error, 404)) throw error;
  }
  try {
    await octokit.rest.issues.createLabel({ owner: repo.owner, repo: repo.repo, ...REVIEW_LABEL });
    return true;
  } catch (error) {
    // 422: someone created it in the meantime.
    if (isStatus(error, 422)) return false;
    throw error;
  }
}

/** Makes sure every repository of the enabled installations has the review label (at startup and after an approval). */
export async function ensureReviewLabels(app: App, access: InstallationAccess, logger: Logger): Promise<void> {
  let checked = 0;
  let created = 0;
  for await (const { octokit, repository } of enabledRepositories(app, access, logger)) {
    if (checked >= MAX_LABEL_SWEEP) break;
    checked += 1;
    if (repository.archived) continue;
    try {
      if (await ensureReviewLabel(octokit, { owner: repository.owner.login, repo: repository.name })) created += 1;
    } catch (error) {
      logger.warn({ err: error, repo: repository.full_name }, 'could not create the review label');
    }
  }
  logger.info({ repositories: checked, created }, 'review label checked');
}
