import { AsyncLocalStorage } from 'node:async_hooks';
import type { BackendClient } from '@/backend/client';
import type { EnqueueRequest } from '@/backend/types';
import type { DailySpend, SpendStore } from '@/core/budget';
import type { PullStatus, PullStatusStore } from '@/dashboard/store';
import type { ThrottleStore } from '@/jobs/branches';
import type { FixStore, ReportFix } from '@/fix/store';
import type { ProjectReport, ProjectReportStore } from '@/project/store';
import type { RoutingStore, ScopeStats, StoredScope } from '@/routing/memory';

// Every store of the worker, kept by the backend through the bot API.

/** Puts follow-up work on the backend's queue (`POST /api/v2/bot/jobs`). */
export interface JobEnqueuer {
  enqueue(job: EnqueueRequest): Promise<void>;
}

export class BackendProjectStore implements ProjectReportStore {
  constructor(private readonly client: BackendClient) {}

  get(id: string): Promise<ProjectReport | null> {
    return this.client.getReport(id);
  }

  save(report: ProjectReport, ledgerKey?: string): Promise<void> {
    return this.client.saveReport(report, ledgerKey);
  }
}

export class BackendFixStore implements FixStore {
  constructor(private readonly client: BackendClient) {}

  get(id: string): Promise<{ fix: ReportFix; report: ProjectReport } | null> {
    return this.client.getFix(id);
  }

  save(fix: ReportFix): Promise<void> {
    return this.client.saveFix(fix);
  }
}

export class BackendRoutingStore implements RoutingStore {
  constructor(private readonly client: BackendClient) {}

  get(scope: string): Promise<StoredScope> {
    return this.client.getRouting(scope);
  }

  put(scope: string, stats: ScopeStats, revision: number): Promise<boolean> {
    return this.client.putRouting(scope, stats, revision);
  }
}

export class BackendSpendStore implements SpendStore {
  constructor(private readonly client: BackendClient) {}

  today(): Promise<DailySpend> {
    return this.client.getSpend();
  }

  add(usd: number): Promise<DailySpend> {
    return this.client.addSpend(usd);
  }
}

export class BackendThrottleStore implements ThrottleStore {
  constructor(private readonly client: BackendClient) {}

  /** The backend uses its own clock; `now` only matters for the in-memory store. */
  claim(key: string, intervalMs: number): Promise<boolean> {
    return this.client.claimThrottle(key, intervalMs);
  }

  release(key: string): Promise<void> {
    return this.client.releaseThrottle(key);
  }
}

export class BackendPullStatusStore implements PullStatusStore {
  constructor(private readonly client: BackendClient) {}

  record(status: PullStatus): Promise<void> {
    return this.client.putPullStatus(status);
  }
}

interface DedupeScope {
  scope: string;
  seen: Map<string, number>;
}

const dedupeScope = new AsyncLocalStorage<DedupeScope>();

/**
 * Runs `work` so that every job it queues carries a dedupe key derived from `scope` (a delivery id):
 * when the job that queued them is retried, the backend does not queue its follow-ups twice.
 */
export function withDedupeScope<T>(scope: string, work: () => Promise<T>): Promise<T> {
  return dedupeScope.run({ scope, seen: new Map() }, work);
}

export class BackendJobEnqueuer implements JobEnqueuer {
  constructor(private readonly client: BackendClient) {}

  async enqueue(job: EnqueueRequest): Promise<void> {
    const context = dedupeScope.getStore();
    let dedupeKey: string | undefined;
    if (context) {
      // Keyed by what the job is, not by its position, so a retry that sees a slightly different
      // GitHub (one more open pull request) still matches the jobs it queued the first time.
      const identity = `${job.type}|${job.serialKey ?? ''}|${job.coalesce ?? ''}`;
      const occurrence = (context.seen.get(identity) ?? 0) + 1;
      context.seen.set(identity, occurrence);
      dedupeKey = `${context.scope}|${identity}|${occurrence}`;
    }
    await this.client.enqueue({ ...job, ...(dedupeKey ? { dedupeKey } : {}) });
  }
}

/** Records what would be queued (tests and local runs). */
export class MemoryJobEnqueuer implements JobEnqueuer {
  readonly jobs: EnqueueRequest[] = [];

  async enqueue(job: EnqueueRequest): Promise<void> {
    this.jobs.push(structuredClone(job));
  }
}
