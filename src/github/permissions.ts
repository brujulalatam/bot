import { type Octokit, type RepoRef, isStatus } from '@/github/types';

/** True for people who can read a private repository, whatever gives them the access. */
export async function hasReadAccess(octokit: Octokit, repo: RepoRef, username: string): Promise<boolean> {
  try {
    const { data } = await octokit.rest.repos.getCollaboratorPermissionLevel({ owner: repo.owner, repo: repo.repo, username });
    return ['admin', 'write', 'read'].includes(data.permission);
  } catch (error) {
    if (isStatus(error, 403, 404)) return false;
    throw error;
  }
}

/** True for collaborators who can push: admin, maintain or write. */
export async function hasWriteAccess(octokit: Octokit, repo: RepoRef, username: string): Promise<boolean> {
  try {
    const { data } = await octokit.rest.repos.getCollaboratorPermissionLevel({
      owner: repo.owner,
      repo: repo.repo,
      username,
    });
    const role = data.role_name ?? '';
    return ['admin', 'maintain', 'write'].includes(role) || ['admin', 'write'].includes(data.permission);
  } catch (error) {
    if (isStatus(error, 403, 404)) return false;
    throw error;
  }
}
