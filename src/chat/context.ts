import type { CodeGraph } from '@/graph/graph';

export interface ChatContextOptions {
  maxFiles: number;
  /** All the files together. */
  budgetChars: number;
  /** A longer file is left out. */
  maxFileChars: number;
}

export const DEFAULT_CHAT_CONTEXT: ChatContextOptions = { maxFiles: 4, budgetChars: 60_000, maxFileChars: 40_000 };

/** Path-like words: `src/jobs/branches.ts`, `@/jobs/branches`, `./db.js`, `` `lib/util.py` ``. */
const PATH_WORD = /(?:^|[\s`'"(<[,])((?:@\/|\.{1,2}\/)?[\w@.-]+(?:\/[\w@.-]+)+)/g;

/**
 * Repository files a request names, as files (`src/jobs/branches.ts`) or as modules the way the
 * code imports them (`@/jobs/branches`), resolved from `from`.
 */
export function namedFiles(graph: CodeGraph, text: string, from: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(PATH_WORD)) {
    const word = match[1]!.replace(/[.,:;]+$/, '');
    const paths = graph.files.has(word) ? [word] : graph.resolveImport(from, word);
    for (const path of paths) if (!found.includes(path)) found.push(path);
  }
  return found;
}

/** Files `path` depends on that define something it uses, strongest first. */
function usedDependencies(graph: CodeGraph, path: string): string[] {
  const references = new Set(graph.files.get(path)?.references ?? []);
  return graph
    .dependencies(path)
    .filter((dependency) =>
      (graph.files.get(dependency)?.definitions ?? []).some((definition) => definition.exported && definition.kind !== 'method' && references.has(definition.name)),
    );
}

/**
 * Files outside the diff a chat request needs, whole so Lyzard can read and edit them: those its
 * text names first, then the files the focus files use definitions from. Skips files already shown,
 * unreadable ones and ones too long for the budget.
 */
export async function chatContextFiles(
  graph: CodeGraph,
  focus: string[],
  text: string,
  shown: Set<string>,
  read: (path: string) => Promise<string | null>,
  options: ChatContextOptions = DEFAULT_CHAT_CONTEXT,
): Promise<Map<string, string>> {
  const candidates = [...namedFiles(graph, text, focus[0] ?? ''), ...focus.flatMap((path) => usedDependencies(graph, path))];
  const files = new Map<string, string>();
  let used = 0;
  for (const path of candidates) {
    if (files.size >= options.maxFiles) break;
    if (shown.has(path) || files.has(path)) continue;
    const content = await read(path);
    if (content === null || content.length > options.maxFileChars || used + content.length > options.budgetChars) continue;
    used += content.length;
    files.set(path, content);
  }
  return files;
}
