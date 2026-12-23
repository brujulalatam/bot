import { type PrJobContext, dashboardContext, renderOptions } from '@/app/deps';
import { redactSecrets } from '@/core/text';
import { parseActionId } from '@/dashboard/actions';
import type { StoredFinding } from '@/dashboard/state';
import { loadDashboard, saveDashboard } from '@/dashboard/store';
import { findingsToChanges } from '@/fixes/changes';
import { CommitError, commitChanges } from '@/github/commit';
import { loadRepoContext } from '@/github/repo-context';
import { fetchPullRequest } from '@/github/types';
import { messagesFor } from '@/i18n/messages';
import { applyCiGroupFix } from '@/jobs/ci';

function commitMessage(findings: StoredFinding[], requestedBy: string): string {
  const subject = findings.length === 1 ? `Fix: ${findings[0]!.title}` : `Apply ${findings.length} fixes suggested by Lyzard`;
  const body = findings.length === 1 ? '' : `\n${findings.map((finding) => `- ${finding.title}`).join('\n')}\n`;
  return redactSecrets(`${subject.slice(0, 72)}\n${body}\nSuggested by Lyzard, applied at the request of ${requestedBy}.`);
}

/** Runs the checkbox actions a collaborator ticked in the dashboard comment. */
export async function runDashboardActions(context: PrJobContext, ids: string[], requestedBy: string): Promise<void> {
  const { octokit, pr, deps } = context;
  const log = deps.logger.child({ pr: `${pr.owner}/${pr.repo}#${pr.number}`, job: 'actions' });
  const info = await fetchPullRequest(octokit, pr);
  const { config } = await loadRepoContext(octokit, pr, info.defaultBranch);
  const m = messagesFor(config.language);
  const dashboard = dashboardContext(context);
  const render = renderOptions(context, config, info.headSha);
  const handle = await loadDashboard(dashboard);
  const { state } = handle;

  for (const id of ids) {
    const action = parseActionId(id);
    // "Review again" runs as its own job (see requestManualReview), not inside this one.
    if (!action || action.kind === 'review' || state.actions[id]?.state === 'done') continue;

    if (action.kind === 'ci-rerun') {
      const group = state.ci?.groups.find((candidate) => candidate.id === action.groupId);
      if (!group) continue;
      try {
        for (const runId of group.runIds) {
          await octokit.rest.actions.reRunWorkflowFailedJobs({ owner: pr.owner, repo: pr.repo, run_id: runId });
        }
        state.actions[id] = { state: 'done', message: '', commitSha: null };
      } catch (error) {
        log.warn({ err: error }, 're-run failed');
        state.actions[id] = { state: 'failed', message: m.actionReasons.rerunRefused, commitSha: null };
      }
      continue;
    }

    if (action.kind === 'ci-fix') {
      const group = state.ci?.groups.find((candidate) => candidate.id === action.groupId);
      if (!group || group.edits.length === 0) continue;
      state.actions[id] = { state: 'running', message: '', commitSha: null };
      await saveDashboard(dashboard, handle, render);
      await applyCiGroupFix(context, info, state, group);
      continue;
    }
    // Run by the mention job (`write ci fix`, `release dependency`, `apply change`), which the webhook queues instead.
    if (action.kind === 'ci-write' || action.kind === 'ci-release' || action.kind === 'apply') continue;

    const open = (state.review?.findings ?? []).filter((finding) => finding.status === 'open' && finding.fix !== null);
    const targets = action.kind === 'fix-all' ? open : open.filter((finding) => finding.id === action.findingId);
    if (targets.length === 0) continue;

    if (!info.sameRepo) {
      state.actions[id] = { state: 'failed', message: m.actionReasons.fork, commitSha: null };
      continue;
    }
    state.actions[id] = { state: 'running', message: '', commitSha: null };
    await saveDashboard(dashboard, handle, render);
    try {
      const commit = await commitChanges(octokit, pr, info.headRef, findingsToChanges(targets), commitMessage(targets, requestedBy));
      for (const finding of targets) {
        finding.status = 'applied';
        finding.appliedSha = commit.sha;
      }
      state.actions[id] = { state: 'done', message: '', commitSha: commit.sha };
      log.info({ action: id, commit: commit.sha }, 'fix applied');
    } catch (error) {
      const message = error instanceof CommitError ? error.message : m.actionReasons.commitError;
      if (!(error instanceof CommitError)) log.error({ err: error }, 'fix commit failed');
      state.actions[id] = { state: 'failed', message, commitSha: null };
    }
  }

  await saveDashboard(dashboard, handle, render);
}
