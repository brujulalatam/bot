import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { FileSymbols } from '@/graph/parse';

/** Bump when the parser changes, so stale entries are parsed again. */
const PARSER_VERSION = 1;

interface CacheFile {
  version: number;
  /** Git blob SHA → parsed symbols. */
  entries: Record<string, FileSymbols>;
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
  private readonly repos = new Map<string, Map<string, FileSymbols>>();

  /** `root` null keeps everything in memory (tests, `LYZARD_DATA_DIR` unset). */
  constructor(private readonly root: string | null) {}

  private file(owner: string, repo: string): string | null {
    return this.root === null ? null : join(this.root, safeSegment(owner), `${safeSegment(repo)}.json`);
  }

  private entries(owner: string, repo: string): Map<string, FileSymbols> {
    const key = `${owner}/${repo}`.toLowerCase();
    let entries = this.repos.get(key);
    if (entries) {
      this.repos.delete(key);
      this.repos.set(key, entries);
      return entries;
    }
    entries = new Map();
    const file = this.file(owner, repo);
    if (file && existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as CacheFile;
        if (parsed.version === PARSER_VERSION) for (const [sha, symbols] of Object.entries(parsed.entries)) entries.set(sha, symbols);
      } catch {
        // A corrupt cache is only a slower build.
      }
    }
    this.repos.set(key, entries);
    while (this.repos.size > MAX_REPOS_IN_MEMORY) this.repos.delete(this.repos.keys().next().value!);
    return entries;
  }

  get(owner: string, repo: string, sha: string): FileSymbols | undefined {
    return this.entries(owner, repo).get(sha);
  }

  set(owner: string, repo: string, sha: string, symbols: FileSymbols): void {
    this.entries(owner, repo).set(sha, symbols);
  }

  /** Writes the repository's entries, dropping blobs no longer in `keep` (the latest tree). */
  save(owner: string, repo: string, keep: Set<string>): void {
    const entries = this.entries(owner, repo);
    for (const sha of [...entries.keys()]) if (!keep.has(sha)) entries.delete(sha);
    const file = this.file(owner, repo);
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    const temporary = `${file}.tmp`;
    const body: CacheFile = { version: PARSER_VERSION, entries: Object.fromEntries(entries) };
    writeFileSync(temporary, JSON.stringify(body));
    renameSync(temporary, file);
  }
}
