export interface SearchReplaceEdit {
  path: string;
  /** Exact text to replace. Empty means "create this file" and only works if it does not exist. */
  find: string;
  replace: string;
}

export interface LineFix {
  startLine: number;
  endLine: number;
  /** The lines as they were when the fix was suggested, joined with \n. */
  original: string;
  replacement: string;
}

export type EditResult = { ok: true; content: string } | { ok: false; reason: string };

const detectEol = (content: string): '\r\n' | '\n' => (content.includes('\r\n') ? '\r\n' : '\n');
const toLf = (text: string): string => text.replace(/\r\n/g, '\n');

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

/** Replaces one exact, unique occurrence of `find`, keeping the file's line endings. */
export function applySearchReplace(content: string | null, find: string, replace: string): EditResult {
  if (find === '') {
    if (content !== null) return { ok: false, reason: 'the file already exists' };
    return { ok: true, content: replace };
  }
  if (content === null) return { ok: false, reason: 'the file does not exist' };

  const eol = detectEol(content);
  const normalized = toLf(content);
  const needle = toLf(find);
  const occurrences = countOccurrences(normalized, needle);
  if (occurrences === 0) return { ok: false, reason: 'the text to replace was not found' };
  if (occurrences > 1) return { ok: false, reason: 'the text to replace appears more than once' };

  const index = normalized.indexOf(needle);
  const updated = normalized.slice(0, index) + toLf(replace) + normalized.slice(index + needle.length);
  return { ok: true, content: eol === '\n' ? updated : updated.replace(/\n/g, '\r\n') };
}

/**
 * Applies a line-range fix. If the file moved since the suggestion, falls back to locating the
 * original lines by content; if they are gone or ambiguous the fix is stale.
 */
export function applyLineFix(content: string | null, fix: LineFix): EditResult {
  if (content === null) return { ok: false, reason: 'the file no longer exists' };
  const eol = detectEol(content);
  const lines = toLf(content).split('\n');
  const current = lines.slice(fix.startLine - 1, fix.endLine).join('\n');

  if (fix.startLine >= 1 && fix.endLine <= lines.length && current === toLf(fix.original)) {
    const replacement = fix.replacement === '' ? [] : toLf(fix.replacement).split('\n');
    lines.splice(fix.startLine - 1, fix.endLine - fix.startLine + 1, ...replacement);
    const updated = lines.join('\n');
    return { ok: true, content: eol === '\n' ? updated : updated.replace(/\n/g, '\r\n') };
  }

  const fallback = applySearchReplace(content, fix.original, fix.replacement);
  if (fallback.ok) return fallback;
  return { ok: false, reason: 'the code changed since this fix was suggested' };
}
