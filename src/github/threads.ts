import type { Octokit, PrRef } from '@/github/types';

interface ThreadsQuery {
  repository: {
    pullRequest: {
      reviewThreads: {
        nodes: Array<{ id: string; isResolved: boolean; comments: { nodes: Array<{ databaseId: number | null }> } }>;
        pageInfo?: { hasNextPage: boolean; endCursor: string | null };
      };
    } | null;
  } | null;
}

/** Resolves the review threads that start with the given inline comments (issues that got fixed). */
export async function resolveThreads(octokit: Octokit, pr: PrRef, commentIds: number[]): Promise<number> {
  if (commentIds.length === 0) return 0;
  const wanted = new Set(commentIds);
  let resolved = 0;
  let after: string | null = null;
  // Pages through every thread, stopping once all the wanted ones were seen.
  do {
    const result: ThreadsQuery = await octokit.graphql<ThreadsQuery>(
      `query($owner: String!, $repo: String!, $number: Int!, $after: String) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $number) {
            reviewThreads(first: 100, after: $after) {
              nodes { id isResolved comments(first: 1) { nodes { databaseId } } }
              pageInfo { hasNextPage endCursor }
            }
          }
        }
      }`,
      { owner: pr.owner, repo: pr.repo, number: pr.number, after },
    );
    const page = result.repository?.pullRequest?.reviewThreads;
    if (!page) break;
    for (const thread of page.nodes) {
      const firstComment = thread.comments.nodes[0]?.databaseId;
      if (!firstComment || !wanted.has(firstComment)) continue;
      wanted.delete(firstComment);
      if (thread.isResolved) continue;
      await octokit.graphql(
        `mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }`,
        { id: thread.id },
      );
      resolved += 1;
    }
    after = page.pageInfo?.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after && wanted.size > 0);
  return resolved;
}
