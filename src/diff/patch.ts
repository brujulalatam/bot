export type PatchLineKind = 'hunk' | 'add' | 'del' | 'context';

export interface PatchLine {
  kind: PatchLineKind;
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface ParsedPatch {
  lines: PatchLine[];
  /** Text of every line of the new file that appears in the diff (added or context), by line number. */
  newLines: Map<number, string>;
  /** Line numbers (new file) that the change added or modified. */
  addedLines: Set<number>;
  /** Hunk index of each new-file line; GitHub only accepts a multi-line comment inside one hunk. */
  hunkOf: Map<number, number>;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export function parsePatch(patch: string): ParsedPatch {
  const lines: PatchLine[] = [];
  const newLines = new Map<number, string>();
  const addedLines = new Set<number>();
  const hunkOf = new Map<number, number>();
  let oldNo = 0;
  let newNo = 0;
  let hunk = -1;

  for (const raw of patch.split('\n')) {
    const header = HUNK_HEADER.exec(raw);
    if (header) {
      oldNo = Number(header[1]);
      newNo = Number(header[2]);
      hunk += 1;
      lines.push({ kind: 'hunk', oldLine: null, newLine: null, text: raw });
      continue;
    }
    if (hunk === -1 || raw === '' || raw.startsWith('\\')) continue;

    const text = raw.slice(1).replace(/\r$/, '');
    switch (raw[0]) {
      case '+':
        lines.push({ kind: 'add', oldLine: null, newLine: newNo, text });
        newLines.set(newNo, text);
        addedLines.add(newNo);
        hunkOf.set(newNo, hunk);
        newNo += 1;
        break;
      case '-':
        lines.push({ kind: 'del', oldLine: oldNo, newLine: null, text });
        oldNo += 1;
        break;
      case ' ':
        lines.push({ kind: 'context', oldLine: oldNo, newLine: newNo, text });
        newLines.set(newNo, text);
        hunkOf.set(newNo, hunk);
        oldNo += 1;
        newNo += 1;
        break;
      default:
        break;
    }
  }

  return { lines, newLines, addedLines, hunkOf };
}

/**
 * Renders a patch with new-file line numbers in front of every line, so the model can cite exact
 * lines. Deleted lines have no number because they no longer exist.
 */
export function annotatePatch(parsed: ParsedPatch): string {
  const width = Math.max(4, ...Array.from(parsed.newLines.keys(), (line) => String(line).length));
  return parsed.lines
    .map((line) => {
      if (line.kind === 'hunk') return line.text;
      const number = line.newLine === null ? ' '.repeat(width) : String(line.newLine).padStart(width);
      const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ';
      return `${number} ${sign}${line.text}`;
    })
    .join('\n');
}

/** True when every line in the range is visible in the diff and belongs to the same hunk. */
export function isRangeCommentable(parsed: ParsedPatch, startLine: number, endLine: number): boolean {
  const hunk = parsed.hunkOf.get(startLine);
  if (hunk === undefined) return false;
  for (let line = startLine; line <= endLine; line += 1) {
    if (parsed.hunkOf.get(line) !== hunk) return false;
  }
  return true;
}

export function countChangedLines(parsed: ParsedPatch): number {
  return parsed.lines.filter((line) => line.kind === 'add' || line.kind === 'del').length;
}
