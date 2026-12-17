import { AsyncLocalStorage } from 'node:async_hooks';

/** What the worker tracks about the job running in the current async context. */
export interface JobContext {
  jobId: string;
  /** Estimated Claude spend of this attempt so far. */
  spentUsd: number;
}

const storage = new AsyncLocalStorage<JobContext>();

export function runInJobContext<T>(jobId: string, work: (context: JobContext) => Promise<T>): Promise<T> {
  const context: JobContext = { jobId, spentUsd: 0 };
  return storage.run(context, () => work(context));
}

/** Called after every paid Claude request; outside a job (local runs, tests) it does nothing. */
export function noteSpend(usd: number): void {
  const context = storage.getStore();
  if (context) context.spentUsd += usd;
}
