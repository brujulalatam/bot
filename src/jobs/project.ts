import type { AppDeps } from '@/app/deps';
import { type RepoConfig, routePreferences } from '@/config/repo-config';
import type { Logger } from '@/core/logger';
import { type LoadedGraph, loadCodeGraph } from '@/github/code-graph';
import { looksBinary } from '@/github/files';
import { loadRepoContext } from '@/github/repo-context';
import { type Octokit, type RepoRef, isStatus } from '@/github/types';
import { describeLlmError } from '@/llm/client';
import { type ProjectFile, type TreeEntry, projectIgnore, selectProjectFiles } from '@/project/collect';
import { type ProjectCall, type ProjectInput, fitsSinglePass, runProjectReview } from '@/project/engine';
import { type ProjectReport, type ProjectReportStore, reportLedgerEntry, reportLedgerKey } from '@/project/store';
import { createSensitivityCheck } from '@/routing/signals';

const FETCH_CONCURRENCY = 8;

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function failureMessage(error: unknown): string {
  if (isStatus(error, 404)) return 'GitHub could not find the branch or the repository (was it renamed or deleted?)';
  if (isStatus(error, 403)) return 'GitHub refused access to the repository';
  if (error instanceof Error && error.name === 'ProjectEmptyError') return error.message;
  return describeLlmError(error);
}

/**
 * Reviews a whole repository at the head of a branch and stores the report: reads the tree, picks
 * the most important files within the budget, runs the project engine through the model router and
 * records the report's digest on the ledger.
 */
export interface ProjectGraph {
  loaded: LoadedGraph;
  rank: Map<string, number>;
}

/** The code graph of the branch, or null when it is off or cannot be built (the review goes on without it). */
export async function projectGraph(
  octokit: Octokit,
  deps: AppDeps,
  repo: RepoRef,
  sha: string,
  config: RepoConfig,
  log: Logger,
): Promise<ProjectGraph | null> {
  if (!config.graph.enabled) return null;
  try {
    const loaded = await loadCodeGraph(octokit, repo, sha, deps.symbols, {
      maxFiles: config.graph.max_files,
      ignore: projectIgnore(config),
      keepContents: true,
    });
    if (!loaded) return null;
    log.info({ graphFiles: loaded.graph.files.size, fetched: loaded.fetched }, 'code graph');
    return { loaded, rank: loaded.graph.rank() };
  } catch (error) {
    log.warn({ err: error }, 'could not build the code graph');
    return null;
  }
}

/** Characters of the repository map every part of a project review sees. */
const REPO_MAP_CHARS = 24_000;

/**
 * What the graph adds to a project review: a map of the most central files (in one pass, only those
 * it did not read) and a grouping that keeps files that depend on each other in the same part.
 */
function graphHints(graph: ProjectGraph, files: ProjectFile[]): Pick<ProjectInput, 'repoMap' | 'groupOf'> {
  const read = new Set(files.map((file) => file.path));
  const single = fitsSinglePass(files);
  const central = [...graph.rank]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([path]) => path)
    .filter((path) => !single || !read.has(path));
  const groups = new Map(graph.loaded.graph.communities(read).flatMap((members, index) => members.map((path) => [path, index] as const)));
  const repoMap = graph.loaded.graph.repoMap(central, REPO_MAP_CHARS);
  return { ...(repoMap ? { repoMap } : {}), groupOf: (path) => groups.get(path) ?? Number.MAX_SAFE_INTEGER };
}

export async function runProjectJob(octokit: Octokit, deps: AppDeps, store: ProjectReportStore, report: ProjectReport): Promise<void> {
  const repo = { owner: report.owner, repo: report.repo };
  const log = deps.logger.child({ repo: `${report.owner}/${report.repo}`, job: 'project', report: report.id });
  // Saves go to the backend one after another, in order, so a late progress update never overwrites
  // the final report. Progress updates are not awaited; the final ones are.
  let saving: Promise<void> = Promise.resolve();
  let ledgerKey: string | undefined;
  const update = (changes: Partial<ProjectReport>): Promise<void> => {
    Object.assign(report, changes);
    const snapshot = structuredClone(report);
    const key = ledgerKey;
    saving = saving.then(() => store.save(snapshot, key)).catch((error: unknown) => log.warn({ err: error }, 'could not save the project report'));
    return saving;
  };

  try {
    void update({ status: 'running', progress: { step: 'collecting', part: 0, parts: 0 } });
    const { data: info } = await octokit.rest.repos.get(repo);
    const { data: branch } = await octokit.rest.repos.getBranch({ ...repo, branch: report.branch });
    const sha = branch.commit.sha;
    void update({ sha });

    // Configuration and guidelines come from the default branch, like for pull requests.
    const context = await loadRepoContext(octokit, repo, info.default_branch);
    const { data: tree } = await octokit.rest.git.getTree({ ...repo, tree_sha: sha, recursive: 'true' });
    if (tree.truncated) log.warn('the repository tree is too large; GitHub returned part of it');
    const entries: TreeEntry[] = tree.tree.flatMap((entry) =>
      entry.type === 'blob' && entry.path && entry.sha ? [{ path: entry.path, sha: entry.sha, size: entry.size ?? 0 }] : [],
    );
    const graph = await projectGraph(octokit, deps, repo, sha, context.config, log);
    const selection = selectProjectFiles(entries, context.config, context.config.project.max_context_chars, graph?.rank);
    const fetched = await mapLimit(selection.selected, FETCH_CONCURRENCY, async (entry): Promise<ProjectFile | null> => {
      const known = graph?.loaded.contents.get(entry.path);
      if (known !== undefined) return { path: entry.path, content: known };
      const { data } = await octokit.rest.git.getBlob({ ...repo, file_sha: entry.sha });
      const content = Buffer.from(data.content, data.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
      return looksBinary(content) ? null : { path: entry.path, content };
    });
    const files = fetched.filter((file): file is ProjectFile => file !== null);
    if (files.length === 0) {
      const error = new Error('There is no source code to review on this branch.');
      error.name = 'ProjectEmptyError';
      throw error;
    }
    void update({
      coverage: {
        filesRead: files.length,
        filesTotal: selection.candidates.length,
        charsRead: files.reduce((total, file) => total + file.content.length, 0),
        charsTotal: selection.candidateChars,
      },
    });

    const scope = `${report.owner}/${report.repo}`.toLowerCase();
    const preferences = routePreferences(context.config, 'project');
    const call: ProjectCall = (signals, attempt, usageOf, check) =>
      deps.router.run(scope, signals, preferences, { attempt, usageOf, ...(check ? { check } : {}) });
    const run = await runProjectReview(
      deps.llm,
      call,
      {
        repository: `${report.owner}/${report.repo}`,
        branch: report.branch,
        sha,
        tree: selection.candidates.map((entry) => entry.path),
        files,
        rules: context.rules,
        docs: context.docs,
        language: report.language,
        isSensitive: createSensitivityCheck(context.config.routing.sensitive_paths),
        ...(graph ? graphHints(graph, files) : {}),
      },
      (progress) => void update({ progress: { step: progress.stage, part: progress.part, parts: progress.parts } }),
    );
    void update({ result: run.result, usage: run.usage, progress: { step: 'recording', part: run.parts, parts: run.parts } });
    if (run.skipped.length > 0) {
      // Parts whose answer stayed unusable: the coverage line counts only what the report covers.
      const skipped = new Set(run.skipped);
      const covered = files.filter((file) => !skipped.has(file.path));
      void update({
        coverage: {
          filesRead: covered.length,
          filesTotal: selection.candidates.length,
          charsRead: covered.reduce((total, file) => total + file.content.length, 0),
          charsTotal: selection.candidateChars,
        },
      });
      log.warn({ skippedFiles: skipped.size }, 'project review skipped parts with unusable answers');
    }

    if (deps.ledger) {
      try {
        const key = reportLedgerKey(report, deps.stateSecret);
        const receipt = await deps.ledger.write(key, reportLedgerEntry(report));
        ledgerKey = key.toString('hex');
        report.anchor = {
          network: deps.ledger.network,
          seq: receipt.seq,
          txUrl: receipt.txHash ? deps.ledger.txUrl(receipt.txHash) : null,
        };
      } catch (error) {
        log.warn({ err: error }, 'could not record the report on the ledger');
      }
    }
    await update({ status: 'done', progress: null, finishedAt: new Date().toISOString() });
    log.info({ findings: run.result.findings.length, parts: run.parts, costUsd: run.usage.costUsd }, 'project review done');
  } catch (error) {
    log.error({ err: error }, 'project review failed');
    await update({ status: 'failed', progress: null, error: failureMessage(error), finishedAt: new Date().toISOString() });
  }
}
