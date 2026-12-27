import type { App } from 'octokit';
import type { RepoConfig } from '@/config/repo-config';
import type { Logger } from '@/core/logger';
import { type InstallationAccess, enabledRepositories } from '@/github/installations';
import { loadRepoConfig } from '@/github/repo-context';
import { type Octokit, type RepoRef, isStatus } from '@/github/types';

/** A merged pull request's branch, as the merge left it. */
export interface MergedBranch {
  /** The branch, in the repository itself (never a fork's). */
  headRef: string;
  /** The commit that was merged: a branch that moved on since keeps its new work. */
  headSha: string;
  /**
   * The branch it was merged into: open pull requests stacked on the branch move there before it
   * goes, and a branch that moved on is still deleted when everything on it is already there.
   */
  baseRef: string;
}

export type BranchCleanup = 'deleted' | 'gone' | 'default-branch' | 'moved' | 'open-pull-request' | 'protected';

/** How often a repository's merged branches are swept, at most. */
export const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Branches checked per sweep: each one costs a pull request lookup. */
const MAX_SWEEP_BRANCHES = 200;
/** Repositories swept per round across all installations. */
const MAX_SWEEP_REPOSITORIES = 300;

/**
 * Per-repository "at most once per interval" marks. The worker keeps them in the backend
 * (`/api/v2/bot/throttles`), so a restart or a second worker does not sweep again the same day.
 */
export interface ThrottleStore {
  /** Takes the mark when the last one is older than `intervalMs` (or there is none); false otherwise. */
  claim(key: string, intervalMs: number, now?: number): Promise<boolean>;
  /** Drops the mark, so the next claim succeeds. */
  release(key: string): Promise<void>;
}

/** Marks in this process only (tests and local runs). */
export class MemoryThrottleStore implements ThrottleStore {
  readonly marks = new Map<string, number>();

  async claim(key: string, intervalMs: number, now = Date.now()): Promise<boolean> {
    if (now - (this.marks.get(key) ?? -Infinity) < intervalMs) return false;
    this.marks.set(key, now);
    return true;
  }

  async release(key: string): Promise<void> {
    this.marks.delete(key);
  }
}

/**
 * Moves the open pull requests stacked on `headRef` to `baseRef`, then deletes `headRef`. A branch
 * already gone counts as deleted; GitHub refuses to delete protected branches.
 */
export async function retargetAndDelete(octokit: Octokit, repo: RepoRef, headRef: string, baseRef: string): Promise<'deleted' | 'gone' | 'protected'> {
  const dependents = await octokit.paginate(octokit.rest.pulls.list, { ...repo, state: 'open', base: headRef, per_page: 100 });
  for (const dependent of dependents) {
    await octokit.rest.pulls.update({ ...repo, pull_number: dependent.number, base: baseRef });
  }
  try {
    await octokit.rest.git.deleteRef({ ...repo, ref: `heads/${headRef}` });
    return 'deleted';
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (isStatus(error, 404, 422) && /does not exist|not found/i.test(message)) return 'gone';
    if (isStatus(error, 422) && /protected/i.test(message)) return 'protected';
    throw error;
  }
}

/** Whether every commit up to `sha` is already on `base`, so deleting a branch at `sha` loses nothing. */
async function containedIn(octokit: Octokit, repo: RepoRef, base: string, sha: string): Promise<boolean> {
  try {
    const { data } = await octokit.rest.repos.compareCommitsWithBasehead({ ...repo, basehead: `${base}...${sha}`, per_page: 1 });
    return data.status === 'behind' || data.status === 'identical';
  } catch (error) {
    if (isStatus(error, 404)) return false;
    throw error;
  }
}

/**
 * Deletes the branch of a merged pull request, unless it is the default branch, it holds commits
 * its base does not have (new work after the merge), or another open pull request still comes from it.
 * A branch that moved only by taking in merged work (a stacked pull request merged into it, then the
 * whole stack into its base) is deleted: everything on it is already in the base.
 */
export async function deleteMergedBranch(octokit: Octokit, repo: RepoRef, defaultBranch: string, branch: MergedBranch): Promise<BranchCleanup> {
  if (branch.headRef === defaultBranch) return 'default-branch';
  let tip: string;
  try {
    const { data } = await octokit.rest.git.getRef({ ...repo, ref: `heads/${branch.headRef}` });
    tip = data.object.sha;
  } catch (error) {
    if (isStatus(error, 404)) return 'gone';
    throw error;
  }
  if (tip !== branch.headSha && !(await containedIn(octokit, repo, branch.baseRef, tip))) return 'moved';
  const { data: details } = await octokit.rest.repos.getBranch({ ...repo, branch: branch.headRef });
  if (details.protected) return 'protected';
  const { data: open } = await octokit.rest.pulls.list({ ...repo, state: 'open', head: `${repo.owner}:${branch.headRef}`, per_page: 1 });
  if (open.length > 0) return 'open-pull-request';
  return retargetAndDelete(octokit, repo, branch.headRef, branch.baseRef);
}

/**
 * Deletes the branches whose pull request was merged and that hold nothing the merge did not take:
 * the ones merged before `cleanup.merged_branches` was turned on, while Lyzard was down, or into a
 * stacked branch that reached the base later. Returns how many went.
 */
export async function sweepMergedBranches(octokit: Octokit, repo: RepoRef, defaultBranch: string, log: Logger): Promise<number> {
  const branches: Array<{ name: string; sha: string }> = [];
  for await (const page of octokit.paginate.iterator(octokit.rest.repos.listBranches, { ...repo, protected: false, per_page: 100 })) {
    for (const branch of page.data) branches.push({ name: branch.name, sha: branch.commit.sha });
    if (branches.length >= MAX_SWEEP_BRANCHES) break;
  }
  let deleted = 0;
  for (const branch of branches.slice(0, MAX_SWEEP_BRANCHES)) {
    if (branch.name === defaultBranch) continue;
    try {
      const { data: pulls } = await octokit.rest.pulls.list({ ...repo, state: 'closed', head: `${repo.owner}:${branch.name}`, per_page: 20 });
      // The pull request that merged this exact commit, else the latest merged one: `deleteMergedBranch`
      // then keeps the branch unless its base already has every commit on it.
      const merged =
        pulls.find((pull) => pull.merged_at !== null && pull.head.sha === branch.sha) ?? pulls.find((pull) => pull.merged_at !== null);
      if (!merged) continue;
      const result = await deleteMergedBranch(octokit, repo, defaultBranch, { headRef: branch.name, headSha: merged.head.sha, baseRef: merged.base.ref });
      if (result === 'deleted') deleted += 1;
    } catch (error) {
      log.warn({ err: error, branch: branch.name }, 'could not clean up a merged branch');
    }
  }
  return deleted;
}

/**
 * Sweeps a repository's merged branches when `cleanup.merged_branches` is on in its default branch's
 * `.lyzard.yml`, at most once a day. Null when it did not run.
 */
export async function sweepRepository(
  octokit: Octokit,
  repo: RepoRef,
  defaultBranch: string,
  log: Logger,
  throttles: ThrottleStore,
  config?: RepoConfig,
  now = Date.now(),
): Promise<number | null> {
  const key = `${repo.owner}/${repo.repo}`.toLowerCase();
  const mark = `branch-sweep:${key}`;
  if (!(await throttles.claim(mark, SWEEP_INTERVAL_MS, now))) return null;
  let deleted: number;
  try {
    const settings = config ?? (await loadRepoConfig(octokit, repo, defaultBranch)).config;
    if (!settings.cleanup.merged_branches) {
      // Not swept: turning the option on later sweeps at once.
      await throttles.release(mark);
      return null;
    }
    deleted = await sweepMergedBranches(octokit, repo, defaultBranch, log);
  } catch (error) {
    await throttles.release(mark).catch(() => undefined);
    throw error;
  }
  log.info({ repo: key, deleted }, 'merged branches swept');
  return deleted;
}

/**
 * Sweeps every repository of the enabled installations that asks for it; logs and moves on when one fails. The backend
 * schedules it (the `sweep.branches` job, every six hours); each repository is swept once a day at most.
 */
export async function sweepAllRepositories(app: App, access: InstallationAccess, throttles: ThrottleStore, logger: Logger): Promise<void> {
  let checked = 0;
  for await (const { octokit, repository } of enabledRepositories(app, access, logger)) {
    if (checked >= MAX_SWEEP_REPOSITORIES) break;
    checked += 1;
    if (repository.archived) continue;
    try {
      await sweepRepository(octokit, { owner: repository.owner.login, repo: repository.name }, repository.default_branch, logger, throttles);
    } catch (error) {
      logger.warn({ err: error, repo: repository.full_name }, 'merged branch sweep failed');
    }
  }
}
