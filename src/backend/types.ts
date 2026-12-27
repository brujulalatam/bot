/**
 * Wire types of the bot's side of the API (`/api/v2/bot/*` on the backend). The backend documents every
 * address in `/api/docs` and the rules of the queue in `docs/bot-api.md`; keep these in step.
 */

/** A job the worker holds a lease on. */
export interface LeasedJob {
  id: string;
  type: string;
  payload: unknown;
  /** Attempts so far, this one included. */
  attempts: number;
  maxAttempts: number;
  /** Proves the lease in every call about the job. A job leased again gets a new token. */
  leaseToken: string;
  leaseExpiresAt: string;
  serialKey: string | null;
  createdAt: string;
}

export interface EnqueueRequest {
  type: string;
  payload: unknown;
  /** Jobs with the same key never run at the same time, and run in the order they became due. */
  serialKey?: string | null;
  /** A queued job with the same key and tag is replaced instead of queued twice. */
  coalesce?: string | null;
  /** Run no earlier than this many milliseconds from now. */
  delayMs?: number;
  /** With `coalesce`: a new request also pushes the queued job's start to `delayMs` from now. */
  debounce?: boolean;
  /** Attempts before the job is dead-lettered (default 5). */
  maxAttempts?: number;
}

export interface EnqueueResult {
  id: string;
  /** True when it replaced a queued job instead of adding one. */
  coalesced: boolean;
}

export interface WorkerInfo {
  worker: string;
  appSlug: string;
  model: string;
  /** The Stellar network it records on, or `off`. */
  ledger: string;
  concurrency: number;
  running: number;
  startedAt: string;
  version: string;
}
