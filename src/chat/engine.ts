import { z } from 'zod';
import { EditSchema, editablePath, restoreEdit, validateEdits } from '@/ci/engine';
import { containsSecret, defuseTags, numberLines, promptAttribute, truncate } from '@/core/text';
import type { StoredFinding } from '@/dashboard/state';
import type { SearchReplaceEdit } from '@/diff/edits';
import { needsReading, prepareChange, safeRepoPath } from '@/fix/engine';
import type { PreparedChange } from '@/fix/store';
import { LANGUAGE_NAMES, type Language } from '@/i18n/messages';
import type { LlmClient, ModelChoice, Usage } from '@/llm/client';
import { CHAT_SYSTEM_PROMPT } from '@/llm/prompts';
import type { PreparedContext } from '@/review/context';

export const ChatOutputSchema = z.object({
  reply: z.string().describe('Markdown reply to the request.'),
  edits: z.array(EditSchema),
  commit_message: z.string().nullable(),
});

export interface ChatThread {
  path: string;
  line: number | null;
  diffHunk: string;
  comments: Array<{ author: string; body: string }>;
}

export interface ChatInput {
  title: string;
  description: string;
  diff: PreparedContext;
  extraFiles: Map<string, string>;
  thread: ChatThread | null;
  findings: StoredFinding[];
  request: { author: string; text: string };
  canCommit: boolean;
  language: Language;
}

/**
 * Why proposed edits cannot be pushed: they do not match the files, they add something shaped like a
 * credential, or they change files CI or the build run on their own (see `editablePath`).
 */
export type EditProblem = 'mismatch' | 'secret' | 'protected';

export interface ChatResult {
  reply: string;
  edits: SearchReplaceEdit[];
  commitMessage: string | null;
  /** Why the proposed edits were left out of `edits`; null when they were not. */
  problem: EditProblem | null;
  /** With `protected`: the change, for a pull request of its own. Null when it cannot be shown whole. */
  prepared: PreparedChange | null;
  /** Whether a person must read `prepared` before it is pushed anywhere (see `needsReading`). */
  readFirst: boolean;
  usage: Usage;
}

/**
 * The pull request and its diff lead (cached: every mention on the same commit shares them); the
 * request itself comes last.
 */
export function buildChatPrompt(input: ChatInput): { context: string; prompt: string } {
  const findings = input.findings.filter((finding) => finding.status === 'open');
  const thread = input.thread
    ? `<thread path="${promptAttribute(input.thread.path)}"${input.thread.line ? ` line="${input.thread.line}"` : ''}>\n<diff_hunk>\n${defuseTags(input.thread.diffHunk)}\n</diff_hunk>\n${input.thread.comments
        .map((comment) => `<comment author="${promptAttribute(comment.author)}">\n${defuseTags(truncate(comment.body, 4000))}\n</comment>`)
        .join('\n')}\n</thread>`
    : '';
  const extra = [...input.extraFiles]
    .map(([path, content]) => `<file path="${promptAttribute(path)}" note="line-numbered">\n${defuseTags(numberLines(content))}\n</file>`)
    .join('\n\n');
  const context = [
    `<pull_request>\n<title>${defuseTags(input.title)}</title>\n<description>\n${defuseTags(truncate(input.description || '(empty)', 4000))}\n</description>\n</pull_request>`,
    input.diff.text,
  ]
    .filter((section) => section !== '')
    .join('\n\n');
  const prompt = [
    `<task>
Reply to ${input.request.author}'s comment on this pull request. Write the reply in ${LANGUAGE_NAMES[input.language]}.
${input.canCommit ? 'You may return edits; they will be pushed as a commit to the pull request branch.' : 'You cannot push commits here: return no edits, and if a change is wanted show it as a code block in the reply.'}
</task>`,
    findings.length === 0
      ? ''
      : `<open_review_findings>\n${findings.map((finding) => `- ${finding.severity} ${promptAttribute(finding.path)}:${finding.startLine} ${defuseTags(finding.title)}`).join('\n')}\n</open_review_findings>`,
    thread,
    extra,
    `<request author="${promptAttribute(input.request.author)}">\n${defuseTags(input.request.text)}\n</request>`,
  ]
    .filter((section) => section !== '')
    .join('\n\n');
  return { context, prompt };
}

/** Sorts out the edits of a reply: pushable as they are, a change for a person to apply, or neither. */
export function checkChatEdits(proposed: SearchReplaceEdit[], files: Map<string, string>): Pick<ChatResult, 'edits' | 'problem' | 'prepared' | 'readFirst'> {
  if (proposed.length === 0 || validateEdits(proposed, files)) return { edits: proposed, problem: null, prepared: null, readFirst: false };
  if (proposed.some((edit) => containsSecret(edit.replace))) return { edits: [], problem: 'secret', prepared: null, readFirst: false };
  const isProtected = proposed.some((edit) => !editablePath(edit.path));
  if (!isProtected || !validateEdits(proposed, files, safeRepoPath)) return { edits: [], problem: 'mismatch', prepared: null, readFirst: false };
  const known = new Set(files.keys());
  return { edits: [], problem: 'protected', prepared: prepareChange(proposed, files, known, known), readFirst: needsReading(proposed, files) };
}

export async function runChat(llm: LlmClient, input: ChatInput, choice: ModelChoice): Promise<ChatResult> {
  const { data, usage } = await llm.structured({
    label: 'chat',
    model: choice.model,
    schema: ChatOutputSchema,
    system: CHAT_SYSTEM_PROMPT,
    ...buildChatPrompt(input),
    effort: choice.effort,
  });
  const files = new Map([...input.diff.contents, ...input.extraFiles]);
  return {
    reply: data.reply,
    ...checkChatEdits(data.edits.map(restoreEdit), files),
    commitMessage: data.commit_message,
    usage,
  };
}
