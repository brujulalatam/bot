import type { JobEnqueuer } from '@/backend/stores';
import type { Logger } from '@/core/logger';
import type { DashboardContext, PullStatusStore } from '@/dashboard/store';
import type { RenderOptions } from '@/dashboard/render';
import type { RepoConfig } from '@/config/repo-config';
import type { InstallationAccess } from '@/github/installations';
import type { Octokit, PrRef } from '@/github/types';
import type { SymbolCache } from '@/graph/cache';
import type { FixStore } from '@/fix/store';
import type { ThrottleStore } from '@/jobs/branches';
import type { StateLedger } from '@/ledger/types';
import type { LlmClient } from '@/llm/client';
import type { PeopleAccess } from '@/jobs/change-pull';
import type { ProjectReportStore } from '@/project/store';
import type { ModelRouter } from '@/routing/model-router';
import type { ChangeSandbox } from '@/sandbox/client';
import type { ScanSettings } from '@/security/scan';

export interface AppDeps {
  llm: LlmClient;
  /** Picks the model and effort for each task and escalates when a result fails its checks. */
  router: ModelRouter;
  /** On-chain record of every dashboard state; null runs on the HMAC signature alone. */
  ledger: StateLedger | null;
  logger: Logger;
  /** Queues follow-up jobs on the backend (per-PR serialization, coalescing and debouncing happen there). */
  jobs: JobEnqueuer;
  /** Whole-project reports, kept by the backend. */
  projects: ProjectReportStore;
  /** Fixes of report findings asked for from the dashboard, kept by the backend. */
  fixes: FixStore;
  /** "At most once per interval" marks (merged branch sweep, auto-merge notices), kept by the backend. */
  throttles: ThrottleStore;
  /** Which installations an admin approved, for the sweeps over every repository. */
  installations: InstallationAccess;
  /** Where a summary of each saved dashboard goes (the backend, for the dashboard app). */
  pulls: PullStatusStore | null;
  /** The GitHub App slug, e.g. "lyzard". */
  appSlug: string;
  /** Login GitHub shows for the app, e.g. "lyzard[bot]". */
  botLogin: string;
  /** Canonical mention shown in tips, e.g. "@lyzard". */
  mention: string;
  /** Names people can use to address the bot (without "@"). */
  mentionNames: string[];
  stateSecret: string;
  /** Parsed source files by blob SHA, for the code graph (a pure cache on local disk). */
  symbols: SymbolCache;
  /** How security scanners run; absent or null skips them (LYZARD_SECURITY_SCAN=off, tests). */
  security?: ScanSettings | null;
  /** Where changes that go to their own pull request run first; absent or null opens it without running them. */
  sandbox?: ChangeSandbox | null;
  /** Access to open pull requests as the person who asked; absent or null opens them as Lyzard. */
  people?: PeopleAccess | null;
  /** GitHub with a person's token; tests pass a fake. */
  octokitWith?: (token: string) => Octokit;
}

export interface PrJobContext {
  octokit: Octokit;
  pr: PrRef;
  deps: AppDeps;
  /** The installation the job runs for; jobs that queue a follow-up need it. */
  installationId?: number;
}

export function dashboardContext(context: PrJobContext): DashboardContext {
  return {
    octokit: context.octokit,
    pr: context.pr,
    botLogin: context.deps.botLogin,
    secret: context.deps.stateSecret,
    ledger: context.deps.ledger,
    logger: context.deps.logger,
    pulls: context.deps.pulls,
  };
}

/** Scope for routing memory: the repository, case-insensitive. */
export function repositoryScope(context: PrJobContext): string {
  return `${context.pr.owner}/${context.pr.repo}`.toLowerCase();
}

export function renderOptions(context: PrJobContext, config: RepoConfig, headSha: string): RenderOptions {
  return { language: config.language, mention: context.deps.mention, headSha };
}
