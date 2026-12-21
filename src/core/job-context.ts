import { AsyncLocalStorage } from 'node:async_hooks';

/** What the worker tracks about the job running in the current async context. */
export interface JobContext {
  jobId: string;
  /** Estimated Claude spend of this attempt so far. */
  spentUsd: number;
  /** Aborted when the worker loses the job's lease: another worker may be running it. */
  signal?: AbortSignal;
}

const storage = new AsyncLocalStorage<JobContext>();

export function runInJobContext<T>(jobId: string, work: (context: JobContext) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const context: JobContext = { jobId, spentUsd: 0, ...(signal ? { signal } : {}) };
  return storage.run(context, () => work(context));
}

export class LeaseLostError extends Error {
  constructor() {
    super('The job lost its lease; another worker may run it');
    this.name = 'LeaseLostError';
  }
}

/**
 * Called before paid Claude requests and writes to GitHub or Stellar: a job whose lease was lost
 * stops there instead of paying or writing in parallel with another worker. Outside a job it does nothing.
 */
export function throwIfLeaseLost(): void {
  if (storage.getStore()?.signal?.aborted) throw new LeaseLostError();
}

/** Called after every paid Claude request; outside a job (local runs, tests) it does nothing. */
export function noteSpend(usd: number): void {
  const context = storage.getStore();
  if (context) context.spentUsd += usd;
}
