/**
 * Registers the Lyzard GitHub App with GitHub's manifest flow:
 *   npm run setup -- [--api-url https://api.agentbrujula.com] [--org my-org] [--name Lyzard]
 * GitHub sends webhooks to the backend (`<api>/v1/github/webhooks`) and signs dashboard users in through it
 * (`<api>/v1/code-review/auth/github/callback`). The bot's credentials go to `.env`; the backend's (webhook
 * secret and OAuth client) go to `.env.backend`, to copy into the backend's environment and then delete.
 * It only runs a local page for the browser redirect; the bot itself runs on your server.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { Octokit } from 'octokit';
import { upsertEnvContent } from '@/config/env-file';

const { values } = parseArgs({
  options: {
    'api-url': { type: 'string', default: 'https://api.agentbrujula.com' },
    org: { type: 'string' },
    name: { type: 'string', default: 'Lyzard' },
    homepage: { type: 'string', default: 'https://agentbrujula.com/lyzard' },
    port: { type: 'string', default: '3999' },
    public: { type: 'boolean', default: false },
  },
});

const apiUrl = values['api-url'].replace(/\/+$/, '');
if (!/^https:\/\//.test(apiUrl)) {
  console.error('Pass the public HTTPS URL of the backend API, for example:');
  console.error('  npm run setup -- --api-url https://api.agentbrujula.com');
  process.exit(1);
}
const webhookUrl = `${apiUrl}/v1/github/webhooks`;
const callbackUrl = `${apiUrl}/v1/code-review/auth/github/callback`;

const port = Number(values.port);
const state = randomBytes(16).toString('hex');
const manifest = {
  name: values.name,
  url: values.homepage,
  description: 'AI code reviews, CI failure analysis and one-click fixes.',
  hook_attributes: { url: webhookUrl, active: true },
  redirect_url: `http://localhost:${port}/callback`,
  callback_urls: [callbackUrl],
  request_oauth_on_install: false,
  public: values.public,
  default_permissions: {
    contents: 'write',
    pull_requests: 'write',
    issues: 'write',
    checks: 'write',
    actions: 'write',
    statuses: 'read',
    metadata: 'read',
    // Code scanning alerts (CodeQL and other SARIF uploads) feed the security scan; optional.
    security_events: 'read',
  },
  default_events: ['pull_request', 'pull_request_review_comment', 'issue_comment', 'workflow_run', 'check_run'],
};

const target = values.org
  ? `https://github.com/organizations/${encodeURIComponent(values.org)}/settings/apps/new?state=${state}`
  : `https://github.com/settings/apps/new?state=${state}`;

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Create the ${escapeHtml(values.name)} GitHub App</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 40rem; margin: 4rem auto; line-height: 1.5">
<h1>🦎 Create the ${escapeHtml(values.name)} GitHub App</h1>
<p>GitHub will ask you to confirm the app name and permissions, then send you back here.</p>
<form action="${escapeHtml(target)}" method="post">
<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
<button type="submit" style="font-size: 1.1rem; padding: .6rem 1.2rem">Create on GitHub</button>
</form>
</body></html>`;

interface Conversion {
  id: number;
  slug?: string;
  pem: string;
  webhook_secret: string | null;
  client_id: string;
  client_secret: string;
  html_url: string;
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', `http://localhost:${port}`);
  if (url.pathname === '/') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(page);
    return;
  }
  if (url.pathname !== '/callback') {
    response.writeHead(404);
    response.end();
    return;
  }
  const code = url.searchParams.get('code');
  if (!code || url.searchParams.get('state') !== state) {
    response.writeHead(400);
    response.end('Invalid callback: missing code or state mismatch.');
    return;
  }

  try {
    const { data } = await new Octokit().request('POST /app-manifests/{code}/conversions', { code });
    const app = data as unknown as Conversion;
    const envPath = '.env';
    const current = existsSync(envPath) ? readFileSync(envPath, 'utf8') : readFileSync('.env.example', 'utf8');
    writeFileSync(
      envPath,
      upsertEnvContent(current, {
        GITHUB_APP_ID: String(app.id),
        GITHUB_PRIVATE_KEY: app.pem.trim().replace(/\r?\n/g, '\\n'),
        // A new app gets its own secret for signed dashboard states and ledger keys.
        LYZARD_STATE_SECRET: randomBytes(32).toString('hex'),
      }),
      { mode: 0o600 },
    );
    // `mode` only applies to a new file: an existing `.env` gets its permissions tightened too.
    chmodSync(envPath, 0o600);
    const slug = app.slug ?? values.name.toLowerCase();
    writeFileSync(
      '.env.backend',
      upsertEnvContent('', {
        GITHUB_WEBHOOK_SECRET: app.webhook_secret ?? '',
        GITHUB_CLIENT_ID: app.client_id,
        GITHUB_CLIENT_SECRET: app.client_secret,
        GITHUB_APP_SLUG: slug,
      }),
      { mode: 0o600 },
    );
    const install = `https://github.com/apps/${slug}/installations/new`;
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(
      `<body style="font-family: system-ui, sans-serif; max-width: 40rem; margin: 4rem auto"><h1>✅ App created</h1><p>The bot's credentials are in <code>.env</code> and the backend's in <code>.env.backend</code>. Next: <a href="${escapeHtml(install)}">install it on your repositories</a>.</p></body>`,
    );
    console.log(`\n✅ Created ${app.html_url}`);
    console.log('   GITHUB_APP_ID, GITHUB_PRIVATE_KEY and LYZARD_STATE_SECRET were written to .env');
    console.log('   GITHUB_WEBHOOK_SECRET, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and GITHUB_APP_SLUG were written to .env.backend:');
    console.log("   copy them into the backend's environment, then delete the file.");
    console.log(`   Install it on your repositories: ${install}\n`);
  } catch (error) {
    response.writeHead(500);
    response.end('Could not exchange the code with GitHub. Check the terminal.');
    console.error(error);
  } finally {
    setTimeout(() => server.close(), 500);
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Open http://localhost:${port} in your browser to create the GitHub App.`);
});
