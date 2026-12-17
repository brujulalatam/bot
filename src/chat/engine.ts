import { z } from 'zod';
import { EditSchema, restoreEdit, validateEdits } from '@/ci/engine';
import { defuseTags, numberLines, promptAttribute, truncate } from '@/core/text';
import type { StoredFinding } from '@/dashboard/state';
import type { SearchReplaceEdit } from '@/diff/edits';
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

export interface ChatResult {
  reply: string;
  edits: SearchReplaceEdit[];
  commitMessage: string | null;
  /** False when Claude proposed edits that do not match the files. */
  editsValid: boolean;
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
  const proposed = data.edits.map(restoreEdit);
  const editsValid = proposed.length === 0 || validateEdits(proposed, files);
  return {
    reply: data.reply,
    edits: editsValid ? proposed : [],
    commitMessage: data.commit_message,
    editsValid,
    usage,
  };
}
