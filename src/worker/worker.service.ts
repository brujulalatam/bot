import { readFileSync } from 'node:fs';
import { type BeforeApplicationShutdown, Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import type { AppDeps } from '@/app/deps';
import { describeJobError, dispatchJob, isTransient } from '@/app/dispatch';
import { registerHandlers } from '@/app/handlers';
import { APP_DEPS, BOT_ENV, GITHUB_APP, LOGGER } from '@/app/tokens';
import { BackendClient } from '@/backend/client';
import type { ServerEnv } from '@/config/env';
import type { Logger } from '@/core/logger';
import type { ConnectedGitHubApp } from '@/github/github-app';
import { sweepLabelsJob } from '@/jobs/catalog';
import { removeStaleWorkspaces } from '@/security/workspace';
import { HealthBeacon } from '@/worker/health';
import { DEFAULT_WORKER_OPTIONS, JobWorker } from '@/worker/worker';

const REGISTRY_INTERVAL_MS = 60_000;

function packageVersion(): string {
  try {
    return (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? 'dev';
  } catch {
    return 'dev';
  }
}

/**
 * The worker process: leases jobs from the backend and runs them. No HTTP server: GitHub talks to the
 * backend, the backend queues the work, the worker pulls it.
 */
@Injectable()
export class WorkerService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly worker: JobWorker;
  private readonly beacon: HealthBeacon;
  private readonly startedAt = new Date().toISOString();
  private readonly version = packageVersion();
  private registry: NodeJS.Timeout | null = null;

  constructor(
    @Inject(BOT_ENV) private readonly env: ServerEnv,
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly client: BackendClient,
    @Inject(GITHUB_APP) private readonly github: ConnectedGitHubApp,
    @Inject(APP_DEPS) private readonly deps: AppDeps,
  ) {
    registerHandlers(github.app.webhooks, deps);
    this.worker = new JobWorker(
      client,
      (job) => dispatchJob(job, github, deps),
      // A failure after a paid Claude call is final, like it was in Lyzard: retrying would pay again.
      (error, spentUsd) => isTransient(error) && spentUsd === 0,
      describeJobError,
      { ...DEFAULT_WORKER_OPTIONS, worker: env.workerId, concurrency: env.LYZARD_CONCURRENCY },
      logger.child({ component: 'worker' }),
    );
    this.beacon = new HealthBeacon(env.heartbeatFile, () => client.lastContactAt);
  }

  async onApplicationBootstrap(): Promise<void> {
    // Scan folders of a process that died mid-scan (OOM, SIGKILL) hold pull request code.
    const removed = await removeStaleWorkspaces();
    if (removed > 0) this.logger.info({ removed }, 'removed stale scan workspaces');
    this.worker.start();
    this.beacon.start();
    this.logger.info(
      {
        worker: this.env.workerId,
        app: this.deps.appSlug,
        model: this.deps.router.mode,
        tiers: this.env.tierModels,
        ledger: this.env.stellar?.network ?? 'none',
        backend: this.env.BACKEND_URL,
        concurrency: this.env.LYZARD_CONCURRENCY,
      },
      'Lyzard worker is running',
    );
    // Lyzard made sure every installed repository has the review label when it started.
    await this.deps.jobs.enqueue(sweepLabelsJob()).catch((error: unknown) => this.logger.warn({ err: error }, 'could not queue the review label sweep'));
    void this.report();
    this.registry = setInterval(() => void this.report(), REGISTRY_INTERVAL_MS);
    this.registry.unref();
  }

  async beforeApplicationShutdown(signal?: string): Promise<void> {
    if (this.registry) clearInterval(this.registry);
    this.logger.info({ signal, running: this.worker.running }, 'shutting down, finishing running jobs');
    await this.worker.stop();
    this.beacon.stop();
  }

  /** Tells the backend this worker is alive (shown by its status endpoint). */
  private async report(): Promise<void> {
    await this.client
      .workerHeartbeat({
        worker: this.env.workerId,
        appSlug: this.deps.appSlug,
        model: this.deps.router.mode,
        ledger: this.deps.ledger ? { network: this.deps.ledger.network, contractId: this.deps.ledger.contractId } : null,
        concurrency: this.env.LYZARD_CONCURRENCY,
        running: this.worker.running,
        startedAt: this.startedAt,
        version: this.version,
      })
      .catch((error: unknown) => this.logger.debug({ err: error }, 'could not report to the worker registry'));
  }
}
