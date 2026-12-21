import { randomBytes } from 'node:crypto';
import { App } from 'octokit';
import type { GitHubApp } from '@/app/dispatch';
import type { ServerEnv } from '@/config/env';
import { throwIfLeaseLost } from '@/core/job-context';

export interface ConnectedGitHubApp extends GitHubApp {
  /** The App's slug, e.g. "lyzard" (mentions are `@<slug>`). */
  slug: string;
}

/**
 * The GitHub App, authenticated with its private key. It receives no HTTP webhooks: the backend
 * verifies and queues them, and the worker replays each delivery through `receive`. The webhook
 * secret below only exists because octokit needs one to set up its router; nothing is verified with it.
 */
export async function connectGitHubApp(env: Pick<ServerEnv, 'GITHUB_APP_ID' | 'privateKey'>): Promise<ConnectedGitHubApp> {
  const app = new App({
    appId: env.GITHUB_APP_ID,
    privateKey: env.privateKey,
    webhooks: { secret: randomBytes(32).toString('hex') },
  });
  const { data: info } = await app.octokit.request('GET /app');
  return {
    app,
    slug: info?.slug ?? 'lyzard',
    getInstallationOctokit: async (installationId) => {
      const octokit = await app.getInstallationOctokit(installationId);
      // A job that lost its lease must not write to GitHub while another worker runs it.
      octokit.hook.before('request', (options) => {
        if (options.method !== 'GET' && options.method !== 'HEAD') throwIfLeaseLost();
      });
      return octokit;
    },
    receive: (event) => app.webhooks.receive(event as Parameters<typeof app.webhooks.receive>[0]),
  };
}
