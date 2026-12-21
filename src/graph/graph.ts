import type { FileSymbols, SymbolDef } from '@/graph/parse';

/** A path alias from tsconfig `paths`: `@/*` → `src/*`. */
export interface PathAlias {
  prefix: string;
  targets: string[];
}

export interface GraphOptions {
  /** TypeScript path aliases (from tsconfig.json). */
  aliases?: PathAlias[];
  /** Go module path (from go.mod), to tell the repository's own packages from dependencies. */
  goModule?: string | null;
}

/** Import edges weigh more than edges inferred from a shared identifier. */
const IMPORT_WEIGHT = 2;
const REFERENCE_WEIGHT = 1;
/** A name defined in more files than this (`get`, `run`, `Error`) links nothing. */
const MAX_DEFINERS = 4;

const TS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte'];

const dirname = (path: string): string => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

/** Joins and normalizes `a/b` + `../c` without leaving the repository. */
function joinPath(base: string, relative: string): string | null {
  const parts = base === '' ? [] : base.split('/');
  for (const part of relative.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join('/');
}

/**
 * The repository's own files a source file depends on: imports resolved per language, plus files
 * that define (and export) the identifiers it uses, like Aider's repository map.
 */
export class CodeGraph {
  readonly files: Map<string, FileSymbols>;
  /** from → to → weight */
  private readonly out = new Map<string, Map<string, number>>();
  private readonly in = new Map<string, Map<string, number>>();
  private readonly byDirectory = new Map<string, string[]>();
  private readonly bySuffix = new Map<string, string[]>();
  private readonly options: GraphOptions;

  constructor(files: Map<string, FileSymbols>, options: GraphOptions = {}) {
    this.files = files;
    this.options = options;
    for (const path of [...files.keys()].sort()) {
      const directory = dirname(path);
      this.byDirectory.set(directory, [...(this.byDirectory.get(directory) ?? []), path]);
      const withoutExtension = path.replace(/\.[^./]+$/, '');
      const parts = withoutExtension.split('/');
      for (let start = 0; start < parts.length; start += 1) {
        const suffix = parts.slice(start).join('/');
        this.bySuffix.set(suffix, [...(this.bySuffix.get(suffix) ?? []), path]);
      }
    }

    const definers = new Map<string, string[]>();
    for (const [path, symbols] of files) {
      for (const definition of symbols.definitions) {
        if (!definition.exported || definition.kind === 'method') continue;
        const list = definers.get(definition.name) ?? [];
        if (!list.includes(path)) list.push(path);
        definers.set(definition.name, list);
      }
    }

    for (const [path, symbols] of files) {
      for (const specifier of symbols.imports) {
        for (const target of this.resolve(path, specifier, symbols.language, options)) {
          if (target !== path) this.addEdge(path, target, IMPORT_WEIGHT);
        }
      }
      for (const name of symbols.references) {
        const targets = definers.get(name);
        if (!targets || targets.length > MAX_DEFINERS) continue;
        for (const target of targets) {
          // A shared name across languages (a Rust test and a TypeScript module) is a coincidence.
          if (target !== path && files.get(target)!.language === symbols.language) {
            this.addEdge(path, target, REFERENCE_WEIGHT / targets.length);
          }
        }
      }
    }
  }

  private addEdge(from: string, to: string, weight: number): void {
    const out = this.out.get(from) ?? new Map<string, number>();
    out.set(to, (out.get(to) ?? 0) + weight);
    this.out.set(from, out);
    const incoming = this.in.get(to) ?? new Map<string, number>();
    incoming.set(from, (incoming.get(from) ?? 0) + weight);
    this.in.set(to, incoming);
  }

  private existing(candidates: string[]): string[] {
    return candidates.filter((candidate) => this.files.has(candidate));
  }

  private resolveTs(base: string): string[] {
    const direct = this.existing([base]);
    if (direct.length > 0) return direct;
    // ESM TypeScript imports "./x.js" for "./x.ts".
    const stem = base.replace(/\.(?:js|jsx|mjs|cjs)$/, '');
    for (const extension of TS_EXTENSIONS) {
      const found = this.existing([`${stem}${extension}`]);
      if (found.length > 0) return found;
    }
    for (const extension of TS_EXTENSIONS) {
      const found = this.existing([`${stem}/index${extension}`]);
      if (found.length > 0) return found;
    }
    return [];
  }

  private resolve(from: string, specifier: string, language: FileSymbols['language'], options: GraphOptions): string[] {
    const directory = dirname(from);
    switch (language) {
      case 'typescript': {
        if (specifier.startsWith('.')) {
          const base = joinPath(directory, specifier);
          return base === null ? [] : this.resolveTs(base);
        }
        for (const alias of options.aliases ?? []) {
          if (!specifier.startsWith(alias.prefix)) continue;
          const rest = specifier.slice(alias.prefix.length);
          for (const target of alias.targets) {
            const base = joinPath('', `${target}${rest}`);
            const found = base === null ? [] : this.resolveTs(base);
            if (found.length > 0) return found;
          }
        }
        return [];
      }
      case 'python': {
        const dots = /^\.*/.exec(specifier)![0].length;
        const module = specifier.slice(dots).replace(/\./g, '/');
        const roots: string[] = [];
        if (dots > 0) {
          let root: string | null = directory;
          for (let level = 1; level < dots && root !== null; level += 1) root = joinPath(root, '..');
          if (root !== null) roots.push(root);
        } else roots.push('', 'src', 'lib');
        for (const root of roots) {
          const base = joinPath(root, module || '.');
          if (base === null) continue;
          const found = this.existing([`${base}.py`, `${base}/__init__.py`]);
          if (found.length > 0) return found;
        }
        return [];
      }
      case 'go': {
        if (!options.goModule || !specifier.startsWith(`${options.goModule}/`)) return [];
        const packageDirectory = specifier.slice(options.goModule.length + 1);
        return (this.byDirectory.get(packageDirectory) ?? []).filter((path) => path.endsWith('.go') && !path.endsWith('_test.go'));
      }
      case 'rust': {
        if (/^\w+$/.test(specifier)) {
          // `mod name;` next to this file.
          const sibling = directory === '' ? specifier : `${directory}/${specifier}`;
          const ownDirectory = from.replace(/(?:mod|lib|main)\.rs$|\.rs$/, '');
          return this.existing([`${sibling}.rs`, `${sibling}/mod.rs`, `${ownDirectory}/${specifier}.rs`, `${ownDirectory}/${specifier}/mod.rs`]).slice(0, 1);
        }
        const parts = specifier.split('::');
        let root: string | null;
        if (parts[0] === 'crate') {
          const source = from.indexOf('src/');
          root = source === -1 ? 'src' : from.slice(0, source + 3);
          parts.shift();
        } else if (parts[0] === 'super' || parts[0] === 'self') {
          root = parts[0] === 'super' ? joinPath(directory, '..') : directory;
          parts.shift();
        } else return [];
        // `use crate::a::b::Item`: try the longest module path that exists.
        for (let length = parts.length; length > 0 && root !== null; length -= 1) {
          const base = joinPath(root, parts.slice(0, length).join('/'));
          if (base === null) continue;
          const found = this.existing([`${base}.rs`, `${base}/mod.rs`]);
          if (found.length > 0) return found;
        }
        return [];
      }
      case 'jvm':
      case 'php': {
        // `com.acme.User` → …/com/acme/User.java; `App\\Models\\User` → app/Models/User.php (PSR-4 roots
        // differ from namespaces, so leading segments are dropped until something matches).
        const segments = specifier.replace(/\\/g, '/').replace(/\./g, language === 'jvm' ? '/' : '.').replace(/\/\*$/, '').split('/');
        for (let start = 0; segments.length - start >= 2; start += 1) {
          const matches = this.bySuffix.get(segments.slice(start).join('/')) ?? [];
          if (matches.length > 0) return matches.length <= MAX_DEFINERS ? matches : [];
        }
        return [];
      }
      case 'ruby': {
        const base = joinPath(directory, specifier) ?? specifier;
        return this.existing([`${base}.rb`, base, `lib/${specifier}.rb`, `${specifier}.rb`]).slice(0, 1);
      }
      case 'c': {
        const base = joinPath(directory, specifier);
        const relative = base === null ? [] : this.existing([base]);
        if (relative.length > 0) return relative;
        const matches = this.bySuffix.get(specifier.replace(/\.[^./]+$/, '')) ?? [];
        return matches.filter((path) => path.endsWith(specifier.slice(specifier.lastIndexOf('.')))).slice(0, 1);
      }
      default:
        return [];
    }
  }

  /**
   * The repository files an import written in `from` points at (`./db.js`, `@/jobs/branches`): what a
   * request that names a module, not a file, means.
   */
  resolveImport(from: string, specifier: string): string[] {
    const language = this.files.get(from)?.language ?? 'typescript';
    return this.resolve(from, specifier, language, this.options);
  }

  /** Files this file depends on, strongest first. */
  dependencies(path: string): string[] {
    return [...(this.out.get(path) ?? new Map<string, number>())].sort((a, b) => b[1] - a[1]).map(([target]) => target);
  }

  /** Files that depend on this file, strongest first. */
  dependents(path: string): string[] {
    return [...(this.in.get(path) ?? new Map<string, number>())].sort((a, b) => b[1] - a[1]).map(([source]) => source);
  }

  /**
   * PageRank over the dependency edges: files many others rely on rank high. With `focus`, the walk
   * restarts at those files, so the ranking favours what is close to them.
   */
  rank(focus: Iterable<string> = []): Map<string, number> {
    const nodes = [...this.files.keys()];
    const count = nodes.length;
    const ranks = new Map<string, number>();
    if (count === 0) return ranks;
    const focused = [...focus].filter((path) => this.files.has(path));
    const restart = new Map<string, number>();
    for (const node of nodes) restart.set(node, focused.length > 0 ? 0 : 1 / count);
    for (const node of focused) restart.set(node, 1 / focused.length);
    for (const node of nodes) ranks.set(node, 1 / count);

    const damping = 0.85;
    const totals = new Map<string, number>();
    for (const node of nodes) {
      let total = 0;
      for (const weight of (this.out.get(node) ?? new Map<string, number>()).values()) total += weight;
      totals.set(node, total);
    }
    for (let iteration = 0; iteration < 30; iteration += 1) {
      let dangling = 0;
      for (const node of nodes) if (totals.get(node) === 0) dangling += ranks.get(node)!;
      const next = new Map<string, number>();
      for (const node of nodes) next.set(node, (1 - damping + damping * dangling) * restart.get(node)!);
      for (const node of nodes) {
        const total = totals.get(node)!;
        if (total === 0) continue;
        const share = (damping * ranks.get(node)!) / total;
        for (const [target, weight] of this.out.get(node)!) next.set(target, next.get(target)! + share * weight);
      }
      let delta = 0;
      for (const node of nodes) delta += Math.abs(next.get(node)! - ranks.get(node)!);
      for (const [node, value] of next) ranks.set(node, value);
      if (delta < 1e-6) break;
    }
    return ranks;
  }

  /**
   * Groups files that depend on each other (weighted label propagation over undirected edges),
   * so a big project can be read in coherent parts. Deterministic: same graph, same groups.
   */
  communities(paths: Iterable<string> = this.files.keys()): string[][] {
    const members = [...new Set(paths)].filter((path) => this.files.has(path)).sort();
    const inside = new Set(members);
    const label = new Map(members.map((path) => [path, path]));
    const neighbours = (path: string): Map<string, number> => {
      const weights = new Map<string, number>();
      for (const edges of [this.out.get(path), this.in.get(path)]) {
        for (const [other, weight] of edges ?? []) {
          if (inside.has(other) && other !== path) weights.set(other, (weights.get(other) ?? 0) + weight);
        }
      }
      return weights;
    };
    for (let round = 0; round < 20; round += 1) {
      let changed = false;
      for (const path of members) {
        const votes = new Map<string, number>();
        for (const [other, weight] of neighbours(path)) {
          const otherLabel = label.get(other)!;
          votes.set(otherLabel, (votes.get(otherLabel) ?? 0) + weight);
        }
        if (votes.size === 0) continue;
        const best = [...votes].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
        if (best !== label.get(path)) {
          label.set(path, best);
          changed = true;
        }
      }
      if (!changed) break;
    }
    const groups = new Map<string, string[]>();
    for (const path of members) groups.set(label.get(path)!, [...(groups.get(label.get(path)!) ?? []), path]);
    return [...groups.values()].sort((a, b) => b.length - a.length || a[0]!.localeCompare(b[0]!));
  }

  /** Top-level definitions of a file other files can use (what a repository map shows). */
  outline(path: string, max = 30): SymbolDef[] {
    const symbols = this.files.get(path);
    if (!symbols) return [];
    const visible = symbols.definitions.filter((definition) => definition.exported || definition.kind !== 'method');
    return visible.slice(0, max);
  }

  /**
   * A compact map of the given files, in order: each path with its main definitions and their
   * line numbers, until the character budget runs out.
   */
  repoMap(paths: string[], budgetChars: number, perFile = 12): string {
    const blocks: string[] = [];
    let used = 0;
    for (const path of paths) {
      const definitions = this.outline(path, perFile);
      const block = [path, ...definitions.map((definition) => `  ${definition.line}: ${definition.signature}`)].join('\n');
      if (used + block.length + 1 > budgetChars) break;
      blocks.push(block);
      used += block.length + 1;
    }
    return blocks.join('\n');
  }
}
