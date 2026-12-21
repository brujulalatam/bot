import { tail } from '@/core/text';
import type { Octokit, RepoRef } from '@/github/types';

export interface CiFailure {
  /** Stable id: `job:<id>` for GitHub Actions jobs, `check:<id>` for other check runs. */
  key: string;
  name: string;
  source: 'actions' | 'check';
  runId: number | null;
  failedStep: string | null;
  log: string;
  url: string | null;
}

const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);
const ANSI_ESCAPES = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, 'g');
const BOM_PREFIX = new RegExp(`^${String.fromCharCode(0xfeff)}`);
const MAX_LOG_CHARS = 14_000;

/** Removes ANSI colors and the timestamps GitHub Actions puts in front of every log line. */
export function cleanLog(raw: string): string {
  return raw
    .replace(ANSI_ESCAPES, '')
    .replace(BOM_PREFIX, '')
    .split('\n')
    .map((line) => line.replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/, '').replace(/\r$/, ''))
    .join('\n');
}

const SOURCE_EXTENSIONS =
  'ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|kts|rb|php|cs|swift|c|cc|cpp|h|hpp|vue|svelte|astro|json|ya?ml|toml|gradle|sql|sh';
const PATH_PATTERN = new RegExp(`((?:[A-Za-z]:)?[\\w@./\\\\-]*[\\w@-]\\.(?:${SOURCE_EXTENSIONS}))(?=[:(\\s'"\`),]|$)`, 'gm');

/** A line that reports a failure: a failed test or step, an error, a stack frame. */
const FAILING_LINE = /\b(?:FAIL(?:ED|URE)?|ERROR|Error|error|failed|failure|panicked|Traceback|Exception)\b|[×✗✘❯●]|##\[error\]|^\s*at\s/;
/** A line that reports something that passed: test runners list every passing file before the failures. */
const PASSING_LINE = /[✓✔√]|\bPASS(?:ED)?\b|\bok\b/;

/**
 * Repository-relative file paths mentioned in a log (stack traces, compiler errors), the ones on
 * failing lines first, then the rest, and the ones only on passing lines last: the job loads only a
 * few, and a test run names every passing test file before the one that failed.
 */
export function pathsInLog(log: string, repoName: string): string[] {
  const found = new Map<string, { rank: number; order: number }>();
  for (const line of log.split('\n')) {
    const rank = FAILING_LINE.test(line) ? 0 : PASSING_LINE.test(line) ? 2 : 1;
    for (const match of line.matchAll(PATH_PATTERN)) {
      let path = (match[1] ?? '').replace(/\\/g, '/');
      const checkout = path.indexOf(`/${repoName}/${repoName}/`);
      if (checkout !== -1) path = path.slice(checkout + repoName.length * 2 + 3);
      else if (path.startsWith('/') || /^[A-Za-z]:\//.test(path)) continue;
      path = path.replace(/^\.\//, '');
      if (path.includes('node_modules/') || path.startsWith('../') || path.startsWith('/')) continue;
      const seen = found.get(path);
      if (!seen) found.set(path, { rank, order: found.size });
      else if (rank < seen.rank) seen.rank = rank;
    }
  }
  return [...found].sort(([, a], [, b]) => a.rank - b.rank || a.order - b.order).map(([path]) => path);
}

export async function collectFailures(
  octokit: Octokit,
  repo: RepoRef,
  headSha: string,
  ownAppSlug: string,
): Promise<CiFailure[]> {
  const failures: CiFailure[] = [];

  const { data: runs } = await octokit.rest.actions.listWorkflowRunsForRepo({
    owner: repo.owner,
    repo: repo.repo,
    head_sha: headSha,
    per_page: 50,
  });
  for (const run of runs.workflow_runs) {
    if (run.status !== 'completed' || !FAILED.has(run.conclusion ?? '')) continue;
    const jobs = await octokit.paginate(octokit.rest.actions.listJobsForWorkflowRun, {
      owner: repo.owner,
      repo: repo.repo,
      run_id: run.id,
      filter: 'latest',
      per_page: 100,
    });
    for (const job of jobs) {
      if (!FAILED.has(job.conclusion ?? '')) continue;
      let log = '(logs unavailable)';
      try {
        const response = await octokit.rest.actions.downloadJobLogsForWorkflowRun({
          owner: repo.owner,
          repo: repo.repo,
          job_id: job.id,
        });
        log = typeof response.data === 'string' ? response.data : String(response.data);
      } catch {
        // Logs expire or may be unavailable for jobs that never started.
      }
      failures.push({
        key: `job:${job.id}`,
        name: `${run.name ?? 'workflow'} / ${job.name}`,
        source: 'actions',
        runId: run.id,
        failedStep: job.steps?.find((step) => FAILED.has(step.conclusion ?? ''))?.name ?? null,
        log: tail(cleanLog(log), MAX_LOG_CHARS),
        url: job.html_url ?? null,
      });
    }
  }

  const checkRuns = await octokit.paginate(octokit.rest.checks.listForRef, {
    owner: repo.owner,
    repo: repo.repo,
    ref: headSha,
    filter: 'latest',
    per_page: 100,
  });
  for (const run of checkRuns) {
    const slug = run.app?.slug;
    if (!FAILED.has(run.conclusion ?? '') || slug === 'github-actions' || slug === ownAppSlug) continue;
    const annotations = await octokit.rest.checks
      .listAnnotations({ owner: repo.owner, repo: repo.repo, check_run_id: Number(run.id), per_page: 50 })
      .then(({ data }) => data.map((note) => `${note.path}:${note.start_line} ${note.annotation_level}: ${note.message ?? ''}`))
      .catch(() => [] as string[]);
    const log = [run.output.title, run.output.summary, run.output.text, ...annotations].filter(Boolean).join('\n');
    failures.push({
      key: `check:${run.id}`,
      name: run.name,
      source: 'check',
      runId: null,
      failedStep: null,
      log: tail(log || '(no output)', MAX_LOG_CHARS),
      url: run.html_url ?? null,
    });
  }

  return failures;
}
