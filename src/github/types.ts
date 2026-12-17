import { type Octokit, RequestError } from 'octokit';

export type { Octokit };

export interface RepoRef {
  owner: string;
  repo: string;
}

export interface PrRef extends RepoRef {
  number: number;
}

export const prKey = (pr: PrRef): string => `${pr.owner}/${pr.repo}#${pr.number}`;

export function isStatus(error: unknown, ...statuses: number[]): boolean {
  return error instanceof RequestError && statuses.includes(error.status);
}

/** The parts of a pull request Lyzard works with, fetched fresh for every job. */
export interface PullRequestInfo {
  ref: PrRef;
  title: string;
  body: string;
  author: string;
  draft: boolean;
  state: string;
  labels: string[];
  baseRef: string;
  baseSha: string;
  headRef: string;
  headSha: string;
  /** False for pull requests from forks: Lyzard cannot push to those branches. */
  sameRepo: boolean;
  defaultBranch: string;
  htmlUrl: string;
}

export async function fetchPullRequest(octokit: Octokit, ref: PrRef): Promise<PullRequestInfo> {
  const { data } = await octokit.rest.pulls.get({ owner: ref.owner, repo: ref.repo, pull_number: ref.number });
  return {
    ref,
    title: data.title,
    body: data.body ?? '',
    author: data.user?.login ?? 'unknown',
    draft: data.draft ?? false,
    state: data.state,
    labels: data.labels.map((label) => label.name ?? '').filter(Boolean),
    baseRef: data.base.ref,
    baseSha: data.base.sha,
    headRef: data.head.ref,
    headSha: data.head.sha,
    sameRepo: data.head.repo?.full_name === data.base.repo.full_name,
    defaultBranch: data.base.repo.default_branch,
    htmlUrl: data.html_url,
  };
}
