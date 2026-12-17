import { z } from 'zod';

const ProjectFindingSchema = z.object({
  path: z.string(),
  start_line: z.number().describe('First affected line, as numbered in the <file> block.'),
  end_line: z.number().describe('Last affected line (same as start_line for one line).'),
  severity: z.enum(['critical', 'major', 'minor', 'nit']),
  category: z.enum([
    'security',
    'bug',
    'reliability',
    'performance',
    'architecture',
    'maintainability',
    'testing',
    'documentation',
    'configuration',
    'dependencies',
  ]),
  title: z.string().describe('Short, specific title, under 80 characters.'),
  explanation: z.string().describe('What is wrong and when it matters. Concise markdown.'),
  recommendation: z.string().describe('What to do about it, concretely, in one to three sentences.'),
});

export type RawProjectFinding = z.infer<typeof ProjectFindingSchema>;

/** One part of a big project, read on its own before the final report. */
export const ProjectPartSchema = z.object({
  notes: z
    .string()
    .describe(
      'What this part of the code does and how it fits the project, plus cross-cutting concerns to check elsewhere. Under 200 words.',
    ),
  findings: z.array(ProjectFindingSchema),
});

export type ProjectPartOutput = z.infer<typeof ProjectPartSchema>;

export const ProjectReportSchema = z.object({
  summary: z
    .string()
    .describe('Overall assessment in 3-6 sentences: what the project is, its state, and the most important risks.'),
  architecture: z
    .string()
    .describe('How the project is organized: main modules, data flow, external services. Under 250 words, markdown.'),
  strengths: z.array(z.string()).describe('Up to 5 things the project does well, one sentence each.'),
  risk: z.enum(['low', 'medium', 'high']).describe('Overall risk of running this code in production as it is.'),
  findings: z.array(ProjectFindingSchema),
  recommendations: z.array(z.string()).describe('Prioritized next steps, most important first, at most 8.'),
});

export type ProjectReportOutput = z.infer<typeof ProjectReportSchema>;
