import { type PrJobContext, dashboardContext, renderOptions, repositoryScope } from '@/app/deps';
import { collectFailures, pathsInLog } from '@/ci/collect';
import { type CiInput, runCiAnalysis } from '@/ci/engine';
import { routePreferences } from '@/config/repo-config';
import { redactSecrets } from '@/core/text';
import { actionId } from '@/dashboard/actions';
import type { CiGroupState, DashboardState } from '@/dashboard/state';
import { type DashboardHandle, loadDashboard, saveDashboard } from '@/dashboard/store';
import { editsToChanges } from '@/fixes/changes';
import { CommitError, commitChanges } from '@/github/commit';
import { getFileText, looksBinary } from '@/github/files';
import { loadRepoContext } from '@/github/repo-context';
import { type PullRequestInfo, fetchPullRequest } from '@/github/types';
import { describeLlmError } from '@/llm/client';
import { prepareDiffContext } from '@/review/context';
import { collectSourceFiles } from '@/jobs/review';
import { findDependencyRelease } from '@/jobs/release';
import { pruneActions } from '@/jobs/prune';
import { createSensitivityCheck, diffStats } from '@/routing/signals';

export type CiOutcome = 'disabled' | 'no-failures' | 'unchanged' | 'analyzed' | 'failed';

export interface CiOptions {
  /** Analyze even if CI analysis is off or the same failures were analyzed already. */
  force: boolean;
  /** Push the fix for the first code failure even if autofix is off. */
  applyFix: boolean;
}

const DIFF_BUDGET = 200_000;
const MAX_EXTRA_FILES = 6;
const MAX_EXTRA_FILE_CHARS = 120_000;

/** Pushes the edits of a code-caused CI failure group and records the outcome on the dashboard. */
export async function applyCiGroupFix(
  context: PrJobContext,
  info: PullRequestInfo,
  state: DashboardState,
  group: CiGroupState,
): Promise<void> {
  const id = actionId({ kind: 'ci-fix', groupId: group.id });
  if (!info.sameRepo) {
    state.actions[id] = { state: 'failed', message: 'the pull request comes from a fork', commitSha: null };
    return;
  }
  try {
    const commit = await commitChanges(
      context.octokit,
      context.pr,
      info.headRef,
      editsToChanges(group.edits),
      `${redactSecrets(group.commitMessage ?? `Fix CI: ${group.title}`)}\n\nApplied by Lyzard.`,
    );
    state.actions[id] = { state: 'done', message: '', commitSha: commit.sha };
  } catch (error) {
    const message = error instanceof CommitError ? error.message : 'unexpected error while committing';
    state.actions[id] = { state: 'failed', message, commitSha: null };
    if (!(error instanceof CommitError)) context.deps.logger.error({ err: error }, 'CI fix commit failed');
  }
}

export async function analyzeCiFailures(context: PrJobContext, options: CiOptions): Promise<CiOutcome> {
  const { octokit, pr, deps } = context;
  const log = deps.logger.child({ pr: `${pr.owner}/${pr.repo}#${pr.number}`, job: 'ci' });
  const info = await fetchPullRequest(octokit, pr);
  if (info.state !== 'open') return 'disabled';

  const { config } = await loadRepoContext(octokit, pr, info.defaultBranch);
  if (!config.ci.enabled && !options.force) return 'disabled';

  const dashboard = dashboardContext(context);
  const render = renderOptions(context, config, info.headSha);
  const handle: DashboardHandle = await loadDashboard(dashboard);
  if (handle.state.paused && !options.force) return 'disabled';

  const failures = await collectFailures(octokit, pr, info.headSha, deps.appSlug);
  if (failures.length === 0) return 'no-failures';

  const keys = failures.map((failure) => failure.key).sort();
  const previous = handle.state.ci;
  const autofixAttempts = Math.max(handle.state.ciAutofixAttempts ?? 0, previous?.autofixAttempts ?? 0);
  if (!options.force && previous?.sha === info.headSha && previous.error === null && previous.analyzedKeys.join() === keys.join()) {
    return 'unchanged';
  }

  try {
    const files = await collectSourceFiles(octokit, info, config);
    const diff = prepareDiffContext(files, DIFF_BUDGET);
    const extraFiles = new Map<string, string>();
    const mentioned = failures.flatMap((failure) => pathsInLog(failure.log, pr.repo));
    for (const path of [...new Set(mentioned)]) {
      if (extraFiles.size >= MAX_EXTRA_FILES) break;
      if (diff.contents.has(path)) continue;
      const content = await getFileText(octokit, pr, path, info.headSha);
      if (content !== null && content.length <= MAX_EXTRA_FILE_CHARS && !looksBinary(content)) extraFiles.set(path, content);
    }

    const input: CiInput = { title: info.title, description: info.body, failures, diff, extraFiles, language: config.language };
    // The fix is pushed without a human in the loop when autofix applies, or on `fix ci`.
    const writesCode =
      info.sameRepo &&
      (options.applyFix || (config.ci.autofix && autofixAttempts < config.ci.max_autofix_attempts));
    const stats = diffStats(files, createSensitivityCheck(config.routing.sensitive_paths));
    const logChars = failures.reduce((sum, failure) => sum + failure.log.length, 0);
    const {
      result: { groups },
      usage,
    } = await deps.router.run(
      repositoryScope(context),
      {
        task: 'ci',
        files: stats.files,
        codeFiles: stats.codeFiles,
        changedLines: stats.changedLines,
        sensitiveFiles: stats.sensitiveFiles,
        contextChars: Math.min(stats.chars, DIFF_BUDGET) + logChars,
        writesCode,
        failures: failures.length,
      },
      routePreferences(config, 'ci'),
      {
        attempt: (choice) => runCiAnalysis(deps.llm, input, choice),
        usageOf: (analysis) => analysis.usage,
        check: (analysis) =>
          writesCode && analysis.invalidFixes > 0 ? `${analysis.invalidFixes} proposed fix(es) did not apply to the code` : null,
      },
    );
    // A version nobody released yet is found by code, not by the model, and offered instead of its edits.
    const manifests = files.map((file) => file.path).filter((path) => /(^|\/)package\.json$/.test(path));
    for (const group of groups) {
      const own = failures.filter((failure) => group.jobs.includes(failure.name));
      const release = await findDependencyRelease(context, info, own, manifests);
      if (release) Object.assign(group, { release, edits: [], commitMessage: null });
    }
    handle.state.ci = {
      sha: info.headSha,
      at: new Date().toISOString(),
      analyzedKeys: keys,
      groups,
      autofixAttempts,
      usage,
      error: null,
    };
    pruneActions(handle.state);

    const fixable = groups.find((group) => group.category === 'code' && group.edits.length > 0);
    const autofixAllowed = config.ci.autofix && handle.state.ci.autofixAttempts < config.ci.max_autofix_attempts;
    if (fixable && (options.applyFix || autofixAllowed)) {
      handle.state.actions[actionId({ kind: 'ci-fix', groupId: fixable.id })] = { state: 'running', message: '', commitSha: null };
      await saveDashboard(dashboard, handle, render);
      await applyCiGroupFix(context, info, handle.state, fixable);
      handle.state.ci.autofixAttempts += 1;
      handle.state.ciAutofixAttempts = handle.state.ci.autofixAttempts;
    }
    await saveDashboard(dashboard, handle, render);
    log.info({ failures: failures.length, groups: groups.length }, 'CI analysis posted');
    return 'analyzed';
  } catch (error) {
    log.error({ err: error }, 'CI analysis failed');
    handle.state.ci = {
      sha: info.headSha,
      at: new Date().toISOString(),
      analyzedKeys: keys,
      groups: previous?.sha === info.headSha ? previous.groups : [],
      autofixAttempts,
      usage: null,
      error: describeLlmError(error),
    };
    await saveDashboard(dashboard, handle, render).catch(() => undefined);
    return 'failed';
  }
}
