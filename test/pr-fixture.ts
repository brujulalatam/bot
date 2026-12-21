import { FakeGitHub, base64 } from '@test/helpers';

export const HEAD = 'c'.repeat(40);
export const NEW_COMMIT = 'd'.repeat(40);
export const CONTENT = ['export async function getUser(id: string) {', '  const user = await db.find(id);', '  return user.name;', '}', ''].join('\n');
export const PATCH = ['@@ -1,3 +1,4 @@', ' export async function getUser(id: string) {', '-  return db.find(id);', '+  const user = await db.find(id);', '+  return user.name;', ' }'].join('\n');

export const REVIEW_OUTPUT = {
  summary: 'getUser now returns the name.',
  walkthrough: [{ path: 'src/user.ts', change: 'Returns the user name.' }],
  findings: [
    {
      previous_id: null,
      path: 'src/user.ts',
      start_line: 3,
      end_line: 3,
      severity: 'critical',
      category: 'bug',
      title: 'Missing users crash getUser',
      explanation: '`db.find` returns null for unknown ids.',
      fix: { replacement: '  return user?.name ?? null;', edits: [], description: 'Return null for unknown users.' },
      scanner_refs: [] as string[],
      human_only: null as string | null,
      human_options: null as Array<{ title: string; detail: string }> | null,
    },
  ],
  resolved_previous_ids: [],
  checks: [],
};

export interface Comment {
  id: number;
  body: string;
  user: { login: string };
}

export function setup() {
  const pr = {
    number: 1,
    title: 'Return user names',
    body: 'Author text',
    draft: false,
    state: 'open',
    labels: [],
    user: { login: 'dev' },
    base: { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'acme/app', default_branch: 'main' } },
    head: { ref: 'feature', sha: HEAD, repo: { full_name: 'acme/app' } },
    html_url: 'https://github.com/acme/app/pull/1',
  };
  const comments: Comment[] = [];
  let reviewComments: Array<{ id: number; body: string }> = [];
  const trees: unknown[] = [];

  const gh = new FakeGitHub()
    .on('GET /repos/acme/app/pulls/1', () => pr)
    .on('PATCH /repos/acme/app/pulls/1', (request) => {
      pr.body = (request.body as { body: string }).body;
      return pr;
    })
    .on('GET /repos/acme/app/pulls/1/files', () => [
      { filename: 'src/user.ts', status: 'modified', additions: 2, deletions: 1, patch: PATCH },
    ])
    .on('GET /repos/acme/app/contents/src/user.ts', (_request, url) =>
      url.searchParams.get('ref') === HEAD ? { type: 'file', encoding: 'base64', content: base64(CONTENT), path: 'src/user.ts' } : undefined,
    )
    .on('GET /repos/acme/app/issues/1/comments', () => comments)
    .on('POST /repos/acme/app/issues/1/comments', (request) => {
      const comment = { id: 100 + comments.length, body: (request.body as { body: string }).body, user: { login: 'lyzard[bot]' } };
      comments.push(comment);
      return comment;
    })
    .on('PATCH /repos/acme/app/issues/comments/:id', (request) => {
      const comment = comments.find((candidate) => candidate.id === Number(request.path.split('/').pop()));
      if (comment) comment.body = (request.body as { body: string }).body;
      return comment;
    })
    .on('POST /repos/acme/app/check-runs', () => ({ id: 7 }))
    .on('PATCH /repos/acme/app/check-runs/7', () => ({ id: 7 }))
    .on('POST /repos/acme/app/pulls/1/reviews', (request) => {
      reviewComments = (request.body as { comments: Array<{ body: string }> }).comments.map((comment, index) => ({ id: 900 + index, body: comment.body }));
      return { id: 55 };
    })
    .on('GET /repos/acme/app/pulls/1/reviews/55/comments', () => reviewComments)
    .on('GET /repos/acme/app/collaborators/:user/permission', (request) =>
      request.path.includes('/dev/') ? { permission: 'write', role_name: 'write' } : { permission: 'read', role_name: 'read' },
    )
    .on('POST /repos/acme/app/issues/comments/:id/reactions', () => ({ id: 1 }))
    .on('GET /repos/acme/app/git/ref/heads/feature', () => ({ object: { sha: HEAD } }))
    .on(`GET /repos/acme/app/git/commits/${HEAD}`, () => ({ sha: HEAD, tree: { sha: 'tree1' } }))
    .on('GET /repos/acme/app/git/trees/tree1', () => ({ tree: [{ path: 'src', type: 'tree', sha: 'tree2', mode: '040000' }] }))
    .on('GET /repos/acme/app/git/trees/tree2', () => ({ tree: [{ path: 'user.ts', type: 'blob', sha: 'blob1', mode: '100644' }] }))
    .on('POST /repos/acme/app/git/trees', (request) => {
      trees.push(request.body);
      return { sha: 'tree3' };
    })
    .on('POST /repos/acme/app/git/commits', () => ({ sha: NEW_COMMIT, html_url: `https://github.com/acme/app/commit/${NEW_COMMIT}` }))
    .on('PATCH /repos/acme/app/git/refs/heads/feature', () => ({ object: { sha: NEW_COMMIT } }));

  return { gh, pr, comments, trees };
}
