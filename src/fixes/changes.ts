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

/**
 * Applies several findings' fixes. Per file, the replacements of reported lines go first, bottom-up so
 * line numbers stay valid; then the fixes' other edits, in order (they match by content, as CI fixes).
 */
export function findingsToChanges(findings: StoredFinding[]): FileChange[] {
  const lineFixes = new Map<string, StoredFinding[]>();
  const edits = new Map<string, Array<{ finding: StoredFinding; edit: SearchReplaceEdit }>>();
  for (const finding of findings) {
    if (!finding.fix) continue;
    lineFixes.set(finding.path, [...(lineFixes.get(finding.path) ?? []), finding]);
    for (const edit of finding.fix.edits ?? []) edits.set(edit.path, [...(edits.get(edit.path) ?? []), { finding, edit }]);
  }
  const paths = [...new Set([...lineFixes.keys(), ...edits.keys()])];
  return paths.map((path) => ({
    path,
    transform: (content) => {
      let current = content;
      for (const finding of [...(lineFixes.get(path) ?? [])].sort((a, b) => b.startLine - a.startLine)) {
        const result = applyLineFix(current, { ...finding.fix!, startLine: finding.startLine, endLine: finding.endLine });
        if (!result.ok) return { ok: false, reason: `${finding.title}: ${result.reason}` };
        current = result.content;
      }
      for (const { finding, edit } of edits.get(path) ?? []) {
        const result = applySearchReplace(current, edit.find, edit.replace);
        if (!result.ok) return { ok: false, reason: `${finding.title}: ${result.reason} (${path})` };
        current = result.content;
      }
      return { ok: true, content: current ?? '' };
    },
  }));
}
