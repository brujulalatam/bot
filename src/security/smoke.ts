/**
 * Runs every scanner of the image on a folder, as if a pull request added each of its files, and exits
 * with an error unless each one finished. CI runs it inside the built image (see
 * test/fixtures/security-smoke): a version check alone does not catch a flag a tool rejects or output
 * Lyzard cannot read. It also listens on the port the fixture's remote Terraform modules name and fails
 * if any tool connects to it: no tool may fetch what a pull request points at.
 *
 *   node dist/security/smoke.js <folder>
 */
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, relative, sep } from 'node:path';
import { createPathFilter, parseRepoConfig } from '@/config/repo-config';
import { runTool } from '@/security/process';
import { runSecurityScan } from '@/security/scan';

async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'));
}

/** The port test/fixtures/security-smoke/main.tf names in its remote module sources. */
const MODULE_PORT = 47123;

/** Counts connections to the module sources' port; any protocol counts (HTTP, git, the registry's HTTPS). */
async function watchModuleSources(): Promise<{ connections: () => number; close: () => Promise<void> }> {
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(MODULE_PORT, '127.0.0.1', () => resolve());
  });
  return { connections: () => connections, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

async function main(root: string): Promise<number> {
  const { config } = parseRepoConfig(null);
  const moduleSources = await watchModuleSources();
  const files = (await listFiles(root)).map((path) => ({ path, previousPath: null, status: 'added', patch: null }));
  const scan = await runSecurityScan({
    files,
    keep: createPathFilter(config),
    config: config.security,
    source: {
      head: (path) => readFile(join(root, ...path.split('/')), 'utf8').catch(() => null),
      base: async () => null,
      rules: async () => [],
    },
    settings: { run: runTool, rulesDir: process.env.LYZARD_SECURITY_RULES_DIR ?? join(process.cwd(), 'security-rules'), timeoutMs: 240_000 },
  }).finally(() => moduleSources.close());
  let failed = 0;
  for (const tool of scan.tools) {
    // The GitHub sources need a pull request; every tool of the image must finish.
    const required = !tool.id.startsWith('github-');
    if (required && tool.status !== 'ok') failed += 1;
    const detail = tool.detail ? ` (${tool.detail})` : '';
    console.log(`${tool.status === 'ok' || !required ? 'ok  ' : 'FAIL'} ${tool.id}: ${tool.status}, ${tool.results} results, ${tool.durationMs} ms${detail}`);
  }
  const fetched = moduleSources.connections();
  if (fetched > 0) failed += 1;
  console.log(`${fetched === 0 ? 'ok  ' : 'FAIL'} remote module sources: ${fetched} connection(s) to 127.0.0.1:${MODULE_PORT}`);
  console.log(`${scan.hits.length} hits, ${scan.advisories.length} advisories, ${scan.packages.length} suspicious packages`);
  return failed;
}

const root = process.argv[2];
if (!root) {
  console.error('Usage: node dist/security/smoke.js <folder>');
  process.exit(2);
}
main(root).then(
  (failed) => {
    if (failed > 0) console.error(`${failed} smoke check(s) failed`);
    process.exit(failed > 0 ? 1 : 0);
  },
  (error: unknown) => {
    console.error(error);
    process.exit(1);
  },
);
