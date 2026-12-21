import type { Language } from '@/i18n/messages';
import type { Usage } from '@/llm/client';
import type { ProjectReport } from '@/project/store';

export type FixStatus = 'queued' | 'running' | 'done' | 'failed';

/**
 * What a fix did with one finding: changed the code (`fixed`), left it to a person (`human`), found
 * it is not a problem (`not-a-problem`), or could not produce a change that applies (`failed`).
 */
export type FixOutcomeStatus = 'fixed' | 'human' | 'not-a-problem' | 'failed';

/** Why the worker, not the model, decided an outcome; the job words it in the report's language. */
export type FixProblem =
  | 'no-answer'
  | 'no-edits'
  | 'did-not-apply'
  | 'ci-files'
  | 'outside-repository'
  | 'existing-file'
  | 'unseen-file'
  | 'too-large'
  | 'file-gone'
  | 'commit-failed'
  | 'lockfile'
  /** The finding is in a file CI or the build runs on its own: left to a person without asking the model. */
  | 'ci-finding'
  | 'workflows-permission';

export interface FixOutcome {
  findingId: string;
  status: FixOutcomeStatus;
  /** One or two sentences: what changed, or why not. */
  note: string;
}

/**
 * A request, made from the dashboard, to fix findings of a finished project report: Lyzard changes
 * the code on a new branch and opens one pull request against the report's branch. The backend
 * creates it (`@brujula/code-review` `ReportFix`); the worker fills it in.
 */
export interface ReportFix {
  id: string;
  reportId: string;
  owner: string;
  repo: string;
  /** `finding`: one finding; `all`: every finding of the report not fixed or being fixed yet. */
  scope: 'finding' | 'all';
  findingIds: string[];
  status: FixStatus;
  requestedBy: string;
  language: Language;
  createdAt: string;
  finishedAt: string | null;
  error: string | null;
  progress: { part: number; parts: number } | null;
  pull: { number: number; url: string; branch: string } | null;
  outcomes: FixOutcome[];
  usage: Usage | null;
}

/** Where fixes are kept: the backend (`/v1/bot/fixes`) for the worker, memory for tests. */
export interface FixStore {
  /** The fix and the report it fixes. */
  get(id: string): Promise<{ fix: ReportFix; report: ProjectReport } | null>;
  save(fix: ReportFix): Promise<void>;
}

/** Fixes in this process only (tests and local runs). */
export class MemoryFixStore implements FixStore {
  readonly fixes = new Map<string, ReportFix>();
  readonly reports = new Map<string, ProjectReport>();
  /** Every saved state, in order. */
  readonly saved: ReportFix[] = [];

  add(fix: ReportFix, report: ProjectReport): void {
    this.fixes.set(fix.id, structuredClone(fix));
    this.reports.set(report.id, structuredClone(report));
  }

  async get(id: string): Promise<{ fix: ReportFix; report: ProjectReport } | null> {
    const fix = this.fixes.get(id);
    const report = fix ? this.reports.get(fix.reportId) : undefined;
    return fix && report ? { fix: structuredClone(fix), report: structuredClone(report) } : null;
  }

  async save(fix: ReportFix): Promise<void> {
    this.saved.push(structuredClone(fix));
    this.fixes.set(fix.id, structuredClone(fix));
  }
}
