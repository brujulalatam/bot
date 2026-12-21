import { z } from 'zod';
import { EditSchema } from '@/ci/engine';

export const ReviewOutputSchema = z.object({
  summary: z.string().describe('2-4 sentences: what the pull request does and its main risk, if any.'),
  walkthrough: z
    .array(z.object({ path: z.string(), change: z.string().describe('One short sentence.') }))
    .describe('The most important changed files, at most 25.'),
  findings: z.array(
    z.object({
      previous_id: z
        .string()
        .nullable()
        .describe('Id of the matching previous finding if this issue was reported before, else null.'),
      path: z.string(),
      start_line: z.number().describe('First affected line, numbered as in the new version of the file.'),
      end_line: z.number().describe('Last affected line (same as start_line for one line).'),
      severity: z.enum(['critical', 'major', 'minor', 'nit']),
      category: z.enum([
        'bug',
        'security',
        'performance',
        'reliability',
        'concurrency',
        'error-handling',
        'maintainability',
        'testing',
        'documentation',
        'style',
      ]),
      title: z.string().describe('Short, specific title, under 80 characters.'),
      explanation: z.string().describe('Why this is a problem and when it happens. Concise markdown.'),
      fix: z
        .object({
          replacement: z
            .string()
            .describe('Complete replacement for lines start_line..end_line, with original indentation; the same lines when only other places change.'),
          edits: z
            .array(EditSchema)
            .describe('Other changes the fix needs, applied after the replacement: other places in this file, other files you were given in full, or new files. Empty when the replacement is the whole fix.'),
          description: z.string().describe('One sentence describing the fix.'),
        })
        .nullable(),
      human_only: z
        .string()
        .nullable()
        .describe('Only when fix is null: one sentence on why only a person can make this change. Null when there is a fix.'),
      human_options: z
        .array(
          z.object({
            title: z.string().describe('The approach, under 60 characters.'),
            detail: z.string().describe('One sentence: what to change and its trade-off.'),
          }),
        )
        .nullable()
        .describe(
          'Only when fix is null: exactly three different ways a person could resolve it, distinct approaches each with its trade-off, best first. Null when there is a fix.',
        ),
      scanner_refs: z
        .array(z.string())
        .describe('Ids (S1, S2…) of the <security_scan> results this finding confirms; empty when it confirms none.'),
    }),
  ),
  resolved_previous_ids: z.array(z.string()).describe('Ids of previous findings that this version fixes.'),
  checks: z.array(
    z.object({
      name: z.string(),
      status: z.enum(['pass', 'fail', 'not_applicable']),
      details: z.string().describe('One or two sentences.'),
    }),
  ),
});

export type ReviewOutput = z.infer<typeof ReviewOutputSchema>;
