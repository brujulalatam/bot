import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { FileSymbols } from '@/graph/parse';

/** Bump when the parser changes, so stale entries are parsed again. */
const PARSER_VERSION = 1;
/** Blobs no longer in the latest tree (other branches) stay this long after a build last saw them. */
const KEEP_UNSEEN_MS = 14 * 24 * 60 * 60 * 1000;
/** Most of those blobs kept per repository, the ones seen last. */
const MAX_UNSEEN_ENTRIES = 5_000;

interface CacheFile {
  version: number;
  /** Git blob SHA → parsed symbols. */
  entries: Record<string, FileSymbols>;
  /** Git blob SHA → when a build last had it in its tree (ms since the epoch). */
  seen?: Record<string, number>;
}

interface RepoEntries {
  symbols: Map<string, FileSymbols>;
  seen: Map<string, number>;
}

const safeSegment = (text: string): string => text.toLowerCase().replace(/[^a-z0-9._-]/g, '_');

/** Repositories whose parsed files stay in memory; older ones are read from disk again when needed. */
const MAX_REPOS_IN_MEMORY = 4;

/**
 * Parsed symbols per git blob, kept on disk per repository. A blob SHA names exact content, so an
 * entry never goes stale: a new review downloads and parses only the files that changed. Only the
 * repositories used last stay in memory, so a long-lived worker does not keep every one it saw.
 */
export class SymbolCache {
  /** Least recently used first. */
  private readonly repos = new Map<string, RepoEntries>();
  /** Writes `save` started that have not finished. */
  private readonly writes = new Set<Promise<void>>();

  /** `root` null keeps everything in memory (tests, `LYZARD_DATA_DIR` unset). */
  constructor(private readonly root: string | null) {}

  private file(owner: string, repo: string): string | null {
    return this.root === null ? null : join(this.root, safeSegment(owner), `${safeSegment(repo)}.json`);
  }

  private entries(owner: string, repo: string): RepoEntries {
    const key = `${owner}/${repo}`.toLowerCase();
    let entries = this.repos.get(key);
    if (entries) {
      this.repos.delete(key);
      this.repos.set(key, entries);
      return entries;
    }
    entries = { symbols: new Map(), seen: new Map() };
    const file = this.file(owner, repo);
    if (file && existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as CacheFile;
        if (parsed.version === PARSER_VERSION) {
          const loadedAt = Date.now();
          for (const [sha, symbols] of Object.entries(parsed.entries)) {
            entries.symbols.set(sha, symbols);
            entries.seen.set(sha, parsed.seen?.[sha] ?? loadedAt);
          }
        }
      } catch {
        // A corrupt cache is only a slower build.
      }
    }
    this.repos.set(key, entries);
    while (this.repos.size > MAX_REPOS_IN_MEMORY) this.repos.delete(this.repos.keys().next().value!);
    return entries;
  }

  get(owner: string, repo: string, sha: string): FileSymbols | undefined {
    return this.entries(owner, repo).symbols.get(sha);
  }

  set(owner: string, repo: string, sha: string, symbols: FileSymbols): void {
    this.entries(owner, repo).symbols.set(sha, symbols);
  }

  /**
   * Writes the repository's entries in the background (`flush` waits for it). Blobs of the latest tree
   * (`keep`) stay; blobs of other trees stay while a build saw them recently, so builds of different
   * branches do not prune each other.
   */
  save(owner: string, repo: string, keep: Set<string>): void {
    const now = Date.now();
    const { symbols, seen } = this.entries(owner, repo);
    for (const sha of keep) if (symbols.has(sha)) seen.set(sha, now);
    const drop = (sha: string): void => {
      symbols.delete(sha);
      seen.delete(sha);
    };
    const others: string[] = [];
    for (const sha of [...symbols.keys()]) {
      if (keep.has(sha)) continue;
      const last = seen.get(sha);
      if (last === undefined || now - last > KEEP_UNSEEN_MS) drop(sha);
      else others.push(sha);
    }
    others.sort((a, b) => (seen.get(a) ?? 0) - (seen.get(b) ?? 0));
    for (const sha of others.slice(0, Math.max(0, others.length - MAX_UNSEEN_ENTRIES))) drop(sha);

    const file = this.file(owner, repo);
    if (!file) return;
    const body: CacheFile = { version: PARSER_VERSION, entries: Object.fromEntries(symbols), seen: Object.fromEntries(seen) };
    const text = JSON.stringify(body);
    // A name of its own per write, so two builds of the same repository never share a temporary file.
    const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    const write = (async (): Promise<void> => {
      try {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(temporary, text);
        await rename(temporary, file);
      } catch {
        // A cache that cannot be written is only a slower next build.
        await rm(temporary, { force: true }).catch(() => undefined);
      }
    })();
    this.writes.add(write);
    void write.finally(() => this.writes.delete(write));
  }

  /** Waits for the writes `save` started. */
  async flush(): Promise<void> {
    await Promise.all([...this.writes]);
  }
}
