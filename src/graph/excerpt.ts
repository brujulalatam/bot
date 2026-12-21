import type { FileSymbols, SymbolDef } from '@/graph/parse';

export interface ExcerptOptions {
  /** Files up to this many lines are shown whole. */
  fullLines: number;
  /** Lines of context kept around each change. */
  context: number;
  /** A definition this long or shorter that contains a change is shown whole. */
  maxDefinitionLines: number;
}

export const DEFAULT_EXCERPT: ExcerptOptions = { fullLines: 200, context: 4, maxDefinitionLines: 120 };

export interface Excerpt {
  /** Line-numbered text: kept lines as they are, the rest as an outline of its definitions. */
  text: string;
  /** Lines shown verbatim. */
  shownLines: number;
  totalLines: number;
}

const HEADER_LINES = 30;

function merge(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of sorted) {
    const last = merged.at(-1);
    if (last && start <= last[1] + 2) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/**
 * The parts of a changed file a reviewer needs: every changed line with some context, the whole
 * function or class around it when that is short enough, the imports at the top, and an outline
 * (signature + line number) of everything else. Null when the file is small enough to show whole.
 */
export function excerptFile(
  content: string,
  symbols: FileSymbols | null,
  changedLines: Iterable<number>,
  options: ExcerptOptions = DEFAULT_EXCERPT,
): Excerpt | null {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const total = lines.length;
  if (total <= options.fullLines) return null;

  const definitions = symbols?.definitions ?? [];
  const ranges: Array<[number, number]> = [];
  const firstDefinition = definitions.reduce((min, definition) => Math.min(min, definition.line), total + 1);
  ranges.push([1, Math.min(HEADER_LINES, firstDefinition - 1, total)]);

  let changed = 0;
  for (const line of changedLines) {
    if (line < 1 || line > total) continue;
    changed += 1;
    ranges.push([Math.max(1, line - options.context), Math.min(total, line + options.context)]);
    const enclosing = definitions
      .filter((definition) => definition.line <= line && line <= definition.endLine)
      .sort((a, b) => b.endLine - b.line - (a.endLine - a.line));
    // The innermost definition short enough to show whole; otherwise at least its signature line.
    const whole = [...enclosing].reverse().find((definition) => definition.endLine - definition.line + 1 <= options.maxDefinitionLines);
    if (whole) ranges.push([whole.line, whole.endLine]);
    for (const definition of enclosing) ranges.push([definition.line, definition.line]);
  }
  // A deleted-only change has no new lines: without anchors, show the file whole.
  if (changed === 0) return null;

  const kept = merge(ranges.filter(([start, end]) => end >= start));
  const width = String(total).length;
  const numbered = (line: number): string => `${String(line).padStart(width)}| ${lines[line - 1]}`;
  const outlineOf = (from: number, to: number): string[] =>
    definitions
      .filter((definition: SymbolDef) => definition.line >= from && definition.line <= to)
      .map((definition) => `${String(definition.line).padStart(width)}~ ${definition.signature}`);

  const out: string[] = [];
  let shown = 0;
  let cursor = 1;
  for (const [start, end] of kept) {
    if (start > cursor) {
      out.push(`… lines ${cursor}–${start - 1} not shown; definitions there:`, ...outlineOf(cursor, start - 1));
    }
    for (let line = start; line <= end; line += 1) out.push(numbered(line));
    shown += end - start + 1;
    cursor = end + 1;
  }
  if (cursor <= total) out.push(`… lines ${cursor}–${total} not shown; definitions there:`, ...outlineOf(cursor, total));
  return { text: out.join('\n'), shownLines: shown, totalLines: total };
}

/** Lines of `content` that use any of `names`, with one line of context each, line-numbered. */
export function usageExcerpt(content: string, names: string[], maxSites = 5): { text: string; used: string[] } | null {
  if (names.length === 0) return null;
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  // Every regex character escaped (Ruby's `valid?`, PHP's `$x`), longest names first, and identifier
  // lookarounds instead of `\b`, which fails next to `$`.
  const escaped = [...names].sort((a, b) => b.length - a.length).map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`(?<![\\w$])(${escaped.join('|')})(?![\\w$])`);
  const sites: number[] = [];
  const used = new Set<string>();
  for (let index = 0; index < lines.length && sites.length < maxSites; index += 1) {
    const match = pattern.exec(lines[index]!);
    if (!match) continue;
    // Import lines only say the name is used; the call sites are what matter.
    if (/^\s*(import|from|use|using|require|#include)\b/.test(lines[index]!) && sites.length < maxSites - 1) {
      used.add(match[1]!);
      continue;
    }
    used.add(match[1]!);
    sites.push(index + 1);
  }
  if (sites.length === 0) return null;
  const ranges = merge(sites.map((line) => [Math.max(1, line - 1), Math.min(lines.length, line + 1)] as [number, number]));
  const width = String(lines.length).length;
  const out: string[] = [];
  for (const [index, [start, end]] of ranges.entries()) {
    if (index > 0) out.push('…');
    for (let line = start; line <= end; line += 1) out.push(`${String(line).padStart(width)}| ${lines[line - 1]}`);
  }
  return { text: out.join('\n'), used: [...used] };
}
