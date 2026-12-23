import { z } from 'zod';
import type { EnqueueRequest } from '@/backend/types';
import type { PrRef, RepoRef } from '@/github/types';
import type { MergedBranch } from '@/jobs/branches';
import type { Mention } from '@/jobs/mention';
import type { ReviewRequest } from '@/jobs/request';

/**
 * Every job the worker runs, as the backend queues it (`docs/bot-api.md` in the backend lists them
 * too). GitHub deliveries arrive as `github.event`; the worker routes them into the per-PR jobs below,
 * exactly like Lyzard's webhook handlers routed them into its in-process queue.
 */
export const JOB = {
  githubEvent: 'github.event',
  review: 'pr.review',
  reviewRequest: 'pr.review-request',
  merge: 'pr.merge',
  mention: 'pr.mention',
  actions: 'pr.actions',
  ci: 'pr.ci',
  release: 'pr.release',
  branchCleanup: 'repo.branch-cleanup',
  project: 'repo.project',
  fix: 'repo.fix',
  sweepBranches: 'sweep.branches',
  sweepLabels: 'sweep.labels',
} as const;

export type JobType = (typeof JOB)[keyof typeof JOB];

/** Wait for sibling workflows to finish before analyzing CI, so one analysis covers them all. */
export const CI_DEBOUNCE_MS = 30_000;

/** Let a burst of check results settle before trying an automatic merge. */
export const MERGE_DEBOUNCE_MS = 20_000;

/**
 * Serialization key of a pull request: its jobs run one at a time, in order. The backend builds the
 * same key for review requests from the dashboard.
 */
export const prSerialKey = (pr: PrRef): string => `${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase();

const repoKey = (repo: RepoRef): string => `${repo.owner}/${repo.repo}`.toLowerCase();

const PrRefSchema = z.object({ owner: z.string().min(1), repo: z.string().min(1), number: z.number().int().positive() });
const InstallationId = z.number().int().positive();

/** A dependency release Lyzard follows until its tag exists (see `@/jobs/release`). */
const ReleaseWatchSchema = z.object({
  /** The CI failure of the pull request it fixes. */
  groupId: z.string().min(1),
  release: z.object({
    name: z.string().min(1),
    url: z.string().min(1),
    owner: z.string().min(1),
    repo: z.string().min(1),
    tag: z.string().min(1),
    from: z.string().min(1),
  }),
  /** The version pull request in the other repository, with the only commit Lyzard may merge; null when the tag was there. */
  pull: z.object({ number: z.number().int().positive(), headSha: z.string().min(1) }).nullable(),
  /** The person who asked, whose access to the other repository allows the merge. */
  author: z.string().min(1),
  polls: z.number().int().min(0),
  /** Epoch milliseconds. */
  deadline: z.number().int().positive(),
  /** A person has to merge it: Lyzard only watches. */
  handedOff: z.boolean(),
});

export type ReleaseWatch = z.infer<typeof ReleaseWatchSchema>;

export const PAYLOADS = {
  [JOB.githubEvent]: z.object({
    event: z.string().min(1),
    action: z.string().nullable(),
    deliveryId: z.string().min(1),
    installationId: InstallationId.nullable(),
    payload: z.record(z.string(), z.unknown()),
  }),
  [JOB.review]: z.object({ installationId: InstallationId, pr: PrRefSchema }),
  [JOB.reviewRequest]: z.object({
    installationId: InstallationId,
    pr: PrRefSchema,
    request: z.object({ requestedBy: z.string().min(1), source: z.enum(['label', 'check-run', 'checkbox', 'web']) }),
  }),
  [JOB.merge]: z.object({ installationId: InstallationId, pr: PrRefSchema }),
  [JOB.mention]: z.object({
    installationId: InstallationId,
    pr: PrRefSchema,
    mention: z.object({
      kind: z.enum(['issue', 'review']),
      commentId: z.number().int(),
      author: z.string().min(1),
      request: z.string(),
      path: z.string().optional(),
      line: z.number().int().nullable().optional(),
      diffHunk: z.string().optional(),
      inReplyTo: z.number().int().nullable().optional(),
      source: z.literal('checkbox').optional(),
      ignoredOptions: z.array(z.number().int().min(1).max(9)).optional(),
    }),
  }),
  [JOB.actions]: z.object({ installationId: InstallationId, pr: PrRefSchema, actionIds: z.array(z.string().min(1)).min(1), requestedBy: z.string().min(1) }),
  [JOB.ci]: z.object({ installationId: InstallationId, pr: PrRefSchema }),
  [JOB.release]: z.object({ installationId: InstallationId, pr: PrRefSchema, watch: ReleaseWatchSchema }),
  [JOB.branchCleanup]: z.object({
    installationId: InstallationId,
    repo: z.object({ owner: z.string().min(1), repo: z.string().min(1) }),
    defaultBranch: z.string().min(1),
    branch: z.object({ headRef: z.string().min(1), headSha: z.string().min(1), baseRef: z.string().min(1) }),
  }),
  [JOB.project]: z.object({ installationId: InstallationId, reportId: z.string().min(1) }),
  [JOB.fix]: z.object({ installationId: InstallationId, fixId: z.string().min(1) }),
  [JOB.sweepBranches]: z.object({}).passthrough(),
  [JOB.sweepLabels]: z.object({}).passthrough(),
} satisfies Record<JobType, z.ZodType>;

export type JobPayload<T extends JobType> = z.infer<(typeof PAYLOADS)[T]>;

export function isJobType(type: string): type is JobType {
  return Object.prototype.hasOwnProperty.call(PAYLOADS, type);
}

// Builders of the jobs the worker queues itself.

export const reviewJob = (installationId: number, pr: PrRef): EnqueueRequest => ({
  type: JOB.review,
  serialKey: prSerialKey(pr),
  coalesce: 'review',
  payload: { installationId, pr },
  maxAttempts: 3,
});

export const reviewRequestJob = (installationId: number, pr: PrRef, request: ReviewRequest): EnqueueRequest => ({
  type: JOB.reviewRequest,
  serialKey: prSerialKey(pr),
  // Manual requests coalesce among themselves, never with automatic reviews (which may skip).
  coalesce: 'manual-review',
  payload: { installationId, pr, request },
  maxAttempts: 3,
});

export const mergeJob = (installationId: number, pr: PrRef): EnqueueRequest => ({
  type: JOB.merge,
  serialKey: prSerialKey(pr),
  coalesce: 'merge',
  payload: { installationId, pr },
  delayMs: MERGE_DEBOUNCE_MS,
  debounce: true,
  maxAttempts: 3,
});

export const mentionJob = (installationId: number, pr: PrRef, mention: Mention): EnqueueRequest => ({
  type: JOB.mention,
  serialKey: prSerialKey(pr),
  payload: { installationId, pr, mention },
  maxAttempts: 3,
});

export const actionsJob = (installationId: number, pr: PrRef, actionIds: string[], requestedBy: string): EnqueueRequest => ({
  type: JOB.actions,
  serialKey: prSerialKey(pr),
  payload: { installationId, pr, actionIds, requestedBy },
  maxAttempts: 3,
});

export const ciJob = (installationId: number, pr: PrRef): EnqueueRequest => ({
  type: JOB.ci,
  serialKey: prSerialKey(pr),
  coalesce: 'ci',
  payload: { installationId, pr },
  delayMs: CI_DEBOUNCE_MS,
  debounce: true,
  maxAttempts: 3,
});

export const releaseJob = (installationId: number, pr: PrRef, watch: ReleaseWatch, delayMs: number): EnqueueRequest => ({
  type: JOB.release,
  serialKey: prSerialKey(pr),
  coalesce: `release:${prSerialKey(pr)}:${watch.groupId}:${repoKey(watch.release)}@${watch.release.tag}`,
  payload: { installationId, pr, watch },
  delayMs,
  maxAttempts: 5,
});

export const branchCleanupJob = (installationId: number, repo: RepoRef, defaultBranch: string, branch: MergedBranch): EnqueueRequest => ({
  type: JOB.branchCleanup,
  serialKey: `${repoKey(repo)}#branches`,
  coalesce: `delete:${branch.headRef}`,
  payload: { installationId, repo, defaultBranch, branch },
  maxAttempts: 3,
});

export const sweepLabelsJob = (): EnqueueRequest => ({
  type: JOB.sweepLabels,
  serialKey: 'sweep:labels',
  coalesce: 'sweep',
  payload: {},
  maxAttempts: 2,
});
