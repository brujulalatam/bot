import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { CiFailure } from '@/ci/collect';
import { containsSecret, defuseTags, numberLines, promptAttribute, restoreAttribute, restoreTags, truncate } from '@/core/text';
import type { CiGroupState } from '@/dashboard/state';
import { type SearchReplaceEdit, applySearchReplace } from '@/diff/edits';
import { LANGUAGE_NAMES, type Language } from '@/i18n/messages';
import type { LlmClient, ModelChoice, Usage } from '@/llm/client';
import { CI_SYSTEM_PROMPT } from '@/llm/prompts';
import type { PreparedContext } from '@/review/context';

export const EditSchema = z.object({
  path: z.string(),
  find: z.string().describe('Exact snippet copied from the file, without line-number prefixes. Empty = new file.'),
  replace: z.string(),
});

export const CiOutputSchema = z.object({
  groups: z.array(
    z.object({
      failure_keys: z.array(z.string()),
      category: z.enum(['code', 'flaky', 'infrastructure']),
      title: z.string().describe('Short title, under 80 characters.'),
      root_cause: z.string(),
      evidence: z.string().describe('Short log excerpt, at most 15 lines.'),
      suggested_fix: z.string(),
      edits: z.array(EditSchema),
      commit_message: z.string().nullable(),
    }),
  ),
});

export type CiOutput = z.infer<typeof CiOutputSchema>;

export interface CiInput {
  title: string;
  description: string;
  failures: CiFailure[];
  diff: PreparedContext;
  /** Files mentioned in the logs that are not part of the diff context. */
  extraFiles: Map<string, string>;
  language: Language;
}

/** The pull request and its diff lead (cached across analyses of the same commit); the failures follow. */
export function buildCiPrompt(input: CiInput): { context: string; prompt: string } {
  const failures = input.failures
    .map(
      (failure) =>
        `<ci_failure key="${promptAttribute(failure.key)}" name="${promptAttribute(failure.name)}"${failure.failedStep ? ` failed_step="${promptAttribute(failure.failedStep)}"` : ''}>\n${defuseTags(failure.log)}\n</ci_failure>`,
    )
    .join('\n\n');
  const extra = [...input.extraFiles]
    .map(([path, content]) => `<file path="${promptAttribute(path)}" note="mentioned in the logs, line-numbered">\n${defuseTags(numberLines(content))}\n</file>`)
    .join('\n\n');
  const context = [
    `<pull_request>\n<title>${defuseTags(input.title)}</title>\n<description>\n${defuseTags(truncate(input.description || '(empty)', 4000))}\n</description>\n</pull_request>`,
    input.diff.text,
  ]
    .filter((section) => section !== '')
    .join('\n\n');
  const prompt = [
    `<task>
Diagnose the failed CI jobs of this pull request. Write all human-readable text in ${LANGUAGE_NAMES[input.language]}.
Failure keys: ${input.failures.map((failure) => promptAttribute(failure.key)).join(', ')}
</task>`,
    failures,
    extra,
  ]
    .filter((section) => section !== '')
    .join('\n\n');
  return { context, prompt };
}

/** An edit as written by the model, with the escaping it saw (paths, defused tags) undone. */
export function restoreEdit(edit: SearchReplaceEdit): SearchReplaceEdit {
  return { path: restoreAttribute(edit.path), find: restoreTags(edit.find), replace: restoreTags(edit.replace) };
}

/**
 * Dry-runs every edit against the files Claude saw; a group with any invalid edit gets none. New
 * code shaped like a credential is invalid too (see `containsSecret`).
 */
export function validateEdits(edits: SearchReplaceEdit[], files: Map<string, string>): boolean {
  if (edits.some((edit) => containsSecret(edit.replace))) return false;
  const working = new Map(files);
  for (const edit of edits) {
    const current = working.has(edit.path) ? working.get(edit.path)! : null;
    if (current === null && edit.find !== '') return false;
    const result = applySearchReplace(current, edit.find, edit.replace);
    if (!result.ok) return false;
    working.set(edit.path, result.content);
  }
  return true;
}

export interface CiAnalysis {
  groups: CiGroupState[];
  /** Code-caused groups whose proposed edits did not apply to the files and were dropped. */
  invalidFixes: number;
  usage: Usage;
}

export function normalizeCi(output: CiOutput, input: CiInput): Omit<CiAnalysis, 'usage'> {
  const byKey = new Map(input.failures.map((failure) => [failure.key, failure]));
  const files = new Map([...input.diff.contents, ...input.extraFiles]);
  const seen = new Set<string>();
  const groups: CiGroupState[] = [];
  let invalidFixes = 0;

  for (const group of output.groups) {
    const keys = group.failure_keys.filter((key) => byKey.has(key) && !seen.has(key));
    if (keys.length === 0) continue;
    keys.forEach((key) => seen.add(key));
    const failures = keys.map((key) => byKey.get(key)!);
    const proposed = group.edits.map(restoreEdit);
    const edits = group.category === 'code' && validateEdits(proposed, files) ? proposed : [];
    if (group.category === 'code' && group.edits.length > 0 && edits.length === 0) invalidFixes += 1;
    groups.push({
      id: createHash('sha1').update([...keys].sort().join(',')).digest('hex').slice(0, 8),
      jobs: failures.map((failure) => failure.name),
      category: group.category,
      title: group.title,
      rootCause: group.root_cause,
      evidence: truncate(group.evidence, 2000),
      suggestedFix: group.suggested_fix,
      edits,
      commitMessage: edits.length > 0 ? group.commit_message : null,
      runIds: [...new Set(failures.map((failure) => failure.runId).filter((id): id is number => id !== null))],
    });
  }
  return { groups, invalidFixes };
}

export async function runCiAnalysis(llm: LlmClient, input: CiInput, choice: ModelChoice): Promise<CiAnalysis> {
  const { data, usage } = await llm.structured({
    label: 'ci',
    model: choice.model,
    schema: CiOutputSchema,
    system: CI_SYSTEM_PROMPT,
    ...buildCiPrompt(input),
    effort: choice.effort,
  });
  return { ...normalizeCi(data, input), usage };
}
