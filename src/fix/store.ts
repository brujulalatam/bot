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
  /** Like `ci-finding`, with options a person picks from: Lyzard then writes the change to read and apply. */
  | 'ci-options'
  | 'workflows-permission'
  /** Lyzard wrote the change, but it touches files CI or the build run on their own: a person reads it and applies it. */
  | 'prepared-change'
  /** The branch moved since the change was prepared: it no longer gives the diff a person approved. */
  | 'change-stale'
  /** A prepared change a person applied, committed as it was shown. */
  | 'change-applied';

/** A way to resolve a finding that needs a person, one of up to three Lyzard offers. */
export interface FixOption {
  title: string;
  /** What it does and what it costs, as inline Markdown. */
  detail: string;
}

/** One search-and-replace edit of a prepared change; an empty `find` creates the file. */
export interface FixEdit {
  path: string;
  find: string;
  replace: string;
}

/**
 * A change Lyzard wrote to files CI or the build run on their own. It is not committed until a person
 * has read `diff` and applies it; then the edits are committed only if they still give that diff.
 */
export interface PreparedChange {
  diff: string;
  edits: FixEdit[];
}

/** What a person picked for the one finding of a fix (the backend copies it from the outcome). */
export type FixChoice =
  | { kind: 'option'; number: number; title: string; detail: string }
  | { kind: 'apply'; fromFix: string; diff: string; edits: FixEdit[] };

export interface FixOutcome {
  findingId: string;
  status: FixOutcomeStatus;
  /** One or two sentences: what changed, or why not. */
  note: string;
  /** Only with `human`: up to three ways to resolve it, for a person to pick one. */
  options?: FixOption[];
  /** Only with `human`: the change Lyzard wrote but left for a person to apply. */
  change?: PreparedChange;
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
  /** Set for a fix of one finding made from a pick on its outcome. */
  choice?: FixChoice | null;
}

/** Where fixes are kept: the backend (`/api/v2/bot/fixes`) for the worker, memory for tests. */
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
