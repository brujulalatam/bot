import { type PrJobContext, dashboardContext, renderOptions, repositoryScope } from '@/app/deps';
import { type RepoConfig, createPathFilter, matchesBranch, routePreferences } from '@/config/repo-config';
import type { DashboardState, ReviewState, StoredFinding } from '@/dashboard/state';
import { loadDashboard, saveDashboard } from '@/dashboard/store';
import { type CheckRunAction, REVIEW_AGAIN_ACTION, completeCheckRun, startCheckRun } from '@/github/checks';
import { loadCodeGraph } from '@/github/code-graph';
import { type PrFile, changedSince, getFileText, listPrFiles, looksBinary } from '@/github/files';
import { loadRepoContext } from '@/github/repo-context';
import { resolveThreads } from '@/github/threads';
import { type Octokit, type PullRequestInfo, fetchPullRequest } from '@/github/types';
import { SEVERITY_RANK, messagesFor } from '@/i18n/messages';
import { describeLlmError } from '@/llm/client';
import type { Logger } from '@/core/logger';
import { sanitizeModelText } from '@/core/text';
import { parsePatch } from '@/diff/patch';
import { type SourceFile, changeAnchors } from '@/review/context';
import { type ReviewInput, reviewQualityProblem, runReview, verdictFor } from '@/review/engine';
import { type IncrementalPlan, mergeChecks, mergeWalkthrough, planIncremental } from '@/review/incremental';
import { relatedSection, relatedUsages, usedDefinitions, usedDefinitionsSection } from '@/review/related';
import { postInlineComments } from '@/review/inline';
import { renderSummarySection, upsertSummarySection } from '@/review/summary';
import { pruneActions } from '@/jobs/prune';
import type { TaskSignals } from '@/routing/router';
import { createSensitivityCheck, diffStats } from '@/routing/signals';
import { scannerFindings } from '@/security/findings';
import { githubScanSource } from '@/security/github';
import { runSecurityScan, summarizeScan } from '@/security/scan';
import { SCAN_SEVERITY_RANK, type SecurityScan } from '@/security/types';

export type ReviewTrigger = 'auto' | 'manual';

const MAX_CONTENT_FILES = 40;
const MAX_CONTENT_BYTES = 200_000;

export function skipReason(pr: PullRequestInfo, config: RepoConfig, state: DashboardState): string | null {
  if (!config.review.enabled) return 'reviews are disabled in .lyzard.yml';
  if (!config.review.auto) return 'automatic reviews are off';
  if (state.paused) return 'paused on this pull request';
  if (pr.draft && !config.review.drafts) return 'draft pull request';
  if (pr.labels.includes(config.review.skip_label)) return `labeled ${config.review.skip_label}`;
  if (config.review.ignore_authors.includes(pr.author)) return `author ${pr.author} is ignored`;
  if (!matchesBranch(config, pr.baseRef)) return `base branch ${pr.baseRef} is not reviewed`;
  return null;
}

/** Changed files with their diff and, for the biggest changes, the full new content. */
export async function collectSourceFiles(octokit: Octokit, pr: PullRequestInfo, config: RepoConfig, listed?: PrFile[]): Promise<SourceFile[]> {
  const keep = createPathFilter(config);
  const files = (listed ?? (await listPrFiles(octokit, pr.ref))).filter((file) => keep(file.path));
  const withContent = new Set(
    files
      .filter((file) => file.status !== 'removed' && file.patch !== null)
      .sort((a, b) => b.additions + b.deletions - (a.additions + a.deletions))
      .slice(0, MAX_CONTENT_FILES)
      .map((file) => file.path),
  );

  const sources: SourceFile[] = [];
  for (const file of files) {
    let content: string | null = null;
    if (withContent.has(file.path)) {
      const text = await getFileText(octokit, pr.ref, file.path, pr.headSha);
      if (text !== null && text.length <= MAX_CONTENT_BYTES && !looksBinary(text)) content = text;
    }
    sources.push({ path: file.path, previousPath: file.previousPath, status: file.status, patch: file.patch, content });
  }
  return sources;
}

function blankReview(sha: string): ReviewState {
  return {
    sha,
    at: new Date().toISOString(),
    verdict: 'approve',
    summary: '',
    findings: [],
    resolvedSinceLast: 0,
    checks: [],
    usage: null,
    error: null,
    note: null,
  };
}

/** `flagged`: files where the security scan found something high or critical, routed like sensitive ones. */
export function reviewSignals(files: SourceFile[], config: RepoConfig, flagged: Set<string> = new Set()): TaskSignals {
  const sensitive = createSensitivityCheck(config.routing.sensitive_paths);
  const stats = diffStats(files, (path) => sensitive(path) || flagged.has(path));
  return {
    task: 'review',
    files: stats.files,
    codeFiles: stats.codeFiles,
    changedLines: stats.changedLines,
    sensitiveFiles: stats.sensitiveFiles,
    contextChars: Math.min(stats.chars, config.review.max_context_chars),
    writesCode: false,
  };
}

/**
 * The code outside the pull request that uses what it changes, and the definitions it uses there,
 * found through the code graph. Best effort: a graph that cannot be built only means a review
 * without those sections.
 */
async function relatedContext(
  octokit: Octokit,
  info: PullRequestInfo,
  config: RepoConfig,
  context: PrJobContext,
  allFiles: SourceFile[],
  sent: SourceFile[],
  log: Logger,
): Promise<string> {
  if (!config.graph.enabled) return '';
  try {
    const keep = createPathFilter(config);
    const overrides = new Map<string, string | null>();
    for (const file of allFiles) {
      if (file.status === 'removed') overrides.set(file.path, null);
      else if (file.content !== null) overrides.set(file.path, file.content);
    }
    const loaded = await loadCodeGraph(octokit, info.ref, info.headSha, context.deps.symbols, {
      maxFiles: config.graph.max_files,
      ignore: (path) => !keep(path),
      overrides,
    });
    if (!loaded) return '';
    const changed = sent
      .filter((file) => file.patch !== null && file.status !== 'removed')
      .map((file) => ({ path: file.path, changedLines: changeAnchors(parsePatch(file.patch!)) }));
    const inPullRequest = new Set(allFiles.map((file) => file.path));
    const usages = await relatedUsages(loaded.graph, changed, inPullRequest, loaded.read);
    const changedText = sent
      .flatMap((file) => (file.patch ?? '').split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')))
      .join('\n');
    const definitions = await usedDefinitions(loaded.graph, changed.map((source) => source.path), inPullRequest, loaded.read, changedText);
    log.info({ graphFiles: loaded.graph.files.size, fetched: loaded.fetched, related: usages.length, used: definitions.length }, 'code graph');
    return [usedDefinitionsSection(definitions), relatedSection(usages)].filter((section) => section !== '').join('\n\n');
  } catch (error) {
    log.warn({ err: error }, 'could not build the code graph');
    return '';
  }
}

/** What an automatic review after a push can skip: files unchanged since the last good review. */
async function incrementalPlan(
  octokit: Octokit,
  info: PullRequestInfo,
  config: RepoConfig,
  previous: ReviewState | null,
  trigger: ReviewTrigger,
  files: SourceFile[],
): Promise<IncrementalPlan | null> {
  if (trigger !== 'auto' || !config.review.incremental) return null;
  if (!previous || previous.error || previous.sha === info.headSha || !previous.reviewedFiles) return null;
  const changed = await changedSince(octokit, info.ref, previous.sha, info.headSha);
  return changed === null ? null : planIncremental(files, changed, previous);
}

export function reviewedPaths(files: SourceFile[], omitted: string[]): string[] {
  const skipped = new Set(omitted);
  return files.filter((file) => !skipped.has(file.path)).map((file) => file.path);
}

/**
 * Runs the security scanners on the pull request's files. Best effort: a scan that cannot run only
 * means a review without its results.
 */
async function securityScan(
  context: PrJobContext,
  info: PullRequestInfo,
  config: RepoConfig,
  listed: PrFile[],
  sources: SourceFile[],
  log: Logger,
): Promise<SecurityScan | null> {
  const settings = context.deps.security;
  if (!settings || !config.security.enabled) return null;
  try {
    const known = new Map(sources.filter((file) => file.content !== null).map((file) => [file.path, file.content!]));
    const scan = await runSecurityScan({
      files: listed,
      keep: createPathFilter(config),
      config: config.security,
      source: githubScanSource(context.octokit, info, known),
      settings,
    });
    log.info(
      {
        tools: Object.fromEntries(scan.tools.map((tool) => [tool.id, tool.status === 'ok' ? tool.results : tool.status])),
        hits: scan.hits.length,
        outside: scan.outside,
        advisories: scan.advisories.length,
        packages: scan.packages.length,
      },
      'security scan',
    );
    return scan;
  } catch (error) {
    log.warn({ err: error }, 'security scan failed');
    return null;
  }
}

function checkRunSummary(findings: StoredFinding[], m: ReturnType<typeof messagesFor>): string {
  if (findings.length === 0) return '';
  return findings
    .map((finding) => `- ${m.severity[finding.severity]} — ${sanitizeModelText(finding.title)} (\`${finding.path}:${finding.startLine}\`)`)
    .join('\n');
}

export async function reviewPullRequest(context: PrJobContext, trigger: ReviewTrigger): Promise<void> {
  const { octokit, pr, deps } = context;
  const log = deps.logger.child({ pr: `${pr.owner}/${pr.repo}#${pr.number}`, job: 'review', trigger });
  const info = await fetchPullRequest(octokit, pr);
  if (info.state !== 'open') return;

  const repoContext = await loadRepoContext(octokit, pr, info.defaultBranch);
  const { config } = repoContext;
  const m = messagesFor(config.language);
  const dashboard = dashboardContext(context);
  const handle = await loadDashboard(dashboard);
  const render = renderOptions(context, config, info.headSha);
  const checkActions: CheckRunAction[] = [
    { label: m.checkRunAction.label, description: m.checkRunAction.description, identifier: REVIEW_AGAIN_ACTION },
  ];

  if (trigger === 'auto') {
    const reason = skipReason(info, config, handle.state);
    if (reason) {
      log.info({ reason }, 'review skipped');
      return;
    }
    if (handle.state.review?.sha === info.headSha && !handle.state.review.error) {
      log.info('commit already reviewed');
      return;
    }
  } else if (!config.review.enabled) {
    log.info('review requested but reviews are disabled');
    return;
  }

  const isNewPush = handle.state.review !== null && handle.state.review.sha !== info.headSha;
  if (handle.state.ci && handle.state.ci.sha !== info.headSha) handle.state.ci = null;
  handle.state.reviewingSha = info.headSha;
  handle.state.configError = repoContext.configError;
  await saveDashboard(dashboard, handle, render, { reposition: config.dashboard.reposition && isNewPush });

  let checkRunId: number | null = null;
  try {
    checkRunId = await startCheckRun(octokit, pr, info.headSha);
  } catch (error) {
    log.warn({ err: error }, 'could not create the check run (missing checks permission?)');
  }

  const finishCheckRun = async (findings: StoredFinding[], summary: string): Promise<void> => {
    if (!checkRunId) return;
    const blocking = findings.filter((finding) => config.review.block_on.includes(finding.severity));
    await completeCheckRun(
      octokit,
      pr,
      checkRunId,
      blocking.length > 0 ? 'failure' : 'success',
      blocking.length > 0 ? m.checkRunTitle.blocked(blocking.length) : m.checkRunTitle.passed,
      checkRunSummary(blocking, m) || sanitizeModelText(summary),
      checkActions,
    );
  };

  try {
    const listed = await listPrFiles(octokit, info.ref);
    const keepPath = createPathFilter(config);
    const allFiles = await collectSourceFiles(octokit, info, config, listed);
    const scan = await securityScan(context, info, config, listed, allFiles, log);
    const scanned = scan ? scannerFindings(scan, m, config.review.min_severity) : [];
    if (allFiles.every((file) => file.patch === null)) {
      // Nothing for Claude to read (only lockfiles, binaries or ignored files); the scan may still
      // have found vulnerable or malicious dependencies.
      handle.state.review = {
        ...blankReview(info.headSha),
        note: m.nothingToReview,
        findings: scanned,
        verdict: verdictFor(scanned),
        ...(scan ? { security: summarizeScan(scan, 0, 0) } : {}),
      };
      handle.state.reviewingSha = null;
      await saveDashboard(dashboard, handle, render);
      if (scanned.length > 0) await finishCheckRun(scanned, m.nothingToReview);
      else if (checkRunId) {
        await completeCheckRun(octokit, pr, checkRunId, 'skipped', m.checkRunTitle.skipped, m.nothingToReview, checkActions);
      }
      return;
    }

    // Findings of the scan itself are recomputed on every review: never carried or shown to Claude.
    const previousReview = handle.state.review
      ? { ...handle.state.review, findings: handle.state.review.findings.filter((finding) => !finding.scanner) }
      : null;
    const flagged = new Set(
      (scan?.hits ?? []).filter((hit) => SCAN_SEVERITY_RANK[hit.severity] >= SCAN_SEVERITY_RANK.high).map((hit) => hit.path),
    );
    const plan = await incrementalPlan(octokit, info, config, previousReview, trigger, allFiles);
    const sinceShort = previousReview?.sha.slice(0, 7) ?? '';
    let summary: string;
    let walkthrough: Array<{ path: string; change: string }>;
    let findings: StoredFinding[];

    if (plan && previousReview && plan.files.every((file) => file.patch === null)) {
      // Nothing reviewable changed since the last review (a merge of the base branch, an empty
      // commit): its findings stand, without a call to Claude.
      const resolved = plan.previous.filter((finding) => finding.status === 'open');
      await resolveThreads(
        octokit,
        pr,
        resolved.filter((finding) => finding.inlineCommentId !== null).map((finding) => finding.inlineCommentId!),
      ).catch((error: unknown) => log.warn({ err: error }, 'could not resolve fixed review threads'));
      findings = [...plan.carried, ...scanned].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
      summary = previousReview.summary;
      walkthrough = mergeWalkthrough(previousReview.walkthrough, [], plan.unchanged);
      handle.state.review = {
        ...previousReview,
        sha: info.headSha,
        at: new Date().toISOString(),
        verdict: verdictFor(findings),
        findings,
        resolvedSinceLast: resolved.length,
        usage: null,
        error: null,
        note: m.carriedForwardNote(sinceShort),
        walkthrough,
        reviewedFiles: allFiles.map((file) => file.path),
        security: scan ? summarizeScan(scan, 0, 0) : undefined,
      };
      log.info({ carried: findings.length }, 'nothing reviewable changed since the last review');
    } else {
      const files = plan ? plan.files : allFiles;
      const previousFindings = plan ? plan.previous : (previousReview?.findings ?? []);
      const related = await relatedContext(octokit, info, config, context, allFiles, files, log);
      const input: ReviewInput = {
        title: info.title,
        description: info.body,
        author: info.author,
        baseRef: info.baseRef,
        headRef: info.headRef,
        headSha: info.headSha,
        files,
        rules: repoContext.rules,
        docs: repoContext.docs,
        checks: config.checks,
        previousFindings,
        language: config.language,
        maxFindings: config.review.max_findings,
        minSeverity: config.review.min_severity,
        maxContextChars: config.review.max_context_chars,
        excerpts: config.review.excerpts,
        related,
        scanHits: scan?.hits ?? [],
        unreviewedFiles: listed
          .filter((file) => !keepPath(file.path))
          .map((file) => ({ path: file.path, status: file.status, ...(plan ? { changedSinceReview: plan.changed.includes(file.path) } : {}) })),
        incremental:
          plan && previousReview
            ? { sinceSha: previousReview.sha, unchanged: plan.unchanged, previousSummary: previousReview.summary, previousChecks: previousReview.checks }
            : null,
      };
      const { result, usage } = await deps.router.run(
        repositoryScope(context),
        reviewSignals(files, config, flagged),
        routePreferences(config, 'review'),
        {
          attempt: (choice) => runReview(deps.llm, input, choice),
          usageOf: (review) => review.usage,
          check: reviewQualityProblem,
        },
      );

      let fresh = result.findings;
      if (config.review.inline_comments) {
        fresh = await postInlineComments(octokit, info, fresh, config.review.inline_min_severity, m, log, deps.mention);
      }

      const resolvedCommentIds = previousFindings
        .filter((finding) => result.resolvedIds.includes(finding.id) && finding.inlineCommentId !== null)
        .map((finding) => finding.inlineCommentId!);
      await resolveThreads(octokit, pr, resolvedCommentIds).catch((error: unknown) =>
        log.warn({ err: error }, 'could not resolve fixed review threads'),
      );

      findings = [...fresh, ...(plan?.carried ?? []), ...scanned].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
      summary = result.summary;
      walkthrough = plan ? mergeWalkthrough(previousReview?.walkthrough, result.walkthrough, plan.unchanged) : result.walkthrough;
      handle.state.review = {
        sha: info.headSha,
        at: new Date().toISOString(),
        verdict: verdictFor(findings),
        summary,
        findings,
        resolvedSinceLast: result.resolvedIds.length,
        checks: plan && previousReview ? mergeChecks(previousReview.checks, result.checks) : result.checks,
        usage,
        error: null,
        note: plan ? m.incrementalNote(files.length, sinceShort) : null,
        walkthrough,
        reviewedFiles: [...(plan?.unchanged ?? []), ...reviewedPaths(files, result.omittedFiles)],
        ...(scan ? { security: summarizeScan(scan, result.scanShown, result.scanConfirmed) } : {}),
      };
      log.info(
        { findings: fresh.length, carried: plan?.carried.length ?? 0, resolved: result.resolvedIds.length, incremental: plan !== null },
        'review posted',
      );
    }
    handle.state.reviewingSha = null;
    handle.state.stateReset = false;
    pruneActions(handle.state);
    await saveDashboard(dashboard, handle, render);

    if (config.summary.enabled) {
      try {
        const { data: latest } = await octokit.rest.pulls.get({ owner: pr.owner, repo: pr.repo, pull_number: pr.number });
        const body = upsertSummarySection(latest.body ?? '', renderSummarySection(summary, walkthrough, m));
        if (body !== (latest.body ?? '')) {
          await octokit.rest.pulls.update({ owner: pr.owner, repo: pr.repo, pull_number: pr.number, body });
        }
      } catch (error) {
        log.warn({ err: error }, 'could not update the pull request description');
      }
    }

    await finishCheckRun(findings, summary);
  } catch (error) {
    log.error({ err: error }, 'review failed');
    const detail = describeLlmError(error);
    handle.state.reviewingSha = null;
    handle.state.review = { ...(handle.state.review ?? blankReview(info.headSha)), error: detail };
    await saveDashboard(dashboard, handle, render).catch((saveError: unknown) =>
      log.error({ err: saveError }, 'could not save the dashboard'),
    );
    if (checkRunId) {
      await completeCheckRun(octokit, pr, checkRunId, 'neutral', m.checkRunTitle.failed, detail, checkActions).catch(
        () => undefined,
      );
    }
  }
}
