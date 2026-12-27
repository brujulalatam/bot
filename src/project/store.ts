import { createHash, createHmac } from 'node:crypto';
import type { AnchorInfo } from '@/dashboard/render';
import type { Language } from '@/i18n/messages';
import type { LedgerEntry } from '@/ledger/types';
import type { Usage } from '@/llm/client';
import type { ProjectResult, ProjectStage } from '@/project/engine';

export type ProjectStatus = 'queued' | 'running' | 'done' | 'failed';

export type ProjectStep = 'collecting' | ProjectStage | 'recording';

/**
 * One whole-project review. The backend creates it when someone asks for it from the dashboard and
 * serves it to the dashboard; the worker fills it in while the review runs.
 */
export interface ProjectReport {
  id: string;
  owner: string;
  repo: string;
  branch: string;
  /** Commit reviewed; null until Lyzard resolves the branch. */
  sha: string | null;
  requestedBy: string;
  language: Language;
  status: ProjectStatus;
  progress: { step: ProjectStep; part: number; parts: number } | null;
  createdAt: string;
  finishedAt: string | null;
  error: string | null;
  coverage: { filesRead: number; filesTotal: number; charsRead: number; charsTotal: number } | null;
  result: ProjectResult | null;
  usage: Usage | null;
  anchor: AnchorInfo | null;
}

/** Where reports are kept: the backend (`/api/v2/bot/reports`) for the worker, memory for tests. */
export interface ProjectReportStore {
  get(id: string): Promise<ProjectReport | null>;
  /**
   * Saves what the worker changed. `ledgerKey` (hex) is passed once the report is recorded on the
   * ledger, so the backend can check the record without knowing the state secret.
   */
  save(report: ProjectReport, ledgerKey?: string): Promise<void>;
}

/** JSON with sorted keys, so the same report always hashes the same way. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * SHA-256 of what the report says: the repository, commit and result. Recorded on the ledger. The
 * backend computes the same digest (`@brujula/code-review` `reportDigest`) to check the record.
 */
export function reportDigest(report: ProjectReport): string {
  const subject = { owner: report.owner.toLowerCase(), repo: report.repo.toLowerCase(), branch: report.branch, sha: report.sha, result: report.result };
  return createHash('sha256').update(canonicalJson(subject), 'utf8').digest('hex');
}

/** 32-byte ledger key of one report; an HMAC so the ledger does not reveal repository names. */
export function reportLedgerKey(report: Pick<ProjectReport, 'owner' | 'repo' | 'id'>, secret: string): Buffer {
  const id = `lyzard:project:${report.owner.toLowerCase()}/${report.repo.toLowerCase()}@${report.id}`;
  return createHmac('sha256', secret).update(id).digest();
}

const RISK_CODES = { low: 1, medium: 2, high: 3 } as const;

export function reportLedgerEntry(report: ProjectReport): LedgerEntry {
  return {
    digest: reportDigest(report),
    head: report.sha && /^[0-9a-f]{40}$/.test(report.sha) ? report.sha : '0'.repeat(40),
    verdict: report.result ? RISK_CODES[report.result.risk] : 0,
    openFindings: report.result?.findings.length ?? 0,
  };
}

/** Reports in this process only (tests and local runs). */
export class MemoryProjectStore implements ProjectReportStore {
  readonly reports = new Map<string, ProjectReport>();
  readonly ledgerKeys = new Map<string, string>();
  saves = 0;

  add(report: ProjectReport): void {
    this.reports.set(report.id, structuredClone(report));
  }

  async get(id: string): Promise<ProjectReport | null> {
    const report = this.reports.get(id);
    return report ? structuredClone(report) : null;
  }

  async save(report: ProjectReport, ledgerKey?: string): Promise<void> {
    this.saves += 1;
    this.reports.set(report.id, structuredClone(report));
    if (ledgerKey) this.ledgerKeys.set(report.id, ledgerKey);
  }
}
