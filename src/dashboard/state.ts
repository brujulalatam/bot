import { createHmac, timingSafeEqual } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import type { DependencyRelease } from '@/ci/release';
import type { SearchReplaceEdit } from '@/diff/edits';
import type { PreparedChange } from '@/fix/store';
import type { CheckStatus, CiCategory, Severity, Verdict } from '@/i18n/messages';
import type { Usage } from '@/llm/client';
import type { SecuritySummary } from '@/security/types';

export interface StoredFix {
  original: string;
  replacement: string;
  description: string;
  /** Other changes the fix needs, applied after the replacement (other places, other files, new files). */
  edits?: SearchReplaceEdit[];
}

export interface HumanOption {
  title: string;
  detail: string;
}

/**
 * The option a person picked for a finding that needs one. Only one option of a finding is applied: while one
 * runs or after it was pushed, the others are no longer offered; one that pushed nothing lets them pick again.
 * An option that changes files CI or the build run on their own goes to a pull request of its own (`proposed`).
 * `prepared`: that change could run code in CI as soon as it is pushed, so `change` waits for a person to read
 * its diff first.
 */
export interface ChosenOption {
  option: number;
  by: string;
  state: 'running' | 'prepared' | 'proposed' | 'applied' | 'failed';
  /** Only with `prepared`. */
  change?: PreparedChange;
  /** Only with `proposed`. */
  pull?: { number: number; url: string };
  sha: string | null;
  at: string;
}

export interface StoredFinding {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  severity: Severity;
  category: string;
  title: string;
  explanation: string;
  fix: StoredFix | null;
  /** Why there is no fix: a change only a person can make. */
  humanOnly?: string;
  /** With `humanOnly`: up to three ways to resolve it, one of which a person can ask Lyzard to apply. */
  humanOptions?: HumanOption[];
  /** The one of `humanOptions` a person picked, and how applying it went. */
  chosenOption?: ChosenOption;
  /** Whether the range is inside the diff (GitHub only accepts inline comments there). */
  inDiff: boolean;
  inlineCommentId: number | null;
  status: 'open' | 'applied';
  appliedSha: string | null;
  /** Security tools whose results this finding confirms. */
  sources?: Array<{ tool: string; rule: string }>;
  /**
   * Reported by the security scan itself, not by Claude: a vulnerable or suspicious dependency.
   * Recomputed on every review, so it is never carried forward or shown to Claude as a previous finding.
   */
  scanner?: boolean;
}

export interface CheckResult {
  name: string;
  status: CheckStatus;
  details: string;
}

export interface ReviewState {
  sha: string;
  at: string;
  verdict: Verdict;
  summary: string;
  findings: StoredFinding[];
  resolvedSinceLast: number;
  checks: CheckResult[];
  usage: Usage | null;
  error: string | null;
  note: string | null;
  /** Per-file walkthrough, kept so an incremental review can update it. */
  walkthrough?: Array<{ path: string; change: string }>;
  /**
   * Files of the pull request Claude was shown at `sha` (diff included). An incremental review sends
   * again only the files changed since, plus any not in this list. Absent: the next review is full.
   */
  reviewedFiles?: string[];
  /** The security scan of this review: tools that ran and what they found. */
  security?: SecuritySummary;
}

export interface CiGroupState {
  id: string;
  jobs: string[];
  category: CiCategory;
  title: string;
  rootCause: string;
  evidence: string;
  suggestedFix: string;
  edits: SearchReplaceEdit[];
  commitMessage: string | null;
  /** The version another repository has to release for this failure to go away; Lyzard can do it when asked. */
  release?: DependencyRelease;
  /** Workflow runs to re-run for this group. */
  runIds: number[];
}

export interface CiState {
  sha: string;
  at: string;
  analyzedKeys: string[];
  groups: CiGroupState[];
  autofixAttempts: number;
  usage: Usage | null;
  error: string | null;
}

export interface ActionStatus {
  state: 'running' | 'done' | 'failed';
  message: string;
  commitSha: string | null;
}

export interface DashboardState {
  v: 1;
  /**
   * The pull request this state belongs to ("owner/repo#number", lowercase). Part of the signed
   * payload, so a state copied to another pull request is rejected even without a ledger.
   */
  pr?: string;
  paused: boolean;
  /** Head commit Lyzard is currently reviewing, shown as "Reviewing…" until the result lands. */
  reviewingSha: string | null;
  configError: string | null;
  /** The previous state failed its integrity check (edited, replayed or copied) and was discarded. */
  stateReset: boolean;
  review: ReviewState | null;
  ci: CiState | null;
  /**
   * CI fixes Lyzard pushed on this pull request. Kept outside `ci`, which a new head commit clears,
   * so `ci.max_autofix_attempts` bounds the whole pull request and not each commit.
   */
  ciAutofixAttempts?: number;
  actions: Record<string, ActionStatus>;
}

export function emptyState(): DashboardState {
  return {
    v: 1,
    paused: false,
    reviewingSha: null,
    configError: null,
    stateReset: false,
    review: null,
    ci: null,
    actions: {},
  };
}

const sign = (payload: string, secret: string): string =>
  createHmac('sha256', secret).update(payload).digest('base64url').slice(0, 32);

/**
 * The state lives in the dashboard comment itself. It is compressed and signed, so an edited
 * comment cannot smuggle a different "fix" into a commit; with a ledger configured, its digest is
 * also recorded on Stellar, which rules out replaying an older signed state.
 */
export function encodeState(state: DashboardState, secret: string): string {
  const payload = deflateRawSync(Buffer.from(JSON.stringify(state), 'utf8')).toString('base64url');
  return `${payload}.${sign(payload, secret)}`;
}

export function decodeState(token: string, secret: string): DashboardState | null {
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return null;
  const expected = Buffer.from(sign(payload, secret));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  try {
    const state = JSON.parse(inflateRawSync(Buffer.from(payload, 'base64url')).toString('utf8')) as DashboardState;
    return state.v === 1 ? { ...emptyState(), ...state } : null;
  } catch {
    return null;
  }
}

const STATE_PATTERN = /<!-- lyzard:state ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+) -->/;

export function stateMarker(token: string): string {
  return `<!-- lyzard:state ${token} -->`;
}

export function stateComment(state: DashboardState, secret: string): string {
  return stateMarker(encodeState(state, secret));
}

/** The raw state token in a dashboard comment, before any verification. */
export function extractStateToken(body: string): string | null {
  return STATE_PATTERN.exec(body)?.[1] ?? null;
}

export function extractState(body: string, secret: string): DashboardState | null {
  const token = extractStateToken(body);
  return token ? decodeState(token, secret) : null;
}
