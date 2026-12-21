import { describe, expect, it } from 'vitest';
import type { LeasedJob } from '@/backend/types';
import { noteSpend, throwIfLeaseLost } from '@/core/job-context';
import { createLogger } from '@/core/logger';
import { DEFAULT_WORKER_OPTIONS, type JobSource, JobWorker, type WorkerOptions } from '@/worker/worker';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const job = (id: string, overrides: Partial<LeasedJob> = {}): LeasedJob => ({
  id,
  type: 'pr.review',
  payload: {},
  attempts: 1,
  maxAttempts: 3,
  leaseToken: `token-${id}`,
  leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
  serialKey: null,
  createdAt: new Date().toISOString(),
  ...overrides,
});

/** A backend that hands out queued jobs once and records every lease call. */
class FakeSource implements JobSource {
  readonly calls: string[] = [];
  leaseKept = true;

  constructor(private readonly queue: LeasedJob[]) {}

  async nextJob(_worker: string, waitMs: number, signal?: AbortSignal): Promise<LeasedJob | null> {
    const next = this.queue.shift();
    if (next) return next;
    // Like the backend's long poll: wait, then answer "no work".
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(waitMs, 20));
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    return null;
  }

  async heartbeat(id: string): Promise<boolean> {
    this.calls.push(`heartbeat ${id}`);
    return this.leaseKept;
  }

  async complete(id: string, token: string): Promise<boolean> {
    this.calls.push(`complete ${id} ${token}`);
    return true;
  }

  async fail(id: string, _token: string, error: string, retry: boolean): Promise<boolean> {
    this.calls.push(`fail ${id} retry=${retry} ${error}`);
    return true;
  }
}

const options = (overrides: Partial<WorkerOptions> = {}): WorkerOptions => ({
  ...DEFAULT_WORKER_OPTIONS,
  worker: 'test-worker',
  concurrency: 1,
  waitMs: 20,
  heartbeatMs: 10,
  shutdownTimeoutMs: 2_000,
  maxBackoffMs: 20,
  ...overrides,
});

const logger = createLogger('silent');
const transientOnly = (error: unknown, spentUsd: number) => (error as Error).message === 'transient' && spentUsd === 0;
const describe_ = (error: unknown) => (error as Error).message;

async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out');
    await sleep(5);
  }
}

describe('JobWorker', () => {
  it('leases jobs, runs them and completes them with their lease token', async () => {
    const source = new FakeSource([job('a'), job('b')]);
    const ran: string[] = [];
    const worker = new JobWorker(source, async (leased) => void ran.push(leased.id), transientOnly, describe_, options(), logger);
    worker.start();
    await until(() => source.calls.filter((call) => call.startsWith('complete')).length === 2);
    await worker.stop();
    expect(ran).toEqual(['a', 'b']);
    expect(source.calls.filter((call) => call.startsWith('complete'))).toEqual(['complete a token-a', 'complete b token-b']);
  });

  it('extends the lease while a job runs and stops when the lease is lost', async () => {
    const source = new FakeSource([job('slow')]);
    const worker = new JobWorker(source, () => sleep(60), transientOnly, describe_, options(), logger);
    worker.start();
    await until(() => source.calls.some((call) => call.startsWith('complete')));
    await worker.stop();
    expect(source.calls.filter((call) => call === 'heartbeat slow').length).toBeGreaterThanOrEqual(2);

    const lost = new FakeSource([job('lost')]);
    lost.leaseKept = false;
    const second = new JobWorker(lost, () => sleep(60), transientOnly, describe_, options(), logger);
    second.start();
    await until(() => lost.calls.some((call) => call.startsWith('complete')));
    await second.stop();
    expect(lost.calls.filter((call) => call === 'heartbeat lost')).toHaveLength(1);
  });

  it('aborts a job that lost its lease before its next paid call or write', async () => {
    const source = new FakeSource([job('lost')]);
    source.leaseKept = false;
    let aborted = false;
    const worker = new JobWorker(
      source,
      async (_leased, signal) => {
        await sleep(60);
        aborted = signal.aborted;
        throwIfLeaseLost();
      },
      transientOnly,
      describe_,
      options(),
      logger,
    );
    worker.start();
    await until(() => source.calls.some((call) => call.startsWith('fail')));
    await worker.stop();
    expect(aborted).toBe(true);
    expect(source.calls).toContain('fail lost retry=false The job lost its lease; another worker may run it');
    expect(source.calls.some((call) => call.startsWith('complete'))).toBe(false);
  });

  it('asks for a retry only for transient failures that spent nothing, and not on the last attempt', async () => {
    const source = new FakeSource([
      job('network'),
      job('bug'),
      job('paid'),
      job('last', { attempts: 3, maxAttempts: 3 }),
    ]);
    const worker = new JobWorker(
      source,
      async (leased) => {
        if (leased.id === 'bug') throw new Error('bug');
        if (leased.id === 'paid') noteSpend(0.5);
        throw new Error('transient');
      },
      transientOnly,
      describe_,
      options(),
      logger,
    );
    worker.start();
    await until(() => source.calls.filter((call) => call.startsWith('fail')).length === 4);
    await worker.stop();
    expect(source.calls.filter((call) => call.startsWith('fail'))).toEqual([
      'fail network retry=true transient',
      'fail bug retry=false bug',
      'fail paid retry=false transient',
      'fail last retry=false transient',
    ]);
  });

  it('runs up to `concurrency` jobs at once', async () => {
    const source = new FakeSource([job('1'), job('2'), job('3'), job('4')]);
    let running = 0;
    let peak = 0;
    const worker = new JobWorker(
      source,
      async () => {
        running += 1;
        peak = Math.max(peak, running);
        await sleep(30);
        running -= 1;
      },
      transientOnly,
      describe_,
      options({ concurrency: 2 }),
      logger,
    );
    worker.start();
    await until(() => source.calls.filter((call) => call.startsWith('complete')).length === 4);
    await worker.stop();
    expect(peak).toBe(2);
  });

  it('keeps polling with a backoff while the backend is down', async () => {
    let failures = 0;
    const source = new FakeSource([]);
    const flaky: JobSource = {
      ...source,
      heartbeat: source.heartbeat.bind(source),
      complete: source.complete.bind(source),
      fail: source.fail.bind(source),
      nextJob: async () => {
        failures += 1;
        if (failures < 3) throw new Error('ECONNREFUSED');
        return failures === 3 ? job('after-outage') : null;
      },
    };
    const worker = new JobWorker(flaky, async () => undefined, transientOnly, describe_, options(), logger);
    worker.start();
    await until(() => source.calls.includes('complete after-outage token-after-outage'));
    await worker.stop();
  });

  it('finishes running jobs before it stops', async () => {
    const source = new FakeSource([job('long')]);
    let finished = false;
    const worker = new JobWorker(
      source,
      async () => {
        await sleep(80);
        finished = true;
      },
      transientOnly,
      describe_,
      options(),
      logger,
    );
    worker.start();
    await until(() => worker.running === 1);
    await worker.stop();
    expect(finished).toBe(true);
    expect(source.calls).toContain('complete long token-long');
  });
});
