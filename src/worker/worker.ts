import { runInJobContext } from '@/core/job-context';
import type { Logger } from '@/core/logger';
import type { LeasedJob } from '@/backend/types';

/** The part of the backend client the worker loop uses (a fake in tests). */
export interface JobSource {
  nextJob(worker: string, waitMs: number, signal?: AbortSignal): Promise<LeasedJob | null>;
  heartbeat(id: string, leaseToken: string): Promise<boolean>;
  complete(id: string, leaseToken: string): Promise<boolean>;
  fail(id: string, leaseToken: string, error: string, retry: boolean): Promise<boolean>;
}

export interface WorkerOptions {
  /** Identifies this process in leases and logs. */
  worker: string;
  /** Jobs run at the same time (the backend keeps jobs of one pull request sequential). */
  concurrency: number;
  /** How long one `jobs/leases` call waits for work. */
  waitMs: number;
  /** How often a running job's lease is extended. Must be well below the backend's lease (2 minutes). */
  heartbeatMs: number;
  /** How long `stop` waits for running jobs. */
  shutdownTimeoutMs: number;
  /** Longest pause between attempts while the backend is unreachable. */
  maxBackoffMs: number;
}

export const DEFAULT_WORKER_OPTIONS: Omit<WorkerOptions, 'worker' | 'concurrency'> = {
  waitMs: 25_000,
  heartbeatMs: 30_000,
  shutdownTimeoutMs: 120_000,
  maxBackoffMs: 30_000,
};

/** `signal` aborts when the lease is lost; `throwIfLeaseLost` checks it from the job context too. */
export type JobHandler = (job: LeasedJob, signal: AbortSignal) => Promise<void>;

/** Shortest time between two empty polls of one loop. */
const MIN_EMPTY_POLL_MS = 250;

/** Decides whether a failed attempt goes back to the queue. `spentUsd` is what the attempt cost on Claude. */
export type RetryPolicy = (error: unknown, spentUsd: number) => boolean;

export type ErrorDescriber = (error: unknown) => string;

/** Waits `ms` or until `signal` aborts; the abort listener is removed either way, so the long-lived signal does not collect them. */
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

/**
 * Pulls jobs from the backend and runs them: `concurrency` loops, each leasing one job at a time with
 * a long poll, extending the lease while the job runs, then completing it or reporting the failure
 * (the backend retries with a backoff and dead-letters after the job's last attempt).
 */
export class JobWorker {
  private stopping = false;
  private readonly abort = new AbortController();
  private readonly loops: Promise<void>[] = [];
  private readonly active = new Set<string>();

  constructor(
    private readonly source: JobSource,
    private readonly handler: JobHandler,
    private readonly retryPolicy: RetryPolicy,
    private readonly describe: ErrorDescriber,
    private readonly options: WorkerOptions,
    private readonly logger: Logger,
  ) {}

  /** Jobs running right now. */
  get running(): number {
    return this.active.size;
  }

  start(): void {
    for (let slot = 0; slot < this.options.concurrency; slot += 1) this.loops.push(this.loop(slot));
  }

  /** Stops leasing and waits for running jobs, up to the shutdown timeout. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.abort.abort();
    const all = Promise.all(this.loops).then(() => true);
    const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), this.options.shutdownTimeoutMs).unref());
    if (!(await Promise.race([all, timeout]))) {
      this.logger.warn({ running: [...this.active] }, 'jobs still running at shutdown; their leases expire and they run again');
    }
  }

  private async loop(slot: number): Promise<void> {
    let backoff = 1000;
    while (!this.stopping) {
      let job: LeasedJob | null;
      const asked = Date.now();
      try {
        job = await this.source.nextJob(this.options.worker, this.options.waitMs, this.abort.signal);
        backoff = 1000;
        // The backend holds the call open while there is no work; one that answers "none" at once
        // (a proxy cutting the long poll, say) must not turn this loop into a busy loop.
        if (!job && Date.now() - asked < MIN_EMPTY_POLL_MS) await sleep(MIN_EMPTY_POLL_MS, this.abort.signal);
      } catch (error) {
        if (this.stopping) break;
        this.logger.warn({ err: error, slot }, 'could not lease a job from the backend');
        await sleep(backoff, this.abort.signal);
        backoff = Math.min(this.options.maxBackoffMs, backoff * 2);
        continue;
      }
      if (job) await this.run(job);
    }
  }

  /** Runs one leased job to the end; never throws. */
  async run(job: LeasedJob): Promise<void> {
    const log = this.logger.child({ jobId: job.id, jobType: job.type, attempt: job.attempts });
    this.active.add(job.id);
    const lease = new AbortController();
    const beat = setInterval(() => {
      if (lease.signal.aborted) return;
      this.source
        .heartbeat(job.id, job.leaseToken)
        .then((kept) => {
          if (!kept && !lease.signal.aborted) {
            lease.abort();
            log.warn('lost the lease on a running job; it may run again elsewhere, so it stops before its next paid call or write');
          }
        })
        .catch((error: unknown) => log.warn({ err: error }, 'could not extend the job lease'));
    }, this.options.heartbeatMs);
    const started = Date.now();
    try {
      await runInJobContext(job.id, async (context) => {
        try {
          await this.handler(job, lease.signal);
        } catch (error) {
          const retry = job.attempts < job.maxAttempts && this.retryPolicy(error, context.spentUsd);
          log.error({ err: error, retry, spentUsd: context.spentUsd }, 'job failed');
          await this.report(() => this.source.fail(job.id, job.leaseToken, this.describe(error), retry), log);
          return;
        }
        log.info({ ms: Date.now() - started, spentUsd: context.spentUsd }, 'job done');
        await this.report(() => this.source.complete(job.id, job.leaseToken), log);
      }, lease.signal);
    } finally {
      clearInterval(beat);
      this.active.delete(job.id);
    }
  }

  private async report(send: () => Promise<boolean>, log: Logger): Promise<void> {
    try {
      if (!(await send())) log.warn('the backend no longer held this lease; the result was not recorded');
    } catch (error) {
      // The lease expires and the backend runs the job again.
      log.error({ err: error }, 'could not report the job result to the backend');
    }
  }
}
