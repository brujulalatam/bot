import { readPathForWrite } from '@/github/files';
import { type Octokit, type RepoRef, isStatus } from '@/github/types';
import type { EditResult } from '@/diff/edits';

/** Turns the current text of a file (null = missing) into its new text. */
export type FileTransform = (content: string | null) => EditResult;

export interface FileChange {
  path: string;
  transform: FileTransform;
}

/** Takes a file out of the branch; one that is not there is left as is. */
export interface FileRemoval {
  path: string;
  remove: true;
}

export interface CommitResult {
  sha: string;
  url: string;
}

export class CommitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommitError';
  }
}

/** GitHub refuses changes to `.github/workflows/` from an app without the Workflows permission. */
export class WorkflowPermissionError extends CommitError {
  constructor() {
    super('GitHub refuses workflow changes from Lyzard: the app needs the Workflows (write) permission');
    this.name = 'WorkflowPermissionError';
  }
}

const touchesWorkflows = (changes: Array<FileChange | FileRemoval>): boolean => changes.some((change) => /^\.github\/workflows\//.test(change.path));

/** Finds the git mode of a file (keeps executables executable) by walking the tree path. */
async function fileMode(octokit: Octokit, repo: RepoRef, treeSha: string, path: string): Promise<string> {
  const segments = path.split('/');
  let currentTree = treeSha;
  for (let index = 0; index < segments.length; index += 1) {
    const { data } = await octokit.rest.git.getTree({ owner: repo.owner, repo: repo.repo, tree_sha: currentTree });
    const entry = data.tree.find((item) => item.path === segments[index]);
    if (!entry?.sha) return '100644';
    if (index === segments.length - 1) return entry.mode ?? '100644';
    currentTree = entry.sha;
  }
  return '100644';
}

/**
 * Commits edits on top of the branch head through the Git Data API. Never force-pushes: if someone
 * pushed in between, the ref update is rejected and the whole change is rebuilt once on the new head.
 */
export async function commitChanges(
  octokit: Octokit,
  repo: RepoRef,
  branch: string,
  changes: Array<FileChange | FileRemoval>,
  message: string,
): Promise<CommitResult> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { data: ref } = await octokit.rest.git.getRef({ owner: repo.owner, repo: repo.repo, ref: `heads/${branch}` });
    const headSha = ref.object.sha;
    const { data: headCommit } = await octokit.rest.git.getCommit({
      owner: repo.owner,
      repo: repo.repo,
      commit_sha: headSha,
    });

    const entries: Array<{ path: string; mode: '100644' | '100755'; type: 'blob'; content?: string; sha?: null }> = [];
    for (const change of changes) {
      const file = await readPathForWrite(octokit, repo, change.path, headSha);
      // Only a path that does not exist counts as missing: a create must not overwrite what Lyzard cannot read.
      if (file.kind === 'other') throw new CommitError(`${change.path}: not a regular file Lyzard can edit (a directory, symlink or submodule)`);
      const current = file.kind === 'file' ? file.text : null;
      if ('remove' in change) {
        // A null SHA takes the path out of the tree.
        if (current !== null) entries.push({ path: change.path, mode: '100644', type: 'blob', sha: null });
        continue;
      }
      const result = change.transform(current);
      if (!result.ok) throw new CommitError(`${change.path}: ${result.reason}`);
      if (result.content === current) continue;
      const mode = current === null ? '100644' : await fileMode(octokit, repo, headCommit.tree.sha, change.path);
      entries.push({ path: change.path, mode: mode === '100755' ? '100755' : '100644', type: 'blob', content: result.content });
    }
    if (entries.length === 0) throw new CommitError('the change is already in the branch');

    const { data: tree } = await octokit.rest.git.createTree({
      owner: repo.owner,
      repo: repo.repo,
      base_tree: headCommit.tree.sha,
      tree: entries,
    });
    const { data: commit } = await octokit.rest.git.createCommit({
      owner: repo.owner,
      repo: repo.repo,
      message,
      tree: tree.sha,
      parents: [headSha],
    });
    try {
      await octokit.rest.git.updateRef({
        owner: repo.owner,
        repo: repo.repo,
        ref: `heads/${branch}`,
        sha: commit.sha,
        force: false,
      });
      return { sha: commit.sha, url: commit.html_url };
    } catch (error) {
      // Lyzard created the branch it pushes to: a refusal there on a workflow change is that permission.
      if (touchesWorkflows(changes) && (isStatus(error, 403, 404) || (isStatus(error, 422) && /workflow/i.test(String((error as Error).message))))) {
        throw new WorkflowPermissionError();
      }
      if (attempt === 0 && isStatus(error, 422, 409)) continue;
      if (isStatus(error, 403, 404)) throw new CommitError('Lyzard has no permission to push to this branch');
      throw error;
    }
  }
  throw new CommitError('the branch kept moving while Lyzard was committing');
}
