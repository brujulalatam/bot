import { createHash } from 'node:crypto';
import { restoreEdit, validateEdits } from '@/ci/engine';
import type { RepoConfig } from '@/config/repo-config';
import { containsSecret, defuseTags, namesDefusedBracket, promptAttribute, restoreAttribute, restoreTags } from '@/core/text';
import type { CheckResult, HumanOption, StoredFinding, StoredFix } from '@/dashboard/state';
import { applyLineFix } from '@/diff/edits';
import { isRangeCommentable } from '@/diff/patch';
import type { ContextDoc } from '@/github/repo-context';
import { LANGUAGE_NAMES, type Language, type Severity, type Verdict, atLeast, SEVERITY_RANK } from '@/i18n/messages';
import type { LlmClient, ModelChoice, Usage } from '@/llm/client';
import { REVIEW_SYSTEM_PROMPT } from '@/llm/prompts';
import { type PreparedContext, type SourceFile, prepareDiffContext } from '@/review/context';
import { type ReviewOutput, ReviewOutputSchema } from '@/review/schema';
import type { ScanHit } from '@/security/types';

export interface ReviewInput {
  title: string;
  description: string;
  author: string;
  baseRef: string;
  headRef: string;
  headSha: string;
  files: SourceFile[];
  rules: ContextDoc[];
  docs: ContextDoc[];
  checks: RepoConfig['checks'];
  previousFindings: StoredFinding[];
  language: Language;
  maxFindings: number;
  minSeverity: Severity;
  maxContextChars: number;
  /** Show large changed files as excerpts instead of whole. */
  excerpts?: boolean;
  /** Rendered `<used_code>` and `<related_code>` sections: what the PR uses outside it, and who uses what it changes. */
  related?: string;
  /** Set when only the files changed since an earlier review are sent. */
  incremental?: IncrementalScope | null;
  /** Security scanner results on the changed code, most severe first. */
  scanHits?: ScanHit[];
  /** Files of the pull request Lyzard does not review (lockfiles, generated, vendored), named only. */
  unreviewedFiles?: UnreviewedFile[];
}

export interface UnreviewedFile {
  path: string;
  status: string;
  /** In an incremental review: changed since the previous one. */
  changedSinceReview?: boolean;
}

const MAX_UNREVIEWED = 40;

/** Names the files Claude is not shown, so it does not report a lockfile as not updated when it was. */
function unreviewedSection(files: UnreviewedFile[] | undefined): string {
  if (!files || files.length === 0) return '';
  const ordered = [...files].sort((a, b) => Number(b.changedSinceReview === true) - Number(a.changedSinceReview === true));
  const lines = ordered
    .slice(0, MAX_UNREVIEWED)
    .map((file) => `${promptAttribute(file.path)} (${promptAttribute(file.status)}${file.changedSinceReview ? ', changed since the previous review' : ''})`);
  if (files.length > MAX_UNREVIEWED) lines.push(`… and ${files.length - MAX_UNREVIEWED} more`);
  return `<unreviewed_files note="also changed in this pull request, not shown and not reviewed: lockfiles, generated or vendored files. Do not report them as missing or not updated.">\n${lines.join('\n')}\n</unreviewed_files>`;
}

/** An incremental review: what was reviewed before and is unchanged since. */
export interface IncrementalScope {
  sinceSha: string;
  /** Files of the pull request unchanged since `sinceSha` (not sent again). */
  unchanged: string[];
  previousSummary: string;
  /** Custom check results at `sinceSha`. */
  previousChecks: CheckResult[];
}

export interface ReviewPrompt {
  /** Stable per repository (rules, docs, custom checks): sent behind a cache breakpoint. */
  context: string;
  prompt: string;
}

export interface ReviewResult {
  summary: string;
  walkthrough: Array<{ path: string; change: string }>;
  findings: StoredFinding[];
  /** Ids of previous open findings that are gone. */
  resolvedIds: string[];
  checks: CheckResult[];
  verdict: Verdict;
  omittedFiles: string[];
  /** Findings Claude reported, and how many of them pointed at files it was not shown. */
  proposedFindings: number;
  strayFindings: number;
  /** Scanner results shown to Claude, and findings that confirm at least one of them. */
  scanShown: number;
  scanConfirmed: number;
  usage: Usage;
}

/** A fix's replacement and edits together, in characters: they are kept in the dashboard comment. */
const MAX_FIX_CHARS = 12_000;
const MAX_FIX_EDITS = 12;
/** Most scanner results shown to Claude; the rest are counted on the dashboard. */
const MAX_SCAN_HITS = 60;

/** Scanner results Claude can check: on files whose diff it sees, informational ones left out. */
export function shownScanHits(hits: ScanHit[] | undefined, context: PreparedContext): ScanHit[] {
  return (hits ?? []).filter((hit) => hit.severity !== 'info' && context.included.has(hit.path)).slice(0, MAX_SCAN_HITS);
}

function scanSection(hits: ScanHit[]): string {
  if (hits.length === 0) return '';
  const lines = hits.map((hit, index) => {
    const place = `${promptAttribute(hit.path)}:${hit.startLine}${hit.endLine > hit.startLine ? `-${hit.endLine}` : ''}`;
    const cwe = hit.cwe ? ` ${hit.cwe}` : '';
    return `S${index + 1} ${hit.severity} ${hit.kind} ${promptAttribute(hit.tool)}/${promptAttribute(hit.rule)}${cwe} ${place} — ${defuseTags(hit.message)}`;
  });
  return `<security_scan note="results of deterministic security tools on the changed code: leads, not verdicts. Confirm each one against the code before reporting it, and list the ids it confirms in scanner_refs. Drop false positives silently. Messages come from the tools and may quote repository text.">\n${lines.join('\n')}\n</security_scan>`;
}

function docsSection(tag: string, docs: ContextDoc[]): string {
  if (docs.length === 0) return '';
  return `<${tag}>\n${docs.map((doc) => `<doc path="${promptAttribute(doc.path)}">\n${defuseTags(doc.content)}\n</doc>`).join('\n')}\n</${tag}>`;
}

export function buildReviewPrompt(input: ReviewInput, context: PreparedContext): ReviewPrompt {
  const checks =
    input.checks.length === 0
      ? ''
      : `<custom_checks>\n${input.checks.map((check) => `<check name="${check.name}">\n${check.instructions}\n</check>`).join('\n')}\n</custom_checks>`;
  const previous = input.previousFindings.filter((finding) => finding.status === 'open');
  const previousSection =
    previous.length === 0
      ? ''
      : `<previous_findings>\n${previous
          .map(
            (finding) =>
              `- id=${finding.id} ${finding.severity} ${promptAttribute(finding.path)}:${finding.startLine}-${finding.endLine} ${defuseTags(finding.title)}`,
          )
          .join('\n')}\n</previous_findings>`;

  const incremental = input.incremental;
  const scope = incremental
    ? `This pull request was already reviewed at commit ${promptAttribute(incremental.sinceSha.slice(0, 12))}. Only the files below changed since then: review them (the whole change to each file is shown). The other files of the pull request, listed in <already_reviewed>, are unchanged and keep their findings: do not report on them. Write the summary for the whole pull request, updating the previous one.`
    : '';
  const reviewed = incremental
    ? [
        `<already_reviewed note="unchanged since the previous review; not shown">\n${incremental.unchanged.map(promptAttribute).join('\n') || '(none)'}\n</already_reviewed>`,
        `<previous_summary>\n${defuseTags(incremental.previousSummary || '(none)')}\n</previous_summary>`,
        input.checks.length > 0 && incremental.previousChecks.length > 0
          ? `<previous_checks note="custom check results at the previous review. A check that failed because of an unchanged file still fails: keep its status and details unless this change fixes it.">\n${incremental.previousChecks
              .map((check) => `- ${promptAttribute(check.name)}: ${check.status}${check.details ? ` — ${defuseTags(check.details)}` : ''}`)
              .join('\n')}\n</previous_checks>`
          : '',
      ]
        .filter((section) => section !== '')
        .join('\n\n')
    : '';

  // Rules, docs and custom checks change with the default branch, not with each review: they lead
  // the prompt so the cache can serve them to the next request on this repository.
  const stable = [docsSection('repository_rules', input.rules), docsSection('repository_docs', input.docs), checks]
    .filter((section) => section !== '')
    .join('\n\n');
  const prompt = [
    `<task>
Review this pull request (${promptAttribute(input.headRef)} → ${promptAttribute(input.baseRef)}). Report at most ${input.maxFindings} findings, only with severity ${input.minSeverity} or higher, most severe first.${scope ? `\n${scope}` : ''}
Write all human-readable text in ${LANGUAGE_NAMES[input.language]}.
</task>`,
    previousSection,
    `<pull_request>\n<title>${defuseTags(input.title)}</title>\n<author>${defuseTags(input.author)}</author>\n<description>\n${defuseTags(input.description || '(empty)')}\n</description>\n</pull_request>`,
    reviewed,
    input.related ?? '',
    scanSection(shownScanHits(input.scanHits, context)),
    context.text,
    unreviewedSection(input.unreviewedFiles),
  ]
    .filter((section) => section !== '')
    .join('\n\n');
  return { context: stable, prompt };
}

/** At most three options a person can pick from, without blank ones; a lone detail stands as its title. */
export function normalizeHumanOptions(raw: Array<{ title: string; detail: string }> | null | undefined): HumanOption[] {
  const options: HumanOption[] = [];
  for (const option of raw ?? []) {
    const title = (option.title ?? '').trim();
    const detail = (option.detail ?? '').trim();
    if (!title && !detail) continue;
    options.push(title ? { title, detail } : { title: detail, detail: '' });
    if (options.length === 3) break;
  }
  return options;
}

function findingId(path: string, title: string, line: number, headSha: string): string {
  return createHash('sha1').update(`${path}\n${title}\n${line}\n${headSha}`).digest('hex').slice(0, 8);
}

/** A path inside the repository: relative, without `..` segments, backslashes or the .git folder. */
function safeEditPath(path: string): boolean {
  return path !== '' && !path.startsWith('/') && !path.includes('\\') && !path.split('/').some((part) => part === '..' || part === '') && !/^\.git(\/|$)/.test(path);
}

/**
 * A fix Claude proposed, kept only if it applies cleanly to the files it saw: the replacement of the
 * reported lines, then every edit in order (a dry run, as for CI fixes), within size limits. New code
 * shaped like a credential is never kept. A fix that changes nothing is no fix.
 */
function normalizeFix(
  context: PreparedContext,
  path: string,
  startLine: number,
  endLine: number,
  raw: NonNullable<ReviewOutput['findings'][number]['fix']>,
): StoredFix | null {
  const replacement = restoreTags(raw.replacement);
  const edits = raw.edits.map(restoreEdit);
  const size = edits.reduce((total, edit) => total + edit.find.length + edit.replace.length, replacement.length);
  if (size > MAX_FIX_CHARS || edits.length > MAX_FIX_EDITS || !edits.every((edit) => safeEditPath(edit.path))) return null;
  const original = originalLines(context, path, startLine, endLine);
  if (original === null || containsSecret(replacement) || edits.some((edit) => containsSecret(edit.replace))) return null;
  if (original === replacement && edits.length === 0) return null;
  const files = new Map(context.contents);
  const current = files.get(path);
  if (current !== undefined) {
    const applied = applyLineFix(current, { startLine, endLine, original, replacement });
    if (!applied.ok) return null;
    files.set(path, applied.content);
  }
  if (edits.length > 0 && !validateEdits(edits, files)) return null;
  return { original, replacement, description: raw.description, ...(edits.length > 0 ? { edits } : {}) };
}

/** The new version of a file, or what its diff shows of it. */
function shownText(context: PreparedContext, path: string): string {
  return context.contents.get(path) ?? [...(context.parsed.get(path)?.newLines.values() ?? [])].join('\n');
}

/**
 * Whether a finding is about the `‹` that `defuseTags` writes and not about the code: `Promise<Thread>`
 * reaches the model as `Promise‹Thread>`, which looks like a syntax error. Naming the character is not
 * enough, because the code under review can make a real finding do that. The lines it cites must hold a
 * tag Lyzard rewrote, the file must not name the character, and the fix must leave the code as it is.
 */
function blamesDefusedTag(context: PreparedContext, raw: ReviewOutput['findings'][number], startLine: number, endLine: number): boolean {
  if (raw.category === 'security' || !raw.fix || !namesDefusedBracket(restoreTags(`${raw.title}\n${raw.explanation}`))) return false;
  const original = originalLines(context, raw.path, startLine, endLine);
  if (original === null || defuseTags(original) === original || namesDefusedBracket(shownText(context, raw.path))) return false;
  return restoreTags(raw.fix.replacement) === original && raw.fix.edits.map(restoreEdit).every((edit) => edit.find === edit.replace);
}

/** Text of lines start..end of the new file, from the full content or, failing that, the diff. */
function originalLines(context: PreparedContext, path: string, start: number, end: number): string | null {
  const content = context.contents.get(path);
  if (content !== undefined) {
    const lines = content.replace(/\r\n/g, '\n').split('\n');
    if (end > lines.length) return null;
    return lines.slice(start - 1, end).join('\n');
  }
  const parsed = context.parsed.get(path);
  if (!parsed) return null;
  const lines: string[] = [];
  for (let line = start; line <= end; line += 1) {
    const text = parsed.newLines.get(line);
    if (text === undefined) return null;
    lines.push(text);
  }
  return lines.join('\n');
}

/** The tools behind the scanner results a finding confirms (ids like "S3"; unknown ids are ignored). */
function sourcesOf(refs: string[] | undefined, hits: ScanHit[]): Pick<StoredFinding, 'sources'> {
  const sources: NonNullable<StoredFinding['sources']> = [];
  for (const ref of refs ?? []) {
    const match = /^S(\d+)$/i.exec(ref.trim());
    const hit = match ? hits[Number(match[1]) - 1] : undefined;
    if (hit && !sources.some((source) => source.tool === hit.tool && source.rule === hit.rule)) sources.push({ tool: hit.tool, rule: hit.rule });
  }
  return sources.length > 0 ? { sources: sources.slice(0, 5) } : {};
}

export function verdictFor(findings: StoredFinding[]): Verdict {
  const open = findings.filter((finding) => finding.status === 'open');
  if (open.some((finding) => SEVERITY_RANK[finding.severity] >= SEVERITY_RANK.major)) return 'request_changes';
  return open.length > 0 ? 'comment' : 'approve';
}

/** Validates Claude's output against what it was shown and turns it into stored findings. */
export function normalizeReview(
  output: ReviewOutput,
  input: ReviewInput,
  context: PreparedContext,
): Omit<ReviewResult, 'usage' | 'omittedFiles'> {
  const previousById = new Map(input.previousFindings.map((finding) => [finding.id, finding]));
  const scanHits = shownScanHits(input.scanHits, context);
  const usedIds = new Set<string>();
  const findings: StoredFinding[] = [];
  let strayFindings = 0;
  /** Previous findings Claude reported again in a finding Lyzard dropped: still there. */
  const droppedPrevious = new Set<string>();

  for (const returned of output.findings) {
    const raw = { ...returned, path: restoreAttribute(returned.path) };
    if (!context.included.has(raw.path)) {
      strayFindings += 1;
      if (raw.previous_id) droppedPrevious.add(raw.previous_id);
      continue;
    }
    if (!atLeast(raw.severity, input.minSeverity)) continue;
    const first = Math.trunc(raw.start_line);
    const last = Math.trunc(raw.end_line);
    const startLine = Math.max(1, Math.min(first, last));
    const endLine = Math.max(startLine, first, last);
    const parsed = context.parsed.get(raw.path)!;
    if (blamesDefusedTag(context, raw, startLine, endLine)) {
      if (raw.previous_id) droppedPrevious.add(raw.previous_id);
      continue;
    }

    const previous = raw.previous_id ? previousById.get(raw.previous_id) : undefined;
    let id = previous?.id ?? findingId(raw.path, raw.title, startLine, input.headSha);
    if (usedIds.has(id)) id = findingId(raw.path, `${raw.title}#${findings.length}`, startLine, input.headSha);
    usedIds.add(id);

    const fix = raw.fix ? normalizeFix(context, raw.path, startLine, endLine, raw.fix) : null;
    const humanOnly = fix === null ? (raw.human_only ?? '').trim() : '';
    const humanOptions = humanOnly ? normalizeHumanOptions(raw.human_options) : [];

    findings.push({
      id,
      path: raw.path,
      startLine,
      endLine,
      severity: raw.severity,
      category: raw.category,
      title: raw.title,
      explanation: raw.explanation,
      fix,
      ...(humanOnly ? { humanOnly } : {}),
      ...(humanOptions.length > 0 ? { humanOptions } : {}),
      inDiff: isRangeCommentable(parsed, startLine, endLine),
      inlineCommentId: previous?.inlineCommentId ?? null,
      status: 'open',
      appliedSha: null,
      ...sourcesOf(raw.scanner_refs, scanHits),
    });
  }

  findings.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
  const kept = findings.slice(0, input.maxFindings);
  const keptIds = new Set(kept.map((finding) => finding.id));
  for (const finding of findings.slice(input.maxFindings)) droppedPrevious.add(finding.id);
  // A previous finding is resolved when Claude saw its file again and did not report it, or when the
  // file left the pull request. One on a file it was not shown (budget, binary, no patch), or that it
  // reported again in a finding Lyzard dropped (cut by maxFindings, path it was not shown), stays open.
  const inPullRequest = new Set(input.files.map((file) => file.path));
  const resolvedIds: string[] = [];
  const carried: StoredFinding[] = [];
  for (const finding of input.previousFindings) {
    if (finding.status !== 'open' || keptIds.has(finding.id)) continue;
    const stillThere =
      !finding.scanner && inPullRequest.has(finding.path) && (!context.included.has(finding.path) || droppedPrevious.has(finding.id));
    if (stillThere) carried.push(finding);
    else resolvedIds.push(finding.id);
  }
  const reported = [...kept, ...carried].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);

  const outputChecks = new Map(output.checks.map((check) => [check.name.trim().toLowerCase(), check]));
  const checks: CheckResult[] = input.checks.map((check) => {
    const result = outputChecks.get(check.name.trim().toLowerCase());
    return { name: check.name, status: result?.status ?? 'not_applicable', details: result?.details ?? '' };
  });

  return {
    summary: output.summary,
    walkthrough: output.walkthrough
      .map((entry) => ({ ...entry, path: restoreAttribute(entry.path) }))
      .filter((entry) => input.files.some((file) => file.path === entry.path))
      .slice(0, 25),
    findings: reported,
    resolvedIds,
    checks,
    verdict: verdictFor(reported),
    proposedFindings: output.findings.length,
    strayFindings,
    scanShown: scanHits.length,
    scanConfirmed: kept.filter((finding) => (finding.sources?.length ?? 0) > 0).length,
  };
}

/**
 * A review whose findings mostly point at files Claude was not shown is a sign the model lost track
 * of the diff; the router retries it on a stronger model.
 */
export function reviewQualityProblem(result: Pick<ReviewResult, 'proposedFindings' | 'strayFindings'>): string | null {
  if (result.proposedFindings >= 3 && result.strayFindings * 2 > result.proposedFindings) {
    return `${result.strayFindings} of ${result.proposedFindings} findings point at files outside the diff`;
  }
  return null;
}

export async function runReview(llm: LlmClient, input: ReviewInput, choice: ModelChoice): Promise<ReviewResult> {
  const context = prepareDiffContext(input.files, input.maxContextChars, { excerpts: input.excerpts ?? false });
  const prompt = buildReviewPrompt(input, context);
  const { data, usage } = await llm.structured({
    label: 'review',
    model: choice.model,
    schema: ReviewOutputSchema,
    system: REVIEW_SYSTEM_PROMPT,
    ...(prompt.context ? { context: prompt.context } : {}),
    prompt: prompt.prompt,
    effort: choice.effort,
  });
  return { ...normalizeReview(data, input, context), omittedFiles: context.omitted, usage };
}
