import Anthropic from '@anthropic-ai/sdk';
import { type App, RequestError } from 'octokit';
import type { AppDeps } from '@/app/deps';
import { BackendError } from '@/backend/client';
import { withDedupeScope } from '@/backend/stores';
import type { LeasedJob } from '@/backend/types';
import type { Octokit } from '@/github/types';
import { deleteMergedBranch, sweepAllRepositories, sweepRepository } from '@/jobs/branches';
import { JOB, type JobPayload, type JobType, PAYLOADS, isJobType } from '@/jobs/catalog';
import { analyzeCiFailures } from '@/jobs/ci';
import { autoMerge } from '@/jobs/merge';
import { handleMention } from '@/jobs/mention';
import { runDashboardActions } from '@/jobs/actions';
import { runFixJob } from '@/jobs/fix';
import { runProjectJob } from '@/jobs/project';
import { abandonRelease, runRelease } from '@/jobs/release';
import { ensureReviewLabels, requestManualReview } from '@/jobs/request';
import { reviewPullRequest } from '@/jobs/review';

/** The GitHub App the worker acts as: installation clients and the webhook router. */
export interface GitHubApp {
  getInstallationOctokit(installationId: number): Promise<Octokit>;
  /** Replays a delivery through the handlers registered with `registerHandlers`. */
  receive(event: { id: string; name: string; payload: Record<string, unknown> }): Promise<void>;
  /** For the sweeps over every installed repository. */
  app: App;
}

/** A job whose payload does not match its type: retrying cannot fix it. */
export class InvalidJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidJobError';
  }
}

function parsePayload<T extends JobType>(type: T, payload: unknown): JobPayload<T> {
  const parsed = PAYLOADS[type].safeParse(payload);
  if (!parsed.success) throw new InvalidJobError(`invalid ${type} payload: ${parsed.error.message}`);
  return parsed.data as JobPayload<T>;
}

/**
 * Runs one leased job with the same logic Lyzard ran from its webhook handlers and in-process queue.
 * Throws when the job failed; `isTransient` says whether a retry may help.
 */
export async function dispatchJob(job: LeasedJob, github: GitHubApp, deps: AppDeps): Promise<void> {
  if (!isJobType(job.type)) throw new InvalidJobError(`unknown job type ${job.type}`);
  const type: JobType = job.type;
  const prJob = async (installationId: number, pr: { owner: string; repo: string; number: number }) => ({
    octokit: await github.getInstallationOctokit(installationId),
    pr,
    deps,
    installationId,
  });

  switch (type) {
    case JOB.githubEvent: {
      const event = parsePayload(JOB.githubEvent, job.payload);
      // Follow-up jobs carry the delivery id, so retrying this delivery does not queue them twice.
      await withDedupeScope(event.deliveryId, () => github.receive({ id: event.deliveryId, name: event.event, payload: event.payload }));
      return;
    }
    case JOB.review: {
      const { installationId, pr } = parsePayload(JOB.review, job.payload);
      await reviewPullRequest(await prJob(installationId, pr), 'auto');
      return;
    }
    case JOB.reviewRequest: {
      const { installationId, pr, request } = parsePayload(JOB.reviewRequest, job.payload);
      await requestManualReview(await prJob(installationId, pr), request);
      return;
    }
    case JOB.merge: {
      const { installationId, pr } = parsePayload(JOB.merge, job.payload);
      await autoMerge(await prJob(installationId, pr));
      return;
    }
    case JOB.mention: {
      const { installationId, pr, mention } = parsePayload(JOB.mention, job.payload);
      await handleMention(await prJob(installationId, pr), mention);
      return;
    }
    case JOB.actions: {
      const { installationId, pr, actionIds, requestedBy } = parsePayload(JOB.actions, job.payload);
      await runDashboardActions(await prJob(installationId, pr), actionIds, requestedBy);
      return;
    }
    case JOB.ci: {
      const { installationId, pr } = parsePayload(JOB.ci, job.payload);
      await analyzeCiFailures(await prJob(installationId, pr), { force: false, applyFix: false });
      return;
    }
    case JOB.release: {
      const { installationId, pr, watch } = parsePayload(JOB.release, job.payload);
      const context = await prJob(installationId, pr);
      try {
        await runRelease(context, watch);
      } catch (error) {
        // No retry is coming: without this, the checkbox would say it is still running.
        if (!isTransient(error) || job.attempts >= job.maxAttempts) {
          await abandonRelease(context, watch).catch((cause: unknown) => deps.logger.warn({ err: cause }, 'could not record a failed release'));
        }
        throw error;
      }
      return;
    }
    case JOB.branchCleanup: {
      const { installationId, repo, defaultBranch, branch } = parsePayload(JOB.branchCleanup, job.payload);
      const octokit = await github.getInstallationOctokit(installationId);
      const log = deps.logger.child({ repo: `${repo.owner}/${repo.repo}`, job: 'branches' });
      const result = await deleteMergedBranch(octokit, repo, defaultBranch, branch);
      log.info({ branch: branch.headRef, result }, 'merged branch cleanup');
      await sweepRepository(octokit, repo, defaultBranch, log, deps.throttles);
      return;
    }
    case JOB.project: {
      const { installationId, reportId } = parsePayload(JOB.project, job.payload);
      const report = await deps.projects.get(reportId);
      if (!report || (report.status !== 'queued' && report.status !== 'running')) {
        deps.logger.warn({ report: reportId, status: report?.status ?? null }, 'project review is gone or finished; skipping it');
        return;
      }
      await runProjectJob(await github.getInstallationOctokit(installationId), deps, deps.projects, report);
      return;
    }
    case JOB.fix: {
      const { installationId, fixId } = parsePayload(JOB.fix, job.payload);
      const found = await deps.fixes.get(fixId);
      if (!found || (found.fix.status !== 'queued' && found.fix.status !== 'running')) {
        deps.logger.warn({ fix: fixId, status: found?.fix.status ?? null }, 'report fix is gone or finished; skipping it');
        return;
      }
      await runFixJob(await github.getInstallationOctokit(installationId), deps, installationId, found.fix, found.report);
      return;
    }
    case JOB.sweepBranches:
      await sweepAllRepositories(github.app, deps.installations, deps.throttles, deps.logger);
      return;
    case JOB.sweepLabels:
      await ensureReviewLabels(github.app, deps.installations, deps.logger);
      return;
  }
}

const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);

/**
 * Whether retrying the job later may succeed: the network, GitHub, Claude or the backend failed on
 * their side. Bugs, refusals, invalid payloads and the daily budget are final.
 */
export function isTransient(error: unknown): boolean {
  if (error instanceof AggregateError) return error.errors.some(isTransient);
  if (error instanceof InvalidJobError) return false;
  if (error instanceof BackendError) return error.transient;
  if (error instanceof RequestError) {
    return error.status >= 500 || error.status === 429 || (error.status === 403 && /rate limit/i.test(error.message));
  }
  if (error instanceof Anthropic.APIConnectionError || error instanceof Anthropic.RateLimitError || error instanceof Anthropic.InternalServerError) {
    return true;
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
    const code = (error as { code?: unknown }).code ?? (error.cause as { code?: unknown } | undefined)?.code;
    if (typeof code === 'string' && NETWORK_CODES.has(code)) return true;
    if (error instanceof TypeError && /fetch failed/i.test(error.message)) return true;
  }
  return false;
}

/** One line for the job's error column; never the payload. */
export function describeJobError(error: unknown): string {
  if (error instanceof AggregateError && error.errors.length > 0) return error.errors.map(describeJobError).join('; ');
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
