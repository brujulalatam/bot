import type { Octokit, PrRef } from '@/github/types';

interface ThreadsQuery {
  repository: {
    pullRequest: {
      reviewThreads: {
        nodes: Array<{ id: string; isResolved: boolean; comments: { nodes: Array<{ databaseId: number | null }> } }>;
      };
    } | null;
  } | null;
}

/** Resolves the review threads that start with the given inline comments (issues that got fixed). */
export async function resolveThreads(octokit: Octokit, pr: PrRef, commentIds: number[]): Promise<number> {
  if (commentIds.length === 0) return 0;
  const wanted = new Set(commentIds);
  const result = await octokit.graphql<ThreadsQuery>(
    `query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) {
          reviewThreads(first: 100) {
            nodes { id isResolved comments(first: 1) { nodes { databaseId } } }
          }
        }
      }
    }`,
    { owner: pr.owner, repo: pr.repo, number: pr.number },
  );
  const threads = result.repository?.pullRequest?.reviewThreads.nodes ?? [];
  let resolved = 0;
  for (const thread of threads) {
    const firstComment = thread.comments.nodes[0]?.databaseId;
    if (thread.isResolved || !firstComment || !wanted.has(firstComment)) continue;
    await octokit.graphql(
      `mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }`,
      { id: thread.id },
    );
    resolved += 1;
  }
  return resolved;
}
