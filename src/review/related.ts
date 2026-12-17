import { defuseTags, promptAttribute } from '@/core/text';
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

export function relatedSection(usages: RelatedUsage[]): string {
  if (usages.length === 0) return '';
  const blocks = usages.map(
    (usage) => `<usage path="${promptAttribute(usage.path)}" uses="${promptAttribute(usage.names.join(', '))}">\n${defuseTags(usage.text)}\n</usage>`,
  );
  return `<related_code note="code outside this pull request that uses definitions it changes, line-numbered. Use it to judge whether the change breaks a caller; report such problems at the changed lines in the diff, never on these files.">\n${blocks.join('\n')}\n</related_code>`;
}
