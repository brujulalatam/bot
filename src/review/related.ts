import { defuseTags, numberLines, promptAttribute } from '@/core/text';
import { usageExcerpt } from '@/graph/excerpt';
import type { CodeGraph } from '@/graph/graph';

export interface ChangedSource {
  path: string;
  /** New-file lines the change touches. */
  changedLines: number[];
}

export interface RelatedUsage {
  path: string;
  /** Changed definitions this file uses. */
  names: string[];
  /** Line-numbered usage sites. */
  text: string;
}

export interface RelatedOptions {
  maxFiles: number;
  budgetChars: number;
}

export const DEFAULT_RELATED: RelatedOptions = { maxFiles: 8, budgetChars: 14_000 };

/** Names of the definitions a change touches that other files can use. */
export function changedDefinitions(graph: CodeGraph, source: ChangedSource): string[] {
  const symbols = graph.files.get(source.path);
  if (!symbols) return [];
  const names = new Set<string>();
  for (const definition of symbols.definitions) {
    if (!definition.exported || definition.kind === 'method') continue;
    if (source.changedLines.some((line) => line >= definition.line && line <= definition.endLine)) names.add(definition.name);
  }
  return [...names];
}

/**
 * The blast radius of a pull request: files outside it that use a definition it changes, with the
 * lines where they use it. Claude sees the callers a change can break without rereading them whole.
 */
export async function relatedUsages(
  graph: CodeGraph,
  changed: ChangedSource[],
  inPullRequest: Set<string>,
  read: (path: string) => Promise<string | null>,
  options: RelatedOptions = DEFAULT_RELATED,
): Promise<RelatedUsage[]> {
  // Candidate files with the changed names they reference, strongest dependency first.
  const candidates = new Map<string, Set<string>>();
  for (const source of changed) {
    const names = changedDefinitions(graph, source);
    if (names.length === 0) continue;
    for (const dependent of graph.dependents(source.path)) {
      if (inPullRequest.has(dependent)) continue;
      const references = new Set(graph.files.get(dependent)?.references ?? []);
      const used = names.filter((name) => references.has(name));
      if (used.length === 0) continue;
      const set = candidates.get(dependent) ?? new Set<string>();
      for (const name of used) set.add(name);
      candidates.set(dependent, set);
    }
  }

  const ranks = graph.rank(changed.map((source) => source.path));
  const ordered = [...candidates].sort((a, b) => (ranks.get(b[0]) ?? 0) - (ranks.get(a[0]) ?? 0) || a[0].localeCompare(b[0]));
  const usages: RelatedUsage[] = [];
  let used = 0;
  for (const [path, names] of ordered) {
    if (usages.length >= options.maxFiles) break;
    const content = await read(path);
    if (content === null) continue;
    const excerpt = usageExcerpt(content, [...names]);
    if (!excerpt) continue;
    if (used + excerpt.text.length > options.budgetChars) continue;
    used += excerpt.text.length;
    usages.push({ path, names: excerpt.used.length > 0 ? excerpt.used : [...names], text: excerpt.text });
  }
  return usages;
}

export interface UsedDefinitions {
  path: string;
  /** Definitions of this file the changed files use. */
  names: string[];
  /** Line-numbered definitions: whole when short, else their first line. */
  text: string;
}

/** A definition this long or shorter is shown whole; a longer one only by its first line. */
const MAX_DEFINITION_LINES = 40;
/** Candidate files read to judge relevance, most central first. */
const MAX_CANDIDATE_FILES = 24;

export const DEFAULT_USED: RelatedOptions = { maxFiles: 8, budgetChars: 10_000 };

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * How much the changed lines need a definition: its name written there, and each member it declares
 * that they access (`.release(` → an interface or class with `release(`).
 */
export function accessedMembers(changedText: string): Set<string> {
  return new Set([...changedText.matchAll(/\.([A-Za-z_$][\w$]*)/g)].map((match) => match[1]!));
}

export function definitionRelevance(name: string, text: string, changedText: string, accessed: Set<string> = accessedMembers(changedText)): number {
  const mentioned = new RegExp(`(^|[^\\w$])${escapeRegExp(name)}(?![\\w$])`).test(changedText) ? 2 : 0;
  let members = 0;
  for (const member of accessed) {
    if (text.includes(member) && new RegExp(`(^|[^\\w$.])${escapeRegExp(member)}\\s*[?(:<]`, 'm').test(text)) members += 1;
  }
  return mentioned + members * 2;
}

/**
 * The other direction of the blast radius: definitions outside the pull request that its changed
 * files use (an interface whose members a change calls, a helper's signature). Without them a review
 * guesses whether `store.release` or `parse(text, options)` exists. `changedText` is the text of the
 * changed lines: definitions it needs most come first.
 */
export async function usedDefinitions(
  graph: CodeGraph,
  changed: string[],
  inPullRequest: Set<string>,
  read: (path: string) => Promise<string | null>,
  changedText = '',
  options: RelatedOptions = DEFAULT_USED,
): Promise<UsedDefinitions[]> {
  const candidates = new Map<string, Set<string>>();
  for (const path of changed) {
    const references = new Set(graph.files.get(path)?.references ?? []);
    for (const dependency of graph.dependencies(path)) {
      if (inPullRequest.has(dependency)) continue;
      const names = (graph.files.get(dependency)?.definitions ?? [])
        .filter((definition) => definition.exported && definition.kind !== 'method' && references.has(definition.name))
        .map((definition) => definition.name);
      if (names.length === 0) continue;
      const set = candidates.get(dependency) ?? new Set<string>();
      for (const name of names) set.add(name);
      candidates.set(dependency, set);
    }
  }

  const ranks = graph.rank(changed);
  const central = [...candidates]
    .sort((a, b) => (ranks.get(b[0]) ?? 0) - (ranks.get(a[0]) ?? 0) || a[0].localeCompare(b[0]))
    .slice(0, MAX_CANDIDATE_FILES);
  const accessed = accessedMembers(changedText);
  const scored: Array<{ path: string; score: number; order: number; names: string[]; text: string }> = [];
  for (const [order, [path, names]] of central.entries()) {
    const content = await read(path);
    if (content === null) continue;
    const lines = content.replace(/\r\n?/g, '\n').split('\n');
    const blocks: string[] = [];
    const shown: string[] = [];
    let score = 0;
    for (const definition of graph.files.get(path)!.definitions) {
      if (!names.has(definition.name) || definition.kind === 'method' || !definition.exported) continue;
      const whole = lines.slice(definition.line - 1, definition.endLine).join('\n');
      if (whole.trim() === '') continue;
      score = Math.max(score, definitionRelevance(definition.name, whole, changedText, accessed));
      const short = definition.endLine - definition.line + 1 <= MAX_DEFINITION_LINES;
      blocks.push(short ? numberLines(whole, definition.line) : `${numberLines(lines[definition.line - 1] ?? '', definition.line)} …`);
      shown.push(definition.name);
    }
    if (blocks.length > 0) scored.push({ path, score, order, names: shown, text: blocks.join('\n\n') });
  }

  // What the changed lines need first; among equals, the most central file.
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  const result: UsedDefinitions[] = [];
  let used = 0;
  for (const entry of scored) {
    if (result.length >= options.maxFiles) break;
    if (used + entry.text.length > options.budgetChars) continue;
    used += entry.text.length;
    result.push({ path: entry.path, names: entry.names, text: entry.text });
  }
  return result;
}

export function usedDefinitionsSection(definitions: UsedDefinitions[]): string {
  if (definitions.length === 0) return '';
  const blocks = definitions.map(
    (entry) => `<definitions path="${promptAttribute(entry.path)}" names="${promptAttribute(entry.names.join(', '))}">\n${defuseTags(entry.text)}\n</definitions>`,
  );
  return `<used_code note="definitions outside this pull request that its changed files use, line-numbered. Use them to check calls, members and types; report problems at the changed lines in the diff, never on these files.">\n${blocks.join('\n')}\n</used_code>`;
}

export function relatedSection(usages: RelatedUsage[]): string {
  if (usages.length === 0) return '';
  const blocks = usages.map(
    (usage) => `<usage path="${promptAttribute(usage.path)}" uses="${promptAttribute(usage.names.join(', '))}">\n${defuseTags(usage.text)}\n</usage>`,
  );
  return `<related_code note="code outside this pull request that uses definitions it changes, line-numbered. Use it to judge whether the change breaks a caller; report such problems at the changed lines in the diff, never on these files.">\n${blocks.join('\n')}\n</related_code>`;
}
