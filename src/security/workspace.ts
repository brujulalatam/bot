import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type Octokit, type RepoRef, isStatus } from '@/github/types';

/**
 * The folders a scan works in, under one temporary directory removed afterwards. Only files of the
 * pull request are written: the changed files at the head commit, and the changed dependency
 * manifests at the base commit (to tell new advisories from old ones).
 */
export interface Workspace {
  root: string;
  head: string;
  base: string;
  /** HOME and TMPDIR of every scanner. */
  home: string;
  /** The repository's own Opengrep rules, from its default branch. */
  rules: string;
  cleanup: () => Promise<void>;
}

export async function createWorkspace(): Promise<Workspace> {
  const root = await mkdtemp(join(tmpdir(), 'lyzard-scan-'));
  const workspace: Workspace = {
    root,
    head: join(root, 'head'),
    base: join(root, 'base'),
    home: join(root, 'home'),
    rules: join(root, 'repo-rules'),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
  // Some tools (Opengrep) refuse to start when XDG_CONFIG_HOME or XDG_CACHE_HOME is missing.
  const folders = [workspace.head, workspace.base, workspace.rules, join(workspace.home, '.cache'), join(workspace.home, '.config')];
  await Promise.all(folders.map((dir) => mkdir(dir, { recursive: true })));
  return workspace;
}

/**
 * A repository path that is safe to join under a folder: relative, forward slashes, no `.`/`..`
 * segments, no drive letters or NUL bytes. Null otherwise. Paths come from GitHub, but they are
 * still written to disk, so they are checked like untrusted input.
 */
export function safeRelativePath(path: string): string | null {
  if (path === '' || path.includes('\0') || path.includes('\\') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) return null;
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  return path;
}

/** Writes `content` at `path` under `folder`; false when the path is not safe. */
export async function writeWorkspaceFile(folder: string, path: string, content: string): Promise<boolean> {
  const safe = safeRelativePath(path);
  if (!safe) return false;
  const target = join(folder, ...safe.split('/'));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, { encoding: 'utf8', mode: 0o600 });
  return true;
}

/**
 * A file's text at a commit, up to `maxBytes` (raw format, so files over 1 MB work too). Null when
 * it does not exist, is too large, or is not a file.
 */
export async function fetchRawFile(octokit: Octokit, repo: RepoRef, path: string, ref: string, maxBytes: number): Promise<string | null> {
  try {
    const response = await octokit.rest.repos.getContent({ owner: repo.owner, repo: repo.repo, path, ref, mediaType: { format: 'raw' } });
    const data: unknown = response.data;
    const text = typeof data === 'string' ? data : data instanceof ArrayBuffer ? Buffer.from(data).toString('utf8') : null;
    if (text === null || Buffer.byteLength(text, 'utf8') > maxBytes) return null;
    return text;
  } catch (error) {
    if (isStatus(error, 404, 403, 422)) return null;
    throw error;
  }
}
