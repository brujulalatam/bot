import type { CheckResult, ReviewState, StoredFinding } from '@/dashboard/state';
import type { SourceFile } from '@/review/context';

export interface IncrementalPlan {
  /** Files to send to Claude: changed since the last review, or never reviewed. */
  files: SourceFile[];
  /** Files of the pull request reviewed before and unchanged since. */
  unchanged: string[];
  /** Earlier findings on unchanged files: kept as they are. */
  carried: StoredFinding[];
  /** Earlier findings on the other files: Claude confirms or resolves them. */
  previous: StoredFinding[];
}

/**
 * Splits a pull request into what changed since the last review and what did not. `changedSince`
 * holds the paths the compare between the two commits touched (old and new names of renames).
 */
export function planIncremental(files: SourceFile[], changedSince: Set<string>, review: ReviewState): IncrementalPlan {
  const reviewed = new Set(review.reviewedFiles ?? []);
  const isUnchanged = (file: SourceFile): boolean =>
    reviewed.has(file.path) && !changedSince.has(file.path) && (file.previousPath === null || !changedSince.has(file.previousPath));
  const unchanged = files.filter(isUnchanged).map((file) => file.path);
  const unchangedSet = new Set(unchanged);
  return {
    files: files.filter((file) => !unchangedSet.has(file.path)),
    unchanged,
    carried: review.findings.filter((finding) => unchangedSet.has(finding.path)),
    previous: review.findings.filter((finding) => !unchangedSet.has(finding.path)),
  };
}

/** New check results win; a check the partial review could not judge keeps its earlier result. */
export function mergeChecks(previous: CheckResult[], current: CheckResult[]): CheckResult[] {
  const before = new Map(previous.map((check) => [check.name, check]));
  return current.map((check) => (check.status === 'not_applicable' ? (before.get(check.name) ?? check) : check));
}

/** The walkthrough of the whole pull request: new entries, then earlier ones of unchanged files. */
export function mergeWalkthrough(
  previous: Array<{ path: string; change: string }> | undefined,
  current: Array<{ path: string; change: string }>,
  unchanged: string[],
): Array<{ path: string; change: string }> {
  const keep = new Set(unchanged);
  const seen = new Set(current.map((entry) => entry.path));
  const carried = (previous ?? []).filter((entry) => keep.has(entry.path) && !seen.has(entry.path));
  return [...current, ...carried].slice(0, 40);
}
