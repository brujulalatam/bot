import { OPENGREP_RULES_DIR } from '@/config/repo-config';
import { listDirectory } from '@/github/files';
import { type Octokit, type PrRef, type PullRequestInfo, isStatus } from '@/github/types';
import { type DependencyChange, parseDependencyReview } from '@/security/dependencies';
import { ToolUnavailableError } from '@/security/process';
import { levelSeverity, severityWord, tidyMessage } from '@/security/sarif';
import type { ScanSource } from '@/security/scan';
import type { DependencyAdvisory, ScanHit } from '@/security/types';
import { fetchRawFile } from '@/security/workspace';

interface CodeScanningAlert {
  html_url?: string;
  rule?: { id?: string | null; severity?: string | null; security_severity_level?: string | null; tags?: string[] | null; description?: string | null };
  tool?: { name?: string | null };
  most_recent_instance?: {
    location?: { path?: string; start_line?: number; end_line?: number };
    message?: { text?: string };
  };
}

/** Open code scanning alerts (CodeQL and any other SARIF upload) as hits, when GitHub has any. */
export function parseCodeScanningAlerts(alerts: CodeScanningAlert[]): ScanHit[] {
  const hits: ScanHit[] = [];
  for (const alert of alerts) {
    const location = alert.most_recent_instance?.location;
    if (!location?.path || !alert.rule?.id) continue;
    const startLine = Math.max(1, Math.trunc(location.start_line ?? 1));
    const tags = alert.rule.tags ?? [];
    const cwe = tags.map((tag) => /cwe[-/](\d+)/i.exec(tag)?.[1]).find((id) => id !== undefined);
    hits.push({
      tool: `github:${(alert.tool?.name ?? 'code-scanning').toLowerCase()}`,
      rule: alert.rule.id,
      kind: 'code',
      severity: severityWord(alert.rule.security_severity_level) ?? levelSeverity(alert.rule.severity ?? undefined) ?? 'medium',
      path: location.path,
      startLine,
      endLine: Math.max(startLine, Math.trunc(location.end_line ?? startLine)),
      message: tidyMessage(alert.most_recent_instance?.message?.text ?? alert.rule.description ?? ''),
      cwe: cwe ? `CWE-${cwe}` : null,
      url: alert.html_url ?? null,
    });
  }
  return hits;
}

/**
 * GitHub answers 403 when the app lacks the permission or the repository lacks the feature, and 404
 * when the feature is off: both mean "this source is not available here", not a failure.
 */
function unavailable(error: unknown, what: string): never {
  if (isStatus(error, 403, 404)) throw new ToolUnavailableError(what);
  throw error;
}

/** Code scanning alerts GitHub keeps for the pull request's merge ref. */
export async function fetchCodeScanningAlerts(octokit: Octokit, pr: PrRef): Promise<ScanHit[]> {
  try {
    const alerts = await octokit.paginate(octokit.rest.codeScanning.listAlertsForRepo, {
      owner: pr.owner,
      repo: pr.repo,
      ref: `refs/pull/${pr.number}/merge`,
      state: 'open',
      per_page: 100,
    });
    return parseCodeScanningAlerts(alerts as CodeScanningAlert[]);
  } catch (error) {
    return unavailable(error, 'GitHub code scanning');
  }
}

/** Vulnerable dependencies the dependency graph says the pull request adds. */
export async function fetchDependencyReview(octokit: Octokit, pr: PrRef, baseSha: string, headSha: string): Promise<DependencyAdvisory[]> {
  try {
    const { data } = await octokit.request('GET /repos/{owner}/{repo}/dependency-graph/compare/{basehead}', {
      owner: pr.owner,
      repo: pr.repo,
      basehead: `${baseSha}...${headSha}`,
    });
    return parseDependencyReview(data as DependencyChange[]);
  } catch (error) {
    return unavailable(error, 'GitHub dependency review');
  }
}

const MAX_SCANNED_FILE_BYTES = 2_000_000;
const MAX_RULE_FILE_BYTES = 200_000;

/** The commit the pull request's diff is computed from (where its branch left the base branch). */
async function mergeBase(octokit: Octokit, pr: PullRequestInfo): Promise<string> {
  try {
    const { data } = await octokit.rest.repos.compareCommits({ owner: pr.ref.owner, repo: pr.ref.repo, base: pr.baseSha, head: pr.headSha, per_page: 1 });
    return data.merge_base_commit.sha;
  } catch {
    return pr.baseSha;
  }
}

/**
 * A scan source on the GitHub API. `known` holds file texts the review already fetched at the head
 * commit; the rest are fetched raw. Base versions come from the merge base, so a dependency the base
 * branch fixed after the pull request branched off is not counted against it.
 */
export function githubScanSource(octokit: Octokit, pr: PullRequestInfo, known: Map<string, string>): ScanSource {
  let base: Promise<string> | null = null;
  return {
    head: async (path) => known.get(path) ?? fetchRawFile(octokit, pr.ref, path, pr.headSha, MAX_SCANNED_FILE_BYTES),
    base: async (path) => {
      base ??= mergeBase(octokit, pr);
      return fetchRawFile(octokit, pr.ref, path, await base, MAX_SCANNED_FILE_BYTES);
    },
    rules: async () => {
      const paths = (await listDirectory(octokit, pr.ref, OPENGREP_RULES_DIR, pr.defaultBranch)).filter((path) => /\.ya?ml$/i.test(path)).sort();
      const rules: Array<{ name: string; content: string }> = [];
      for (const path of paths.slice(0, 20)) {
        const content = await fetchRawFile(octokit, pr.ref, path, pr.defaultBranch, MAX_RULE_FILE_BYTES);
        if (content !== null) rules.push({ name: path.slice(path.lastIndexOf('/') + 1), content });
      }
      return rules;
    },
    codeScanning: () => fetchCodeScanningAlerts(octokit, pr.ref),
    dependencyReview: () => fetchDependencyReview(octokit, pr.ref, pr.baseSha, pr.headSha),
  };
}
