import { createHash } from 'node:crypto';
import type { SymbolCache } from '@/graph/cache';
import { CodeGraph, type PathAlias } from '@/graph/graph';
import { type FileSymbols, languageOf, parseSource } from '@/graph/parse';
import { readTarGz } from '@/graph/tar';
import { looksBinary } from '@/github/files';
import type { Octokit, RepoRef } from '@/github/types';

export interface GraphLoadOptions {
  /** Most source files parsed; bigger repositories keep the shallowest ones. */
  maxFiles: number;
  /** Paths left out of the graph (ignored, generated, vendored). */
  ignore: (path: string) => boolean;
  /** Contents already at hand, by path (e.g. a pull request's changed files); null removes a file. */
  overrides?: Map<string, string | null>;
  /** Keep the text of the files downloaded for this build in `contents`, for a caller that reads them too. */
  keepContents?: boolean;
}

export interface LoadedGraph {
  graph: CodeGraph;
  /** Blob SHA of every file in the graph, by path. */
  blobs: Map<string, string>;
  /** Files read from GitHub for this build (cache misses). */
  fetched: number;
  /** Reads a file of the graph's commit (one blob request). */
  read: (path: string) => Promise<string | null>;
  /** Text of the files downloaded for this build, with `keepContents`. */
  contents: Map<string, string>;
}

const MAX_SOURCE_BYTES = 256_000;
const CONCURRENCY = 8;
/** Past this many uncached files, one tarball download beats a request per file. */
const TARBALL_MIN_MISSES = 60;
/** Largest repository (sum of blob sizes) fetched as a tarball. */
const TARBALL_MAX_BYTES = 120_000_000;
/** Most files fetched one by one in a build; the rest join the graph on later builds. */
const MAX_BLOB_FETCHES = 400;

/** JSON with comments and trailing commas, as tsconfig files are written. */
function parseJsonc(text: string): unknown {
  const withoutComments = text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match, string: string | undefined) => string ?? '');
  return JSON.parse(withoutComments.replace(/,(\s*[}\]])/g, '$1'));
}

/** Path aliases from a root tsconfig: `"@/*": ["src/*"]` with an optional `baseUrl`. */
export function tsconfigAliases(text: string): PathAlias[] {
  try {
    const config = parseJsonc(text) as { compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } };
    const baseUrl = (config.compilerOptions?.baseUrl ?? '.').replace(/^\.\/?/, '').replace(/\/$/, '');
    return Object.entries(config.compilerOptions?.paths ?? {})
      .filter(([pattern]) => pattern.endsWith('*'))
      .map(([pattern, targets]) => ({
        prefix: pattern.slice(0, -1),
        targets: targets
          .filter((target) => target.endsWith('*'))
          .map((target) => `${baseUrl ? `${baseUrl}/` : ''}${target.slice(0, -1).replace(/^\.\//, '')}`),
      }))
      .sort((a, b) => b.prefix.length - a.prefix.length);
  } catch {
    return [];
  }
}

/** The SHA git gives a blob with this content. */
function gitBlobSha(content: Buffer): string {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

async function mapLimit<T>(items: T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await run(item);
    }
  });
  await Promise.all(workers);
}

/**
 * Builds the code graph of a commit: one tree listing, then only the blobs the symbol cache has
 * not seen. Returns null for repositories without source files Lyzard can parse.
 */
export async function loadCodeGraph(
  octokit: Octokit,
  repo: RepoRef,
  ref: string,
  cache: SymbolCache,
  options: GraphLoadOptions,
): Promise<LoadedGraph | null> {
  const { data: tree } = await octokit.rest.git.getTree({ owner: repo.owner, repo: repo.repo, tree_sha: ref, recursive: 'true' });
  const blobs = tree.tree.filter((entry) => entry.type === 'blob' && entry.path && entry.sha);
  const readBlob = async (sha: string): Promise<string | null> => {
    const { data } = await octokit.rest.git.getBlob({ owner: repo.owner, repo: repo.repo, file_sha: sha });
    const text = Buffer.from(data.content, data.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
    return looksBinary(text) ? null : text;
  };

  const sources = blobs
    .filter((entry) => languageOf(entry.path!) !== null && (entry.size ?? 0) <= MAX_SOURCE_BYTES && !options.ignore(entry.path!))
    .sort((a, b) => a.path!.split('/').length - b.path!.split('/').length || a.path!.localeCompare(b.path!))
    .slice(0, options.maxFiles);
  if (sources.length === 0) return null;

  const config = new Map(blobs.filter((entry) => entry.path === 'tsconfig.json' || entry.path === 'go.mod').map((entry) => [entry.path!, entry.sha!]));
  const tsconfig = config.has('tsconfig.json') ? await readBlob(config.get('tsconfig.json')!) : null;
  const goMod = config.has('go.mod') ? await readBlob(config.get('go.mod')!) : null;

  const files = new Map<string, FileSymbols>();
  const shas = new Map<string, string>();
  const misses: typeof sources = [];
  for (const entry of sources) {
    if (options.overrides?.has(entry.path!)) continue;
    const symbols = cache.get(repo.owner, repo.repo, entry.sha!);
    if (symbols) {
      files.set(entry.path!, symbols);
      shas.set(entry.path!, entry.sha!);
    } else misses.push(entry);
  }

  const contents = new Map<string, string>();
  const store = (path: string, sha: string, text: string | null, cacheable = true): void => {
    if (options.keepContents && text !== null && !looksBinary(text)) contents.set(path, text);
    const symbols = text === null || looksBinary(text) ? null : parseSource(path, text);
    if (!symbols) return;
    if (cacheable) cache.set(repo.owner, repo.repo, sha, symbols);
    files.set(path, symbols);
    shas.set(path, sha);
  };
  let fetched = 0;
  const totalBytes = blobs.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
  // A truncated tree undercounts the repository, so its size says nothing about the tarball's.
  if (!tree.truncated && misses.length >= TARBALL_MIN_MISSES && totalBytes <= TARBALL_MAX_BYTES) {
    // GitHub's tarball has one top folder ("owner-repo-sha/") before the repository's paths.
    const bySha = new Map(misses.map((entry) => [entry.path!, entry.sha!]));
    const { data } = await octokit.rest.repos.downloadTarballArchive({ owner: repo.owner, repo: repo.repo, ref });
    const archive = Buffer.from(data as ArrayBuffer);
    // Tar adds a 512-byte header and up to 511 bytes of padding per entry, plus a few for folders.
    const limit = totalBytes + (tree.tree.length + 16) * 2048;
    for (const entry of readTarGz(archive, (path) => bySha.has(path.slice(path.indexOf('/') + 1)), limit)) {
      const path = entry.path.slice(entry.path.indexOf('/') + 1);
      const sha = bySha.get(path)!;
      // The tarball is fetched by ref apart from the tree: after a push in between, its content is not
      // the blob the tree named, and caching it under that SHA would poison the cache.
      store(path, sha, entry.content.toString('utf8'), gitBlobSha(entry.content) === sha);
      fetched += 1;
    }
  } else {
    await mapLimit(misses.slice(0, MAX_BLOB_FETCHES), CONCURRENCY, async (entry) => {
      store(entry.path!, entry.sha!, await readBlob(entry.sha!));
      fetched += 1;
    });
  }
  for (const [path, content] of options.overrides ?? []) {
    const symbols = content === null ? null : parseSource(path, content);
    if (symbols) files.set(path, symbols);
    else files.delete(path);
  }
  cache.save(repo.owner, repo.repo, new Set(shas.values()));

  return {
    graph: new CodeGraph(files, {
      aliases: tsconfig ? tsconfigAliases(tsconfig) : [],
      goModule: goMod ? (/^module\s+(\S+)/m.exec(goMod)?.[1] ?? null) : null,
    }),
    blobs: shas,
    fetched,
    contents,
    read: async (path) => {
      const sha = shas.get(path);
      return sha ? readBlob(sha) : null;
    },
  };
}
