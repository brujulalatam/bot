import { z } from 'zod';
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

/** Where the bot's side of the API is. */
const API_PATH = '/api/v2/bot';

/** The backend refused, or what came back is not its form. `code` says why, `http_<status>` when nothing does. */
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
  /** Codes of the refusals returned to the caller instead of thrown. */
  accept?: string[];
  /** Retry network failures and 5xx/429 answers (default true). */
  retry?: boolean;
  signal?: AbortSignal;
}

/** Every answer of the API comes in this form; the bot decides by `code` and works with `data`. */
const AnswerSchema = z.object({ code: z.string(), data: z.unknown() });
type Answer<T> = { code: string; data: T };

const DEFAULT_TIMEOUT_MS = 30_000;
/** The backend holds `jobs/leases` open up to this long when there is no work. */
export const MAX_WAIT_MS = 25_000;

/** The answer in a response, or null when something in between (a proxy, an error page) answered instead. */
async function readAnswer(response: Response): Promise<Answer<unknown> | null> {
  const text = await response.text();
  const body = await Promise.resolve(text).then((raw) => JSON.parse(raw) as unknown).catch(() => null);
  return AnswerSchema.safeParse(body).data ?? null;
}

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
    const { data } = await this.request<{ job: LeasedJob | null }>('POST', '/jobs/leases', {
      body: { worker, waitMs: wait },
      timeoutMs: wait + 15_000,
      retry: false,
      ...(signal ? { signal } : {}),
    });
    return data.job;
  }

  /** Extends the lease. False when the lease was lost (it expired and the job went back to the queue). */
  heartbeat(id: string, leaseToken: string): Promise<boolean> {
    return this.held(id, 'heartbeats', { leaseToken });
  }

  complete(id: string, leaseToken: string): Promise<boolean> {
    return this.held(id, 'completion', { leaseToken });
  }

  /** Reports a failure: with `retry` the backend queues the job again with a backoff, else dead-letters it. */
  fail(id: string, leaseToken: string, error: string, retry: boolean): Promise<boolean> {
    return this.held(id, 'failure', { leaseToken, error: error.slice(0, 2000), retry });
  }

  async enqueue(job: EnqueueRequest & { dedupeKey?: string }): Promise<EnqueueResult> {
    // Without a dedupe key a retried POST the backend already applied would queue the job twice.
    return (await this.request<EnqueueResult>('POST', '/jobs', { body: job, retry: job.dedupeKey !== undefined })).data;
  }

  /** Says something about a job this worker holds. False when it no longer does. */
  private async held(id: string, what: string, body: object): Promise<boolean> {
    const { code } = await this.request('POST', `/jobs/${encodeURIComponent(id)}/${what}`, { body, accept: ['lease_lost'] });
    return code !== 'lease_lost';
  }

  // Installations.

  /** The installations an admin approved; Lyzard does nothing in any other one. */
  async enabledInstallations(): Promise<ReadonlySet<number>> {
    return new Set((await this.request<{ enabled: number[] }>('GET', '/installations')).data.enabled);
  }

  // People.

  /** The GitHub token of a person who signed in to the dashboard, or null when there is none to use. */
  async userToken(userId: number): Promise<string | null> {
    // Not retried: renewing spends a one-time token.
    const { data } = await this.request<{ token: string } | null>('POST', `/people/${userId}/tokens`, { accept: ['user_token_not_found'], retry: false });
    return data?.token ?? null;
  }

  // Project reports.

  async getReport(id: string): Promise<ProjectReport | null> {
    return (await this.request<ProjectReport | null>('GET', `/reports/${encodeURIComponent(id)}`, { accept: ['report_not_found'] })).data;
  }

  async saveReport(report: ProjectReport, ledgerKey?: string): Promise<void> {
    await this.request('PUT', `/reports/${encodeURIComponent(report.id)}`, { body: { report, ...(ledgerKey ? { ledgerKey } : {}) } });
  }

  // Report fixes.

  async getFix(id: string): Promise<{ fix: ReportFix; report: ProjectReport } | null> {
    const accept = ['fix_not_found', 'report_not_found'];
    return (await this.request<{ fix: ReportFix; report: ProjectReport } | null>('GET', `/fixes/${encodeURIComponent(id)}`, { accept })).data;
  }

  async saveFix(fix: ReportFix): Promise<void> {
    await this.request('PUT', `/fixes/${encodeURIComponent(fix.id)}`, { body: { fix } });
  }

  // Routing memory.

  async getRouting(scope: string): Promise<StoredScope> {
    return (await this.request<StoredScope>('GET', `/routing?scope=${encodeURIComponent(scope)}`)).data;
  }

  /** False when another worker saved a newer version first. */
  async putRouting(scope: string, stats: ScopeStats, revision: number): Promise<boolean> {
    const { code } = await this.request('PUT', '/routing', { body: { scope, stats, revision }, accept: ['revision_mismatch'] });
    return code !== 'revision_mismatch';
  }

  // Spend.

  async getSpend(): Promise<DailySpend> {
    return (await this.request<DailySpend>('GET', '/spend')).data;
  }

  async addSpend(usd: number): Promise<DailySpend> {
    // Not idempotent: a retry after a lost answer would count the spend twice.
    return (await this.request<DailySpend>('POST', '/spend', { body: { usd }, retry: false })).data;
  }

  // Throttles.

  async claimThrottle(key: string, intervalMs: number): Promise<boolean> {
    // Not idempotent: a retry after a lost answer would find its own claim and report it as taken.
    return (await this.request<{ claimed: boolean }>('POST', '/throttles/claims', { body: { key, intervalMs }, retry: false })).data.claimed;
  }

  async releaseThrottle(key: string): Promise<void> {
    await this.request('POST', '/throttles/releases', { body: { key } });
  }

  // Pull request statuses and the worker registry.

  async putPullStatus(status: PullStatus): Promise<void> {
    await this.request('PUT', '/pulls/status', { body: status });
  }

  async saveWorker(info: WorkerInfo): Promise<void> {
    await this.request('PUT', '/workers', { body: info, retry: false });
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
    const response = await this.fetch(`${this.baseUrl}${API_PATH}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.options.apiKey}`,
        accept: 'application/json',
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      signal,
    });
    const answer = await readAnswer(response);
    if (answer && (response.ok || options.accept?.includes(answer.code))) {
      this.lastContactAt = Date.now();
      return answer as Answer<T>;
    }
    const code = answer?.code ?? `http_${response.status}`;
    throw new BackendError(response.status, code, `backend answered ${response.status} (${code}) to ${method} ${path.split('?')[0]}`);
  }
}
