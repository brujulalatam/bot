/**
 * Runs every scanner of the image on a folder, as if a pull request added each of its files, and exits
 * with an error unless each one finished. CI runs it inside the built image (see
 * test/fixtures/security-smoke): a version check alone does not catch a flag a tool rejects or output
 * Lyzard cannot read.
 *
 *   node dist/security/smoke.js <folder>
 */
import { readFile, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { createPathFilter, parseRepoConfig } from '@/config/repo-config';
import { runTool } from '@/security/process';
import { runSecurityScan } from '@/security/scan';

async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'));
}

async function main(root: string): Promise<number> {
  const { config } = parseRepoConfig(null);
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
  });
  let failed = 0;
  for (const tool of scan.tools) {
    // The GitHub sources need a pull request; every tool of the image must finish.
    const required = !tool.id.startsWith('github-');
    if (required && tool.status !== 'ok') failed += 1;
    const detail = tool.detail ? ` (${tool.detail})` : '';
    console.log(`${tool.status === 'ok' || !required ? 'ok  ' : 'FAIL'} ${tool.id}: ${tool.status}, ${tool.results} results, ${tool.durationMs} ms${detail}`);
  }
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
    if (failed > 0) console.error(`${failed} security tool(s) did not finish`);
    process.exit(failed > 0 ? 1 : 0);
  },
  (error: unknown) => {
    console.error(error);
    process.exit(1);
  },
);
