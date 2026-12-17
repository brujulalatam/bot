import { type SearchReplaceEdit, applyLineFix, applySearchReplace } from '@/diff/edits';
import type { StoredFinding } from '@/dashboard/state';
import type { FileChange } from '@/github/commit';

/** Groups search/replace edits per file so several edits to one file apply in order. */
export function editsToChanges(edits: SearchReplaceEdit[]): FileChange[] {
  const byPath = new Map<string, SearchReplaceEdit[]>();
  for (const edit of edits) byPath.set(edit.path, [...(byPath.get(edit.path) ?? []), edit]);
  return [...byPath].map(([path, fileEdits]) => ({
    path,
    transform: (content) => {
      let current = content;
      for (const edit of fileEdits) {
        const result = applySearchReplace(current, edit.find, edit.replace);
        if (!result.ok) return result;
        current = result.content;
      }
      return { ok: true, content: current ?? '' };
    },
  }));
}

/** Applies several findings' fixes; fixes in one file go bottom-up so line numbers stay valid. */
export function findingsToChanges(findings: StoredFinding[]): FileChange[] {
  const byPath = new Map<string, StoredFinding[]>();
  for (const finding of findings) {
    if (finding.fix) byPath.set(finding.path, [...(byPath.get(finding.path) ?? []), finding]);
  }
  return [...byPath].map(([path, fileFindings]) => ({
    path,
    transform: (content) => {
      let current = content;
      for (const finding of [...fileFindings].sort((a, b) => b.startLine - a.startLine)) {
        const result = applyLineFix(current, { ...finding.fix!, startLine: finding.startLine, endLine: finding.endLine });
        if (!result.ok) return { ok: false, reason: `${finding.title}: ${result.reason}` };
        current = result.content;
      }
      return { ok: true, content: current ?? '' };
    },
  }));
}
