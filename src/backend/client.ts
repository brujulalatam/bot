import type { Logger } from '@/core/logger';
import type { EnqueueRequest, EnqueueResult, LeasedJob, WorkerInfo } from '@/backend/types';
import type { DailySpend } from '@/core/budget';
import type { PullStatus } from '@/dashboard/store';
import type { ReportFix } from '@/fix/store';
import type { ProjectReport } from '@/project/store';
import type { ScopeStats, StoredScope } from '@/routing/memory';

export interface BackendClientOptions {
  /** Base URL of the backend API, e.g. `http://127.0.0.1:5050`. */
  baseUrl: string;
  /** The shared `BOT_API_KEY`. */
  apiKey: string;
  logger: Logger;
  /** Tests pass a fake. */
  fetch?: typeof fetch;
  /** Attempts for requests that fail on the network or with a 5xx/429 (default 4). */
  attempts?: number;
  /** First retry delay in ms, doubled per attempt (default 500). */
  retryDelayMs?: number;
}

/** The backend answered with an error status. `code` is its `{ "error": "<code>" }`. */
export class BackendError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BackendError';
  }

  /** Worth retrying: the backend is restarting, overloaded or failed on its side. */
  get transient(): boolean {
    return this.status >= 500 || this.status === 429;
  }
}

interface RequestOptions {
  body?: unknown;
  timeoutMs?: number;
  /** Status codes returned to the caller instead of thrown. */
  accept?: number[];
  /** Retry network failures and 5xx/429 answers (default true). */
  retry?: boolean;
  signal?: AbortSignal;
}

interface Answer<T> {
  status: number;
  data: T;
}

const DEFAULT_TIMEOUT_MS = 30_000;
/** The backend holds `jobs/next` open up to this long when there is no work. */
export const MAX_WAIT_MS = 25_000;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });

/**
 * The worker's only way to the outside world besides GitHub, Claude and Stellar: it pulls jobs from
 * the backend and keeps every piece of state there (`Authorization: Bearer <BOT_API_KEY>`).
 */
export class BackendClient {
  private readonly baseUrl: string;
  private readonly fetch: typeof fetch;
  private readonly attempts: number;
  private readonly retryDelayMs: number;
  /** When the backend last answered with a success (or an expected status), for the health check. */
  lastContactAt = 0;

  constructor(private readonly options: BackendClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetch = options.fetch ?? fetch;
    this.attempts = Math.max(1, options.attempts ?? 4);
    this.retryDelayMs = options.retryDelayMs ?? 500;
  }

  // Jobs.

  /** Leases the next job, waiting up to `waitMs` for one. Null when there was none. */
  async nextJob(worker: string, waitMs: number, signal?: AbortSignal): Promise<LeasedJob | null> {
    const wait = Math.max(0, Math.min(MAX_WAIT_MS, waitMs));
    const answer = await this.request<{ job: LeasedJob } | null>('POST', '/v1/bot/jobs/next', {
      body: { worker, waitMs: wait },
      timeoutMs: wait + 15_000,
      accept: [204],
      retry: false,
      ...(signal ? { signal } : {}),
    });
    return answer.status === 204 || !answer.data ? null : answer.data.job;
  }

  /** Extends the lease. False when the lease was lost (it expired and the job went back to the queue). */
  async heartbeat(id: string, leaseToken: string): Promise<boolean> {
    const answer = await this.request('POST', `/v1/bot/jobs/${encodeURIComponent(id)}/heartbeat`, { body: { leaseToken }, accept: [409] });
    return answer.status !== 409;
  }

  async complete(id: string, leaseToken: string): Promise<boolean> {
    const answer = await this.request('POST', `/v1/bot/jobs/${encodeURIComponent(id)}/complete`, { body: { leaseToken }, accept: [409] });
    return answer.status !== 409;
  }

  /** Reports a failure: with `retry` the backend queues the job again with a backoff, else dead-letters it. */
  async fail(id: string, leaseToken: string, error: string, retry: boolean): Promise<boolean> {
    const answer = await this.request('POST', `/v1/bot/jobs/${encodeURIComponent(id)}/fail`, {
      body: { leaseToken, error: error.slice(0, 2000), retry },
      accept: [409],
    });
    return answer.status !== 409;
  }

  async enqueue(job: EnqueueRequest & { dedupeKey?: string }): Promise<EnqueueResult> {
    // Without a dedupe key a retried POST the backend already applied would queue the job twice.
    return (await this.request<EnqueueResult>('POST', '/v1/bot/jobs', { body: job, retry: job.dedupeKey !== undefined })).data;
  }

  // Installations.

  /** The installations an admin approved; Lyzard does nothing in any other one. */
  async enabledInstallations(): Promise<ReadonlySet<number>> {
    return new Set((await this.request<{ enabled: number[] }>('GET', '/v1/bot/installations')).data.enabled);
  }

  // People.

  /** The GitHub token of a person who signed in to the dashboard, or null when there is none to use. */
  async userToken(userId: number): Promise<string | null> {
    // Not retried: renewing spends a one-time token. A backend without the route answers 404 too.
    const answer = await this.request<{ token: string }>('POST', `/v1/bot/users/${userId}/token`, { body: {}, accept: [404], retry: false });
    return answer.status === 404 ? null : answer.data.token;
  }

  // Project reports.

  async getReport(id: string): Promise<ProjectReport | null> {
    const answer = await this.request<{ report: ProjectReport }>('GET', `/v1/bot/reports/${encodeURIComponent(id)}`, { accept: [404] });
    return answer.status === 404 ? null : answer.data.report;
  }

  async saveReport(report: ProjectReport, ledgerKey?: string): Promise<void> {
    await this.request('PUT', `/v1/bot/reports/${encodeURIComponent(report.id)}`, {
      body: { report, ...(ledgerKey ? { ledgerKey } : {}) },
    });
  }

  // Report fixes.

  async getFix(id: string): Promise<{ fix: ReportFix; report: ProjectReport } | null> {
    const answer = await this.request<{ fix: ReportFix; report: ProjectReport }>('GET', `/v1/bot/fixes/${encodeURIComponent(id)}`, { accept: [404] });
    return answer.status === 404 ? null : answer.data;
  }

  async saveFix(fix: ReportFix): Promise<void> {
    await this.request('PUT', `/v1/bot/fixes/${encodeURIComponent(fix.id)}`, { body: { fix } });
  }

  // Routing memory.

  async getRouting(scope: string): Promise<StoredScope> {
    return (await this.request<StoredScope>('GET', `/v1/bot/routing?scope=${encodeURIComponent(scope)}`)).data;
  }

  async putRouting(scope: string, stats: ScopeStats, revision: number): Promise<boolean> {
    const answer = await this.request('PUT', '/v1/bot/routing', { body: { scope, stats, revision }, accept: [409] });
    return answer.status !== 409;
  }

  // Spend.

  async getSpend(): Promise<DailySpend> {
    return (await this.request<DailySpend>('GET', '/v1/bot/spend')).data;
  }

  async addSpend(usd: number): Promise<DailySpend> {
    // Not idempotent: a retry after a lost answer would count the spend twice.
    return (await this.request<DailySpend>('POST', '/v1/bot/spend', { body: { usd }, retry: false })).data;
  }

  // Throttles.

  async claimThrottle(key: string, intervalMs: number): Promise<boolean> {
    // Not idempotent: a retry after a lost answer would find its own claim and report it as taken.
    return (await this.request<{ claimed: boolean }>('POST', '/v1/bot/throttles/claim', { body: { key, intervalMs }, retry: false })).data.claimed;
  }

  async releaseThrottle(key: string): Promise<void> {
    await this.request('POST', '/v1/bot/throttles/release', { body: { key } });
  }

  // Pull request statuses and the worker registry.

  async putPullStatus(status: PullStatus): Promise<void> {
    await this.request('PUT', '/v1/bot/pulls/status', { body: status });
  }

  async workerHeartbeat(info: WorkerInfo): Promise<void> {
    await this.request('POST', '/v1/bot/workers/heartbeat', { body: info, retry: false });
  }

  private async request<T = unknown>(method: string, path: string, options: RequestOptions = {}): Promise<Answer<T>> {
    const attempts = options.retry === false ? 1 : this.attempts;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.once<T>(method, path, options);
      } catch (error) {
        const transient = !(error instanceof BackendError) || error.transient;
        if (options.signal?.aborted || !transient || attempt >= attempts) throw error;
        this.options.logger.warn({ err: error, method, path, attempt }, 'backend request failed, retrying');
        await sleep(this.retryDelayMs * 2 ** (attempt - 1), options.signal);
      }
    }
  }

  private async once<T>(method: string, path: string, options: RequestOptions): Promise<Answer<T>> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    const response = await this.fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.options.apiKey}`,
        accept: 'application/json',
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      signal,
    });
    const text = await response.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (response.ok || options.accept?.includes(response.status)) {
      this.lastContactAt = Date.now();
      return { status: response.status, data: data as T };
    }
    const code = typeof (data as { error?: unknown } | null)?.error === 'string' ? (data as { error: string }).error : `http-${response.status}`;
    throw new BackendError(response.status, code, `backend answered ${response.status} (${code}) to ${method} ${path.split('?')[0]}`);
  }
}
