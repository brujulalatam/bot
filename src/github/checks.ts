import { truncate } from '@/core/text';
import type { Octokit, RepoRef } from '@/github/types';

export const CHECK_NAME = 'Lyzard';

/** Identifier of the "Review again" button on Lyzard's check run (GitHub sends it back in `requested_action`). */
export const REVIEW_AGAIN_ACTION = 'lyzard-review';

/** A button on the check run page. GitHub limits: label 20, description 40, identifier 20 characters. */
export interface CheckRunAction {
  label: string;
  description: string;
  identifier: string;
}

export async function startCheckRun(octokit: Octokit, repo: RepoRef, headSha: string): Promise<number> {
  const { data } = await octokit.rest.checks.create({
    owner: repo.owner,
    repo: repo.repo,
    name: CHECK_NAME,
    head_sha: headSha,
    status: 'in_progress',
    started_at: new Date().toISOString(),
  });
  return Number(data.id);
}

export type CheckConclusion = 'success' | 'failure' | 'neutral' | 'skipped';

export async function completeCheckRun(
  octokit: Octokit,
  repo: RepoRef,
  checkRunId: number,
  conclusion: CheckConclusion,
  title: string,
  summary: string,
  actions: CheckRunAction[] = [],
): Promise<void> {
  await octokit.rest.checks.update({
    owner: repo.owner,
    repo: repo.repo,
    check_run_id: checkRunId,
    status: 'completed',
    conclusion,
    completed_at: new Date().toISOString(),
    output: { title: truncate(title, 200), summary: truncate(summary, 60_000) },
    actions: actions.map((action) => ({
      label: truncate(action.label, 20, '…'),
      description: truncate(action.description, 40, '…'),
      identifier: action.identifier.slice(0, 20),
    })),
  });
}
