import { type App, RequestError } from 'octokit';
import { describe, expect, it } from 'vitest';
import { BackendClient } from '@/backend/client';
import { createLogger } from '@/core/logger';
import { ensureReviewLabels } from '@/jobs/request';

const logger = createLogger('silent');

/** An App whose installations hold one repository each; labels created are recorded by repository. */
function fakeApp(suspended: number[] = []) {
  const labelled: string[] = [];
  const listed: Array<number | undefined> = [];
  const octokit = {
    rest: {
      issues: {
        getLabel: async () => Promise.reject(new RequestError('Not Found', 404, { request: { method: 'GET', url: 'https://api.github.com/', headers: {} } })),
        createLabel: async ({ repo }: { repo: string }) => void labelled.push(repo),
      },
    },
  };
  const eachRepository = {
    async *iterator(query?: { installationId: number }) {
      listed.push(query?.installationId);
      if (query && suspended.includes(query.installationId)) throw new Error('This installation has been suspended');
      yield { octokit, repository: { name: `repo-${query?.installationId}`, full_name: 'x/y', owner: { login: 'x' }, archived: false } };
    },
  };
  return { app: { eachRepository } as unknown as App, labelled, listed };
}

describe('sweeps', () => {
  it('only touch the installations the backend enabled, and survive a suspended one', async () => {
    const { app, labelled, listed } = fakeApp([2]);
    await ensureReviewLabels(app, { enabledInstallations: async () => new Set([1, 2, 3]) }, logger);
    expect(listed).toEqual([1, 2, 3]);
    expect(labelled).toEqual(['repo-1', 'repo-3']);
  });

  it('touch nothing when the backend cannot say which ones are enabled', async () => {
    const { app, listed } = fakeApp();
    const fetchImpl = (async () => new Response(JSON.stringify({ status: 404, message: 'No', code: 'route_not_found', data: null }), { status: 404 })) as unknown as typeof fetch;
    const backend = new BackendClient({ baseUrl: 'http://backend.test', apiKey: 'k', logger, fetch: fetchImpl });
    await expect(ensureReviewLabels(app, backend, logger)).rejects.toThrow('route_not_found');
    expect(listed).toEqual([]);
  });
});
