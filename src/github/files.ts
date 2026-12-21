import { type Octokit, type PrRef, type RepoRef, isStatus } from '@/github/types';

export interface PrFile {
  path: string;
  previousPath: string | null;
  status: string;
  additions: number;
  deletions: number;
  /** Unified diff of the file; null for binary files or diffs GitHub considers too large. */
  patch: string | null;
}

export async function listPrFiles(octokit: Octokit, pr: PrRef): Promise<PrFile[]> {
  const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
    owner: pr.owner,
    repo: pr.repo,
    pull_number: pr.number,
    per_page: 100,
  });
  return files.map((file) => ({
    path: file.filename,
    previousPath: file.previous_filename ?? null,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    patch: file.patch ?? null,
  }));
}

/** Text of a file at a commit or branch; null if it does not exist, is a directory, or is too large. */
export async function getFileText(octokit: Octokit, repo: RepoRef, path: string, ref: string): Promise<string | null> {
  try {
    const { data } = await octokit.rest.repos.getContent({ owner: repo.owner, repo: repo.repo, path, ref });
    if (Array.isArray(data) || data.type !== 'file' || !('content' in data)) return null;
    if (data.encoding !== 'base64') return null;
    return Buffer.from(data.content, 'base64').toString('utf8');
  } catch (error) {
    if (isStatus(error, 404)) return null;
    throw error;
  }
}

/** Like `getFileText`, but also reads files past the contents API's 1 MB limit, through their blob. */
export async function getLargeFileText(octokit: Octokit, repo: RepoRef, path: string, ref: string): Promise<string | null> {
  try {
    const { data } = await octokit.rest.repos.getContent({ owner: repo.owner, repo: repo.repo, path, ref });
    if (Array.isArray(data) || data.type !== 'file') return null;
    if ('content' in data && data.encoding === 'base64' && data.content !== '') return Buffer.from(data.content, 'base64').toString('utf8');
    const { data: blob } = await octokit.rest.git.getBlob({ owner: repo.owner, repo: repo.repo, file_sha: data.sha });
    return Buffer.from(blob.content, blob.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
  } catch (error) {
    if (isStatus(error, 404)) return null;
    throw error;
  }
}

/** What a path holds at a commit or branch, for a write: its text, nothing, or an entry that is not a regular file. */
export type PathContent = { kind: 'file'; text: string } | { kind: 'missing' } | { kind: 'other' };

/**
 * Reads a path before a write. Unlike `getFileText` it tells a missing path (404) from one it cannot edit as
 * text (a directory, symlink or submodule), and reads files past the contents API's 1 MB limit through their blob.
 */
export async function readPathForWrite(octokit: Octokit, repo: RepoRef, path: string, ref: string): Promise<PathContent> {
  try {
    const { data } = await octokit.rest.repos.getContent({ owner: repo.owner, repo: repo.repo, path, ref });
    // A symlink to a file answers with the target's content under the target's path.
    if (Array.isArray(data) || data.type !== 'file' || (typeof data.path === 'string' && data.path !== path)) return { kind: 'other' };
    if ('content' in data && data.encoding === 'base64' && (data.content !== '' || data.size === 0)) {
      return { kind: 'file', text: Buffer.from(data.content, 'base64').toString('utf8') };
    }
    const { data: blob } = await octokit.rest.git.getBlob({ owner: repo.owner, repo: repo.repo, file_sha: data.sha });
    return { kind: 'file', text: Buffer.from(blob.content, blob.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8') };
  } catch (error) {
    if (isStatus(error, 404)) return { kind: 'missing' };
    throw error;
  }
}

export async function listDirectory(octokit: Octokit, repo: RepoRef, path: string, ref: string): Promise<string[]> {
  try {
    const { data } = await octokit.rest.repos.getContent({ owner: repo.owner, repo: repo.repo, path, ref });
    if (!Array.isArray(data)) return [];
    return data.filter((entry) => entry.type === 'file').map((entry) => entry.path);
  } catch (error) {
    if (isStatus(error, 404)) return [];
    throw error;
  }
}

export function looksBinary(text: string): boolean {
  return text.slice(0, 8000).includes('\u0000');
}

/** Most files GitHub lists in one compare; a compare this big is treated as unknown. */
const MAX_COMPARE_FILES = 300;

/**
 * Paths changed between two commits when `head` simply builds on `base` (old and new names of
 * renames). Null when it does not (a rebase or force-push) or the compare is too big to list whole.
 */
export async function changedSince(octokit: Octokit, repo: RepoRef, base: string, head: string): Promise<Set<string> | null> {
  try {
    const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
      owner: repo.owner,
      repo: repo.repo,
      basehead: `${base}...${head}`,
      per_page: 1,
    });
    if (data.status === 'identical') return new Set();
    if (data.status !== 'ahead') return null;
    const files = data.files ?? [];
    if (files.length >= MAX_COMPARE_FILES) return null;
    const paths = new Set<string>();
    for (const file of files) {
      paths.add(file.filename);
      if (file.previous_filename) paths.add(file.previous_filename);
    }
    return paths;
  } catch (error) {
    if (isStatus(error, 404)) return null;
    throw error;
  }
}
