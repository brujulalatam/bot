import { defuseTags, numberLines, promptAttribute, truncate } from '@/core/text';
import { type ParsedPatch, annotatePatch, countChangedLines, parsePatch } from '@/diff/patch';
import { excerptFile } from '@/graph/excerpt';
import { parseSource } from '@/graph/parse';

export interface SourceFile {
  path: string;
  previousPath: string | null;
  status: string;
  /** Unified diff of the file (null for binary or huge files). */
  patch: string | null;
  /** Full text of the new version (null when deleted, binary, too large or not loaded). */
  content: string | null;
}

export interface PreparedContext {
  /** Prompt section with the diff and file contents. */
  text: string;
  parsed: Map<string, ParsedPatch>;
  contents: Map<string, string>;
  /** Files whose diff Claude saw; findings on other files are dropped. */
  included: Set<string>;
  omitted: string[];
  /** Files shown as an excerpt (changed code + outline) instead of whole. */
  excerpted: string[];
}

export interface DiffContextOptions {
  /** Add the new version of each changed file after the diffs (default true). */
  includeContents?: boolean;
  /**
   * Show large files as an excerpt: the changed code with its enclosing definitions and an outline
   * of the rest. Claude still gets every changed line; it just stops rereading untouched code.
   */
  excerpts?: boolean;
}

/** Share of a file's lines a diff must show for the file itself to add nothing. */
const WHOLE_FILE_SHOWN = 0.9;

function diffShowsWholeFile(parsed: ParsedPatch, content: string): boolean {
  const lines = content.split('\n').length - (content.endsWith('\n') ? 1 : 0);
  return lines > 0 && parsed.newLines.size >= lines * WHOLE_FILE_SHOWN;
}

/** New-file lines a change touches: added lines, plus the line next to each pure deletion. */
export function changeAnchors(parsed: ParsedPatch): number[] {
  const anchors = new Set(parsed.addedLines);
  let lastNew: number | null = null;
  let pendingDeletion = false;
  for (const line of parsed.lines) {
    if (line.kind === 'del') {
      pendingDeletion = true;
      continue;
    }
    if (line.newLine !== null) {
      if (pendingDeletion) anchors.add(line.newLine);
      lastNew = line.newLine;
    }
    if (line.kind === 'hunk' && pendingDeletion && lastNew !== null) anchors.add(lastNew);
    pendingDeletion = false;
  }
  if (pendingDeletion && lastNew !== null) anchors.add(lastNew);
  return [...anchors].sort((a, b) => a - b);
}

const MAX_PATCH_CHARS = 80_000;
const MAX_FILE_CHARS = 150_000;

/**
 * Builds the diff part of a prompt within a character budget. Diffs come first (largest changes
 * first), then the full new version of each file while the budget lasts, so Claude can check the
 * code around each change.
 */
export function prepareDiffContext(files: SourceFile[], budgetChars: number, options: DiffContextOptions = {}): PreparedContext {
  const includeContents = options.includeContents ?? true;
  const parsed = new Map<string, ParsedPatch>();
  for (const file of files) if (file.patch) parsed.set(file.path, parsePatch(file.patch));

  const byImpact = [...files]
    .filter((file) => parsed.has(file.path))
    .sort((a, b) => countChangedLines(parsed.get(b.path)!) - countChangedLines(parsed.get(a.path)!));

  let remaining = budgetChars;
  const included = new Set<string>();
  const omitted: string[] = files.filter((file) => !parsed.has(file.path)).map((file) => file.path);
  const diffBlocks = new Map<string, string>();

  for (const file of byImpact) {
    const annotated = truncate(annotatePatch(parsed.get(file.path)!), MAX_PATCH_CHARS);
    const renamed = file.previousPath ? ` previous_path="${promptAttribute(file.previousPath)}"` : '';
    const block = `<diff path="${promptAttribute(file.path)}" status="${file.status}"${renamed}>\n${defuseTags(annotated)}\n</diff>`;
    if (block.length > remaining) {
      omitted.push(file.path);
      continue;
    }
    remaining -= block.length;
    included.add(file.path);
    diffBlocks.set(file.path, block);
  }

  const contents = new Map<string, string>();
  const fileBlocks: string[] = [];
  const excerpted: string[] = [];
  if (includeContents) {
    for (const file of byImpact) {
      if (!included.has(file.path) || file.content === null) continue;
      if (options.excerpts && diffShowsWholeFile(parsed.get(file.path)!, file.content)) {
        // The line-numbered diff already shows (nearly) every line: a new file, or one rewritten.
        contents.set(file.path, file.content);
        continue;
      }
      const excerpt = options.excerpts
        ? excerptFile(file.content, parseSource(file.path, file.content), changeAnchors(parsed.get(file.path)!))
        : null;
      if (!excerpt && file.content.length > MAX_FILE_CHARS) continue;
      const block = excerpt
        ? `<file path="${promptAttribute(file.path)}" note="excerpt of the new version: changed code with its enclosing definitions, line-numbered; '~' lines outline definitions not shown">\n${defuseTags(excerpt.text)}\n</file>`
        : `<file path="${promptAttribute(file.path)}" note="full new version, line-numbered">\n${defuseTags(numberLines(file.content))}\n</file>`;
      if (block.length > remaining) continue;
      remaining -= block.length;
      // Fixes are checked against the whole file, whatever Claude was shown of it.
      contents.set(file.path, file.content);
      fileBlocks.push(block);
      if (excerpt) excerpted.push(file.path);
    }
  }

  const listing = files
    .map((file) => `- ${promptAttribute(file.path)} (${file.status}${included.has(file.path) ? '' : ', not shown'})`)
    .join('\n');
  const sections = [
    `<changed_files>\n${listing}\n</changed_files>`,
    ...byImpact.filter((file) => diffBlocks.has(file.path)).map((file) => diffBlocks.get(file.path)!),
    ...fileBlocks,
  ];
  if (omitted.length > 0) {
    sections.push(`<omitted_files reason="binary, too large or over the context budget">\n${omitted.map(promptAttribute).join('\n')}\n</omitted_files>`);
  }

  return { text: sections.join('\n\n'), parsed, contents, included, omitted, excerpted };
}
