import { createHash } from 'node:crypto';
import { defuseTags, numberLines, promptAttribute, restoreAttribute, restoreFinding } from '@/core/text';
import type { ContextDoc } from '@/github/repo-context';
import { LANGUAGE_NAMES, type Language, SEVERITY_RANK, type Severity } from '@/i18n/messages';
import { type LlmClient, LlmInvalidOutputError, LlmRefusalError, LlmTruncatedError, type ModelChoice, type Usage } from '@/llm/client';
import { PROJECT_SYSTEM_PROMPT } from '@/llm/prompts';
import { type ProjectFile, chunkFiles, renderTree } from '@/project/collect';
import {
  type ProjectPartOutput,
  ProjectPartSchema,
  type ProjectReportOutput,
  ProjectReportSchema,
  type RawProjectFinding,
} from '@/project/schema';
import type { TaskSignals } from '@/routing/router';

/**
 * Output room for every project request. Thinking counts against it: a sensitive part on the deepest
 * tier spent 16,000 tokens before writing its answer. Only what is used is billed.
 */
const PROJECT_MAX_OUTPUT = 64_000;

/** Projects up to this size are read in one request; bigger ones in parts plus a final synthesis. */
export const SINGLE_PASS_CHARS = 350_000;
export const PART_CHARS = 300_000;
export const MAX_PROJECT_FINDINGS = 40;

export type ProjectCategory = RawProjectFinding['category'];
export type ProjectRisk = ProjectReportOutput['risk'];

export interface ProjectFinding {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  severity: Severity;
  category: ProjectCategory;
  title: string;
  explanation: string;
  recommendation: string;
}

export interface ProjectResult {
  summary: string;
  architecture: string;
  strengths: string[];
  risk: ProjectRisk;
  findings: ProjectFinding[];
  recommendations: string[];
}

export interface ProjectInput {
  repository: string;
  branch: string;
  sha: string;
  /** Every reviewable path, including the ones that were not read. */
  tree: string[];
  /** Files read, with their content. */
  files: ProjectFile[];
  rules: ContextDoc[];
  docs: ContextDoc[];
  language: Language;
  /** Paths in security-sensitive areas (they push parts to the deepest tier). */
  isSensitive: (path: string) => boolean;
  /** Outline of the most central files (from the code graph): every part sees the whole shape. */
  repoMap?: string;
  /** Group of each file (code graph community): parts keep related files together. */
  groupOf?: (path: string) => number;
}

/** A prompt split at the cache breakpoint: `context` is shared by every request of the run. */
export interface SplitPrompt {
  context: string;
  prompt: string;
}

/** Sends a split prompt as one uncached block, for requests nothing else shares. */
const joined = (split: SplitPrompt): string => `${split.context}\n\n${split.prompt}`;

export type ProjectStage = NonNullable<TaskSignals['stage']>;

export interface ProjectProgress {
  stage: ProjectStage;
  part: number;
  parts: number;
}

/**
 * Runs one model call through the router (see ModelRouter.run): the engine says which stage it is
 * in and what it is sending; the caller adds the repository scope and preferences.
 */
export type ProjectCall = <T>(
  signals: TaskSignals,
  attempt: (choice: ModelChoice) => Promise<T>,
  usageOf: (result: T) => Usage,
  check?: (result: T) => string | null,
) => Promise<{ result: T; usage: Usage }>;

export function docsSection(tag: string, docs: ContextDoc[]): string {
  if (docs.length === 0) return '';
  return `<${tag}>\n${docs.map((doc) => `<doc path="${promptAttribute(doc.path)}">\n${defuseTags(doc.content)}\n</doc>`).join('\n')}\n</${tag}>`;
}

function filesSection(files: ProjectFile[]): string {
  return files
    .map((file) => `<file path="${promptAttribute(file.path)}">\n${defuseTags(numberLines(file.content.replace(/\r\n/g, '\n')))}\n</file>`)
    .join('\n');
}

/** What every request of a project review shares; it leads the prompt so the cache can serve it. */
function sharedContext(input: ProjectInput): string {
  return [
    docsSection('repository_rules', input.rules),
    docsSection('repository_docs', input.docs),
    `<repository name="${promptAttribute(input.repository)}" branch="${promptAttribute(input.branch)}" commit="${promptAttribute(input.sha)}" />`,
    `<repository_tree>\n${renderTree(input.tree.map(promptAttribute))}\n</repository_tree>`,
    input.repoMap
      ? `<repository_map note="main definitions of the most central files, with line numbers">\n${defuseTags(input.repoMap)}\n</repository_map>`
      : '',
  ]
    .filter((section) => section !== '')
    .join('\n\n');
}

function taskSection(input: ProjectInput, task: string): string {
  return `<task>\n${task}\nWrite all human-readable text in ${LANGUAGE_NAMES[input.language]}.\n</task>`;
}

export function buildSinglePrompt(input: ProjectInput): SplitPrompt {
  const task = `Audit this repository and write the full report. You were given the most important ${input.files.length} files; the tree lists everything else. Report at most ${MAX_PROJECT_FINDINGS} findings, most severe first.`;
  return { context: sharedContext(input), prompt: `${taskSection(input, task)}\n\n${filesSection(input.files)}` };
}

export function buildPartPrompt(input: ProjectInput, files: ProjectFile[], part: number, parts: number): SplitPrompt {
  const task = `This repository is too large to read at once, so it is reviewed in ${parts} parts. This is part ${part} of ${parts}. Review only the files below, write short notes on what this part does, and report its findings (at most 25, most severe first). A final pass will merge all parts.`;
  return { context: sharedContext(input), prompt: `${taskSection(input, task)}\n\n${filesSection(files)}` };
}

export function buildSynthesisPrompt(input: ProjectInput, parts: ProjectPartOutput[]): SplitPrompt {
  const task = `The repository was reviewed in ${parts.length} parts. Using the notes and candidate findings of every part, write the final report: merge duplicates, drop findings that do not hold up, rank by real impact, and keep at most ${MAX_PROJECT_FINDINGS} findings with their original paths and line numbers.`;
  const notes = parts.map((part, index) => `<part number="${index + 1}">\n${defuseTags(part.notes)}\n</part>`).join('\n');
  const candidates = parts
    .flatMap((part) => part.findings)
    .map(
      (finding) =>
        `- ${finding.severity} · ${finding.category} · ${promptAttribute(finding.path)}:${finding.start_line}-${finding.end_line} · ${defuseTags(finding.title)}\n  ${defuseTags(finding.explanation.replace(/\n/g, ' '))}\n  Recommendation: ${defuseTags(finding.recommendation.replace(/\n/g, ' '))}`,
    )
    .join('\n');
  return {
    context: sharedContext(input),
    prompt: `${taskSection(input, task)}\n\n<part_notes>\n${notes}\n</part_notes>\n\n<candidate_findings>\n${candidates || '(none)'}\n</candidate_findings>`,
  };
}

function findingId(path: string, title: string, line: number): string {
  return createHash('sha1').update(`${path}\n${title}\n${line}`).digest('hex').slice(0, 8);
}

export interface NormalizedFindings {
  findings: ProjectFinding[];
  /** Findings that pointed at files Claude was not given or at lines past their end. */
  stray: number;
}

/** Keeps findings that point at real lines of files Claude read, ranked by severity. */
export function normalizeFindings(raw: RawProjectFinding[], contents: Map<string, string>, max: number): NormalizedFindings {
  const findings: ProjectFinding[] = [];
  const seen = new Set<string>();
  let stray = 0;
  for (const returned of raw) {
    // Paths reach the model escaped; undo that before matching them to real files.
    const path = restoreAttribute(returned.path);
    const content = contents.get(path);
    const lines = content?.split('\n').length ?? 0;
    const first = Math.trunc(Math.min(returned.start_line, returned.end_line));
    const last = Math.trunc(Math.max(returned.start_line, returned.end_line));
    if (content === undefined || first > lines || last < 1) {
      stray += 1;
      continue;
    }
    const item = restoreFinding({ ...returned, path }, content);
    if (!item) continue;
    const startLine = Math.max(1, first);
    const endLine = Math.min(lines, Math.max(startLine, last));
    const id = findingId(item.path, item.title, startLine);
    if (seen.has(id)) continue;
    seen.add(id);
    findings.push({
      id,
      path: item.path,
      startLine,
      endLine,
      severity: item.severity,
      category: item.category,
      title: item.title,
      explanation: item.explanation,
      recommendation: item.recommendation,
    });
  }
  findings.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.path.localeCompare(b.path));
  return { findings: findings.slice(0, max), stray };
}

/** Most findings outside the files Claude read means it lost track: the router retries on a stronger model. */
function strayProblem(proposed: number, stray: number): string | null {
  return proposed >= 3 && stray * 2 > proposed ? `${stray} of ${proposed} findings point at files or lines it was not given` : null;
}

export function sumUsage(usages: Usage[]): Usage {
  const models = [...new Set(usages.map((usage) => usage.model))];
  return {
    model: models.join(' + '),
    inputTokens: usages.reduce((total, usage) => total + usage.inputTokens, 0),
    outputTokens: usages.reduce((total, usage) => total + usage.outputTokens, 0),
    cacheReadTokens: usages.reduce((total, usage) => total + usage.cacheReadTokens, 0),
    costUsd: usages.reduce((total, usage) => total + usage.costUsd, 0),
    ...(usages.at(-1)?.route ? { route: usages.at(-1)!.route! } : {}),
  };
}

export interface ProjectRun {
  result: ProjectResult;
  usage: Usage;
  parts: number;
  /** Files of parts whose answer was unusable even after a retry: the report does not cover them. */
  skipped: string[];
}

/** Answers another attempt could not fix, after the router already retried them. */
function isAnswerFailure(error: unknown): error is LlmInvalidOutputError | LlmTruncatedError | LlmRefusalError {
  return error instanceof LlmInvalidOutputError || error instanceof LlmTruncatedError || error instanceof LlmRefusalError;
}

/** Whether the files fit one request (no parts, no synthesis). */
export function fitsSinglePass(files: ProjectFile[]): boolean {
  return files.reduce((total, file) => total + file.content.length, 0) <= SINGLE_PASS_CHARS;
}

/**
 * Reviews a whole project: one request when it fits, otherwise one request per part (balanced tier
 * unless the part is sensitive) and a final synthesis on the deepest tier. A part whose answer stays
 * unusable is skipped and listed in `skipped`, so one bad answer does not lose the whole report.
 */
export async function runProjectReview(
  llm: LlmClient,
  call: ProjectCall,
  input: ProjectInput,
  onProgress: (progress: ProjectProgress) => Promise<void> | void = () => undefined,
): Promise<ProjectRun> {
  const contents = new Map(input.files.map((file) => [file.path, file.content]));
  const totalChars = input.files.reduce((total, file) => total + file.content.length, 0);
  const signals = (files: ProjectFile[], stage: ProjectStage, chars: number): TaskSignals => ({
    task: 'project',
    stage,
    files: files.length,
    codeFiles: files.length,
    changedLines: 0,
    sensitiveFiles: files.filter((file) => input.isSensitive(file.path)).length,
    contextChars: chars,
    writesCode: false,
  });
  const finish = (output: ProjectReportOutput): ProjectResult => ({
    summary: output.summary,
    architecture: output.architecture,
    strengths: output.strengths.slice(0, 5),
    risk: output.risk,
    findings: normalizeFindings(output.findings, contents, MAX_PROJECT_FINDINGS).findings,
    recommendations: output.recommendations.slice(0, 8),
  });
  const report = (prompt: string, label: string) => (choice: ModelChoice) =>
    llm.structured({ label, model: choice.model, effort: choice.effort, schema: ProjectReportSchema, system: PROJECT_SYSTEM_PROMPT, prompt, maxTokens: PROJECT_MAX_OUTPUT });
  const reportCheck = (output: { data: ProjectReportOutput }) =>
    strayProblem(output.data.findings.length, normalizeFindings(output.data.findings, contents, Infinity).stray);

  if (totalChars <= SINGLE_PASS_CHARS) {
    await onProgress({ stage: 'single', part: 1, parts: 1 });
    const { result, usage } = await call(
      signals(input.files, 'single', totalChars),
      report(joined(buildSinglePrompt(input)), 'project'),
      (output) => output.usage,
      reportCheck,
    );
    return { result: finish(result.data), usage, parts: 1, skipped: [] };
  }

  const chunks = chunkFiles(input.files, PART_CHARS, input.groupOf);
  const outputs: ProjectPartOutput[] = [];
  const usages: Usage[] = [];
  const skipped: string[] = [];
  let lastFailure: unknown = null;
  for (const [index, files] of chunks.entries()) {
    await onProgress({ stage: 'part', part: index + 1, parts: chunks.length });
    const partContents = new Map(files.map((file) => [file.path, file.content]));
    const prompt = buildPartPrompt(input, files, index + 1, chunks.length);
    const chars = files.reduce((total, file) => total + file.content.length, 0);
    let answer: { result: { data: ProjectPartOutput; usage: Usage }; usage: Usage };
    try {
      answer = await call(
        signals(files, 'part', chars),
        (choice) =>
          // Parts run one after another on the same tier: each one reads the shared context from the cache.
          llm.structured({ label: 'project-part', model: choice.model, effort: choice.effort, schema: ProjectPartSchema, system: PROJECT_SYSTEM_PROMPT, ...prompt, maxTokens: PROJECT_MAX_OUTPUT }),
        (output) => output.usage,
        (output) => strayProblem(output.data.findings.length, normalizeFindings(output.data.findings, partContents, Infinity).stray),
      );
    } catch (error) {
      if (!isAnswerFailure(error)) throw error;
      lastFailure = error;
      if (error.usage) usages.push(error.usage);
      skipped.push(...files.map((file) => file.path));
      outputs.push({ notes: `This part could not be reviewed; its ${files.length} files are not covered by this report.`, findings: [] });
      continue;
    }
    const { result, usage } = answer;
    // Only findings that point at this part's files reach the synthesis.
    const kept = normalizeFindings(result.data.findings, partContents, 25).findings;
    outputs.push({
      notes: result.data.notes,
      findings: kept.map((finding) => ({
        path: finding.path,
        start_line: finding.startLine,
        end_line: finding.endLine,
        severity: finding.severity,
        category: finding.category,
        title: finding.title,
        explanation: finding.explanation,
        recommendation: finding.recommendation,
      })),
    });
    usages.push(usage);
  }

  if (skipped.length === input.files.length) throw lastFailure;

  await onProgress({ stage: 'synthesis', part: chunks.length, parts: chunks.length });
  const prompt = joined(buildSynthesisPrompt(input, outputs));
  const { result, usage } = await call(
    signals([], 'synthesis', prompt.length),
    report(prompt, 'project-synthesis'),
    (output) => output.usage,
    reportCheck,
  );
  usages.push(usage);
  return { result: finish(result.data), usage: sumUsage(usages), parts: chunks.length, skipped };
}
