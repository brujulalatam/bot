import picomatch from 'picomatch';
import type { RepoConfig } from '@/config/repo-config';
import { parsePatch } from '@/diff/patch';
import { changeAnchors } from '@/review/context';
import {
  DEPENDENCY_FILES,
  type OsvPackage,
  addedManifestLines,
  inspectPackage,
  mergeAdvisories,
  newAdvisories,
  packageCandidates,
  scanManifests,
} from '@/security/dependencies';
import { type ToolRunner, ToolTimeoutError, ToolUnavailableError } from '@/security/process';
import { CODE_SCANNERS, type ToolContext, scanCopy } from '@/security/tools';
import {
  type DependencyAdvisory,
  SCAN_SEVERITY_RANK,
  type ScanHit,
  type SecurityScan,
  type SecuritySummary,
  type SuspiciousPackage,
  type ToolRun,
} from '@/security/types';
import { createWorkspace, safeRelativePath, writeWorkspaceFile } from '@/security/workspace';

export type SecurityConfig = RepoConfig['security'];

export interface ScanFile {
  path: string;
  previousPath: string | null;
  status: string;
  patch: string | null;
}

/** Where a scan reads from; the review job backs it with the GitHub API. */
export interface ScanSource {
  /** Text of a file at the head commit; null when it is missing, binary or too large. */
  head: (path: string) => Promise<string | null>;
  /** Text of a file at the base commit (dependency manifests only). */
  base: (path: string) => Promise<string | null>;
  /** Opengrep rule files the repository keeps in `.lyzard/opengrep` on its default branch. */
  rules: () => Promise<Array<{ name: string; content: string }>>;
  /** GitHub's own results, when the app may read them; throw ToolUnavailableError otherwise. */
  codeScanning?: () => Promise<ScanHit[]>;
  dependencyReview?: () => Promise<DependencyAdvisory[]>;
}

export interface ScanSettings {
  run: ToolRunner;
  /** Lyzard's Opengrep rule pack. */
  rulesDir: string;
  /** Time limit of each tool run. */
  timeoutMs: number;
}

export interface ScanRequest {
  files: ScanFile[];
  /** The review's path filter: code and secret scanners skip what it drops (lockfiles, builds, vendored code). */
  keep: (path: string) => boolean;
  config: SecurityConfig;
  source: ScanSource;
  settings: ScanSettings;
}

/** Ids accepted in `security.skip_tools`. */
export const SECURITY_TOOL_IDS = [
  ...CODE_SCANNERS.map((scanner) => scanner.id),
  'osv-scanner',
  'guarddog',
  'github-code-scanning',
  'github-dependency-review',
];

/** Changed files fetched and scanned per review (each one is a GitHub API call). */
const MAX_FILES = 250;
const MAX_FILE_BYTES = 2_000_000;
const MAX_RULE_FILES = 20;
const MAX_RULE_BYTES = 200_000;
/** Scanners of one review running at once (the worker runs several reviews too). */
const TOOL_CONCURRENCY = 4;
const PACKAGE_CONCURRENCY = 2;
/** Lines around a change where a result still counts as on the change. */
const LINE_MARGIN = 2;

async function eachLimit<T>(items: T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await task(item as T);
    }
  });
  await Promise.all(workers);
}

function statusOf(error: unknown): Pick<ToolRun, 'status' | 'detail'> {
  if (error instanceof ToolUnavailableError) return { status: 'unavailable' };
  if (error instanceof ToolTimeoutError) return { status: 'timeout', detail: error.message };
  return { status: 'failed', detail: (error as Error).message.slice(0, 300) };
}

/** Runs one tool and records how it went; a failing tool never fails the scan. */
async function track<T>(
  runs: ToolRun[],
  id: string,
  name: string,
  task: () => Promise<{ value: T; results: number; detail?: string }>,
): Promise<T | null> {
  const started = Date.now();
  try {
    const { value, results, detail } = await task();
    runs.push({ id, name, status: 'ok', results, durationMs: Date.now() - started, ...(detail ? { detail } : {}) });
    return value;
  } catch (error) {
    runs.push({ id, name, results: 0, durationMs: Date.now() - started, ...statusOf(error) });
    return null;
  }
}

const skipped = (id: string, name: string, detail?: string): ToolRun => ({ id, name, status: 'skipped', results: 0, durationMs: 0, ...(detail ? { detail } : {}) });

/**
 * Changed lines of each file, for the changed-lines filter. Null for a file that counts as changed
 * everywhere: an added file, or one whose diff GitHub did not send.
 */
export function changedLines(files: ScanFile[]): Map<string, number[] | null> {
  const lines = new Map<string, number[] | null>();
  for (const file of files) {
    if (file.status === 'removed') continue;
    lines.set(file.path, file.status === 'added' || file.patch === null ? null : changeAnchors(parsePatch(file.patch)));
  }
  return lines;
}

export function touchesChange(hit: Pick<ScanHit, 'path' | 'startLine' | 'endLine'>, lines: Map<string, number[] | null>, margin = LINE_MARGIN): boolean {
  if (!lines.has(hit.path)) return false;
  const anchors = lines.get(hit.path);
  if (anchors === null || anchors === undefined) return true;
  return anchors.some((line) => line >= hit.startLine - margin && line <= hit.endLine + margin);
}

/** Most severe first, one entry per tool, rule and place. */
export function rankHits(hits: ScanHit[]): ScanHit[] {
  const seen = new Set<string>();
  return hits
    .filter((hit) => {
      const key = `${hit.tool}\n${hit.rule}\n${hit.path}\n${hit.startLine}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort(
      (a, b) =>
        SCAN_SEVERITY_RANK[b.severity] - SCAN_SEVERITY_RANK[a.severity] || a.path.localeCompare(b.path) || a.startLine - b.startLine,
    );
}

/** First line of a manifest that names the package, for pointing the finding at it. */
export function lineOf(text: string | undefined, name: string): number | null {
  if (!text) return null;
  const lower = name.toLowerCase();
  const lines = text.split('\n');
  const at = lines.findIndex((line) => {
    const index = line.toLowerCase().indexOf(lower);
    if (index < 0) return false;
    const before = line[index - 1] ?? ' ';
    const after = line[index + lower.length] ?? ' ';
    return !/[\w-]/.test(before) && !/[\w-]/.test(after);
  });
  return at >= 0 ? at + 1 : null;
}

export async function runSecurityScan(request: ScanRequest): Promise<SecurityScan> {
  const { config, source, settings } = request;
  const skip = new Set(config.skip_tools.map((tool) => tool.toLowerCase()));
  const ignored = config.ignore_paths.length > 0 ? picomatch(config.ignore_paths, { dot: true }) : () => false;
  const live = request.files.filter(
    (file) => file.status !== 'removed' && safeRelativePath(file.path) !== null && !ignored(file.path),
  );
  const codePaths = live.filter((file) => request.keep(file.path)).map((file) => file.path);
  const manifests = config.dependencies && !skip.has('osv-scanner') ? live.filter((file) => DEPENDENCY_FILES(file.path)) : [];

  const scanners = CODE_SCANNERS.filter((scanner) => !skip.has(scanner.id));
  const planned = scanners.map((scanner) => ({ scanner, targets: scanner.targets(codePaths) }));
  const wanted = [...new Set(planned.flatMap((plan) => plan.targets))].slice(0, MAX_FILES);

  const runs: ToolRun[] = [];
  const hits: ScanHit[] = [];
  let advisories: DependencyAdvisory[] = [];
  const packages: SuspiciousPackage[] = [];
  const workspace = await createWorkspace();
  try {
    const written = new Set<string>();
    // Files GitHub failed to serve (rate limit, permissions): their scanners say so instead of "ok".
    const unread = new Set<string>();
    const manifestText = new Map<string, string>();
    await eachLimit([...new Set([...wanted, ...manifests.map((file) => file.path)])], 8, async (path) => {
      const text = await source.head(path).catch(() => {
        unread.add(path);
        return null;
      });
      if (text === null || text.slice(0, 8000).includes('\u0000') || Buffer.byteLength(text, 'utf8') > MAX_FILE_BYTES) return;
      if (await writeWorkspaceFile(workspace.head, path, scanCopy(path, text))) {
        written.add(path);
        if (DEPENDENCY_FILES(path)) manifestText.set(path, text);
      }
    });
    const baseManifests: string[] = [];
    await eachLimit(
      manifests.filter((file) => file.status !== 'added' && written.has(file.path)),
      8,
      async (file) => {
        const text = await source.base(file.previousPath ?? file.path).catch(() => null);
        if (text !== null && (await writeWorkspaceFile(workspace.base, file.path, text))) baseManifests.push(file.path);
      },
    );

    let repoRules = false;
    if (planned.some((plan) => plan.scanner.id === 'opengrep' && plan.targets.length > 0)) {
      const rules = (await source.rules().catch(() => [])).slice(0, MAX_RULE_FILES);
      for (const rule of rules) {
        if (!/^[\w.-]+\.ya?ml$/i.test(rule.name) || rule.content.length > MAX_RULE_BYTES) continue;
        if (await writeWorkspaceFile(workspace.rules, rule.name, rule.content)) repoRules = true;
      }
    }

    const context: ToolContext = { workspace, run: settings.run, timeoutMs: settings.timeoutMs, rulesDir: settings.rulesDir, repoRules };
    const tasks: Array<() => Promise<void>> = [];
    for (const { scanner, targets } of planned) {
      const ready = targets.filter((path) => written.has(path));
      const missed = targets.filter((path) => unread.has(path)).length;
      const missedDetail = missed > 0 ? `${missed} changed file(s) could not be read from GitHub` : undefined;
      if (ready.length === 0) {
        runs.push(
          missedDetail
            ? { id: scanner.id, name: scanner.name, status: 'failed', results: 0, durationMs: 0, detail: missedDetail }
            : skipped(scanner.id, scanner.name),
        );
        continue;
      }
      tasks.push(async () => {
        const found = await track(runs, scanner.id, scanner.name, async () => {
          const result = await scanner.scan(context, ready);
          const detail = [result.detail, missedDetail].filter(Boolean).join('; ');
          return { value: result.hits, results: result.results, ...(detail ? { detail } : {}) };
        });
        if (found) hits.push(...found);
      });
    }

    let osvHead: OsvPackage[] = [];
    let osvBase: OsvPackage[] = [];
    const headManifests = manifests.map((file) => file.path).filter((path) => written.has(path));
    if (headManifests.length > 0) {
      tasks.push(async () => {
        const found = await track(runs, 'osv-scanner', 'OSV-Scanner', async () => {
          const head = await scanManifests(settings.run, workspace.head, headManifests, workspace.home, settings.timeoutMs);
          const base = await scanManifests(settings.run, workspace.base, baseManifests, workspace.home, settings.timeoutMs);
          osvHead = head;
          osvBase = base;
          const fresh = newAdvisories(head, base);
          return { value: fresh, results: fresh.length };
        });
        if (found) advisories.push(...found);
      });
    } else if (config.dependencies && !skip.has('osv-scanner')) {
      runs.push(skipped('osv-scanner', 'OSV-Scanner'));
    }

    if (config.github_alerts && source.codeScanning && !skip.has('github-code-scanning')) {
      const read = source.codeScanning;
      tasks.push(async () => {
        const found = await track(runs, 'github-code-scanning', 'GitHub code scanning', async () => {
          const alerts = await read();
          return { value: alerts, results: alerts.length };
        });
        if (found) hits.push(...found);
      });
    }
    if (config.dependencies && config.github_alerts && source.dependencyReview && manifests.length > 0 && !skip.has('github-dependency-review')) {
      const read = source.dependencyReview;
      tasks.push(async () => {
        const found = await track(runs, 'github-dependency-review', 'GitHub dependency review', async () => {
          const added = await read();
          return { value: added, results: added.length };
        });
        if (found) advisories.push(...found);
      });
    }

    await eachLimit(tasks, TOOL_CONCURRENCY, (task) => task());

    // GuardDog needs OSV's package lists, so it runs last.
    if (config.malicious_packages && !skip.has('guarddog') && config.max_package_checks > 0 && osvHead.length > 0) {
      const candidates = packageCandidates(osvHead, osvBase, addedManifestLines(request.files), config.max_package_checks);
      if (candidates.length === 0) {
        runs.push(skipped('guarddog', 'GuardDog'));
      } else {
        await track(runs, 'guarddog', 'GuardDog', async () => {
          let failed = 0;
          let missing = false;
          await eachLimit(candidates, PACKAGE_CONCURRENCY, async (candidate) => {
            if (missing) return;
            try {
              const verdict = await inspectPackage(settings.run, candidate, workspace.home, settings.timeoutMs);
              if (verdict) packages.push(verdict);
            } catch (error) {
              if (error instanceof ToolUnavailableError) missing = true;
              failed += 1;
            }
          });
          if (missing) throw new ToolUnavailableError('guarddog');
          if (failed === candidates.length) throw new Error(`could not inspect any of ${candidates.length} packages`);
          const detail = failed > 0 ? `${failed} of ${candidates.length} packages could not be inspected` : `${candidates.length} packages inspected`;
          return { value: null, results: packages.length, detail };
        });
      }
    }

    advisories = mergeAdvisories(advisories).map((advisory) => ({ ...advisory, line: lineOf(manifestText.get(advisory.manifest), advisory.name) }));
    for (const pkg of packages) pkg.line = lineOf(manifestText.get(pkg.manifest), pkg.name);
  } finally {
    await workspace.cleanup().catch(() => undefined);
  }

  const lines = changedLines(live);
  const ranked = rankHits(hits);
  const onChange = config.scope === 'changed_files' ? ranked.filter((hit) => lines.has(hit.path)) : ranked.filter((hit) => touchesChange(hit, lines));
  const order = [...SECURITY_TOOL_IDS];
  runs.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  return { hits: onChange, outside: ranked.length - onChange.length, advisories, packages, tools: runs };
}

/** What the dashboard keeps about a scan. */
export function summarizeScan(scan: SecurityScan, shown: number, confirmed: number): SecuritySummary {
  return {
    tools: scan.tools,
    hits: scan.hits.length,
    shown,
    confirmed,
    advisories: new Set(scan.advisories.map((advisory) => `${advisory.manifest}\n${advisory.name.toLowerCase()}\n${advisory.version}`)).size,
    packages: scan.packages.length,
    outside: scan.outside,
  };
}
