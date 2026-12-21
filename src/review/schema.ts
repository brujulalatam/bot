import { z } from 'zod';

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
            .describe('Complete replacement for lines start_line..end_line, with original indentation.'),
          description: z.string().describe('One sentence describing the fix.'),
        })
        .nullable(),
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
