import type { CheckResult, ReviewState, StoredFinding } from '@/dashboard/state';
import type { SourceFile } from '@/review/context';

export interface IncrementalPlan {
  /** Files to send to Claude: changed since the last review, or never reviewed. */
  files: SourceFile[];
  /** Files of the pull request reviewed before and unchanged since. */
  unchanged: string[];
  /** Earlier findings on unchanged files that name no file changed since: kept as they are. */
  carried: StoredFinding[];
  /** Earlier findings on the other files: Claude confirms or resolves them. */
  previous: StoredFinding[];
  /** Every path the compare since the last review touched, reviewed or not (lockfiles included). */
  changed: string[];
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether a finding's text names `path`, whole or by its file name ("package-lock.json"). */
function names(finding: StoredFinding, path: string): boolean {
  const text = [finding.title, finding.explanation, finding.humanOnly ?? ''].join('\n');
  // Bounded, so "package-lock.json" is not found inside "apps/web/package-lock.json".
  const named = (candidate: string): boolean => new RegExp(`(^|[^\\w./-])${escapeRegExp(candidate)}(?![\\w-])`).test(text);
  const name = path.slice(path.lastIndexOf('/') + 1);
  return named(path) || (name !== path && name.includes('.') && named(name));
}

/**
 * Splits a pull request into what changed since the last review and what did not. `changedSince`
 * holds the paths the compare between the two commits touched (old and new names of renames).
 * An open finding that names another file changed since (a lockfile regenerated for a version change
 * in package.json) is judged again with its own file, even when that file did not change: the change
 * may be what resolves it, and a file Lyzard does not read (a lockfile) would never bring it back.
 */
export function planIncremental(files: SourceFile[], changedSince: Set<string>, review: ReviewState): IncrementalPlan {
  const reviewed = new Set(review.reviewedFiles ?? []);
  const recheck = new Set(
    review.findings
      .filter((finding) => finding.status === 'open' && [...changedSince].some((path) => path !== finding.path && names(finding, path)))
      .map((finding) => finding.path),
  );
  const isUnchanged = (file: SourceFile): boolean =>
    reviewed.has(file.path) &&
    !recheck.has(file.path) &&
    !changedSince.has(file.path) &&
    (file.previousPath === null || !changedSince.has(file.previousPath));
  const unchanged = files.filter(isUnchanged).map((file) => file.path);
  const unchangedSet = new Set(unchanged);
  return {
    files: files.filter((file) => !unchangedSet.has(file.path)),
    unchanged,
    carried: review.findings.filter((finding) => unchangedSet.has(finding.path)),
    previous: review.findings.filter((finding) => !unchangedSet.has(finding.path)),
    changed: [...changedSince],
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
