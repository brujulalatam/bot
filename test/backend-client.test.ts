import { describe, expect, it } from 'vitest';
import { BackendClient, BackendError } from '@/backend/client';
import { BackendJobEnqueuer, withDedupeScope } from '@/backend/stores';
import { createLogger } from '@/core/logger';
import { mergeJob, reviewJob } from '@/jobs/catalog';

interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A fetch that answers from a script and records every request. */
function fakeFetch(answers: Array<{ status: number; body?: unknown } | Error>) {
  const sent: Sent[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({
      method: init?.method ?? 'GET',
      url: String(input),
      headers: init?.headers as Record<string, string>,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    });
    const answer = answers.shift() ?? { status: 500 };
    if (answer instanceof Error) throw answer;
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status });
  }) as typeof fetch;
  return { sent, fetchImpl };
}

const client = (fetchImpl: typeof fetch) =>
  new BackendClient({ baseUrl: 'http://backend.test/', apiKey: 'bot-key', logger: createLogger('silent'), fetch: fetchImpl, retryDelayMs: 1 });

describe('BackendClient', () => {
  it('authenticates with the bot key and leases a job with a long poll', async () => {
    const leased = { id: '42', type: 'pr.review', payload: {}, attempts: 1, maxAttempts: 3, leaseToken: 't', leaseExpiresAt: '', serialKey: null, createdAt: '' };
    const { sent, fetchImpl } = fakeFetch([{ status: 200, body: { job: leased } }, { status: 204 }]);
    const backend = client(fetchImpl);
    expect(await backend.nextJob('w1', 60_000)).toEqual(leased);
    expect(await backend.nextJob('w1', 10_000)).toBeNull();
    expect(sent[0]).toMatchObject({ method: 'POST', url: 'http://backend.test/v1/bot/jobs/next', body: { worker: 'w1', waitMs: 25_000 } });
    expect(sent[0]!.headers.authorization).toBe('Bearer bot-key');
    expect(backend.lastContactAt).toBeGreaterThan(0);
  });

  it('asks once for a person\'s token, and takes 404 as none', async () => {
    const { sent, fetchImpl } = fakeFetch([{ status: 200, body: { token: 'ghu_x', login: 'ana' } }, { status: 404, body: { error: 'not-authorized' } }, { status: 503 }]);
    const backend = client(fetchImpl);
    expect(await backend.userToken(7)).toBe('ghu_x');
    expect(sent[0]).toMatchObject({ method: 'POST', url: 'http://backend.test/v1/bot/users/7/token' });
    expect(await backend.userToken(7)).toBeNull();
    await expect(backend.userToken(7)).rejects.toThrow('503');
    expect(sent).toHaveLength(3);
  });

  it('reports a lost lease as false instead of throwing', async () => {
    const { fetchImpl } = fakeFetch([{ status: 409, body: { error: 'lease-lost' } }, { status: 200, body: { status: 'done' } }]);
    const backend = client(fetchImpl);
    expect(await backend.heartbeat('42', 't')).toBe(false);
    expect(await backend.complete('42', 't')).toBe(true);
  });

  it('retries network failures and 5xx answers, but not other errors', async () => {
    const { sent, fetchImpl } = fakeFetch([new TypeError('fetch failed'), { status: 503 }, { status: 200, body: { day: '2026-12-17', spentUsd: 1.5 } }]);
    expect(await client(fetchImpl).getSpend()).toEqual({ day: '2026-12-17', spentUsd: 1.5 });
    expect(sent).toHaveLength(3);

    const refused = fakeFetch([{ status: 401, body: { error: 'unauthorized' } }]);
    const refusedClient = client(refused.fetchImpl);
    const error = await refusedClient.getSpend().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BackendError);
    expect(error).toMatchObject({ status: 401, code: 'unauthorized', transient: false });
    expect(refused.sent).toHaveLength(1);
    // An error answer is no sign of a healthy worker.
    expect(refusedClient.lastContactAt).toBe(0);
  });

  it('does not retry writes the backend may have applied before the answer was lost', async () => {
    const spend = fakeFetch([new TypeError('fetch failed')]);
    await expect(client(spend.fetchImpl).addSpend(1)).rejects.toThrow('fetch failed');
    expect(spend.sent).toHaveLength(1);

    const claim = fakeFetch([new TypeError('fetch failed')]);
    await expect(client(claim.fetchImpl).claimThrottle('sweep', 1000)).rejects.toThrow('fetch failed');
    expect(claim.sent).toHaveLength(1);
  });

  it('returns null for a report the backend does not have', async () => {
    const { fetchImpl } = fakeFetch([{ status: 404, body: { error: 'not-found' } }]);
    expect(await client(fetchImpl).getReport('nope')).toBeNull();
  });

  it('sends the routing revision and maps a conflict to false', async () => {
    const { sent, fetchImpl } = fakeFetch([{ status: 409, body: { error: 'revision-mismatch' } }]);
    const stats = { history: { fast: [true] }, raised: null, updatedAt: '2026-12-17T00:00:00.000Z' };
    expect(await client(fetchImpl).putRouting('acme/app|review', stats, 4)).toBe(false);
    expect(sent[0]).toMatchObject({ method: 'PUT', body: { scope: 'acme/app|review', stats, revision: 4 } });
  });
});

describe('BackendJobEnqueuer', () => {
  it('derives dedupe keys from the delivery and what each job is, so a retried delivery queues nothing twice', async () => {
    const { sent, fetchImpl } = fakeFetch(Array.from({ length: 6 }, () => ({ status: 201, body: { id: '1', coalesced: false } })));
    const jobs = new BackendJobEnqueuer(client(fetchImpl));
    const pr = { owner: 'Acme', repo: 'App', number: 7 };
    const route = () =>
      withDedupeScope('delivery-1', async () => {
        await jobs.enqueue(reviewJob(1, pr));
        await jobs.enqueue(mergeJob(1, pr));
        await jobs.enqueue(mergeJob(1, { ...pr, number: 8 }));
      });
    await route();
    await route();
    const keys = sent.map((request) => (request.body as { dedupeKey: string }).dedupeKey);
    expect(keys.slice(0, 3)).toEqual([
      'delivery-1|pr.review|acme/app#7|review|1',
      'delivery-1|pr.merge|acme/app#7|merge|1',
      'delivery-1|pr.merge|acme/app#8|merge|1',
    ]);
    expect(keys.slice(3)).toEqual(keys.slice(0, 3));
    expect(sent[1]!.body).toMatchObject({ type: 'pr.merge', serialKey: 'acme/app#7', coalesce: 'merge', delayMs: 20_000, debounce: true });

    // Outside a delivery (the startup sweep, say) there is no dedupe key.
    await jobs.enqueue(reviewJob(1, pr)).catch(() => undefined);
    expect((sent.at(-1)!.body as { dedupeKey?: string }).dedupeKey).toBeUndefined();
  });
});
