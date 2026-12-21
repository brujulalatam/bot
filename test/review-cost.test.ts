import { beforeEach, describe, expect, it } from 'vitest';
import type { PrJobContext } from '@/app/deps';
import { type ReviewState, type StoredFinding, extractState } from '@/dashboard/state';
import { parsePatch } from '@/diff/patch';
import { CodeGraph } from '@/graph/graph';
import { parseSource } from '@/graph/parse';
import { reviewPullRequest } from '@/jobs/review';
import { type SourceFile, changeAnchors, prepareDiffContext } from '@/review/context';
import { type ReviewInput, buildReviewPrompt } from '@/review/engine';
import { mergeChecks, mergeWalkthrough, planIncremental } from '@/review/incremental';
import { relatedSection, relatedUsages } from '@/review/related';
import { base64, fakeLlm, testDeps } from '@test/helpers';
import { CONTENT, HEAD, NEW_COMMIT, PATCH, REVIEW_OUTPUT, setup } from '@test/pr-fixture';

const OTHER_CONTENT = ['export function greet(name: string) {', '  return `Hi ${name}`;', '}', ''].join('\n');
const OTHER_PATCH = ['@@ -1,2 +1,3 @@', ' export function greet(name: string) {', '+  return `Hi ${name}`;', ' }'].join('\n');

function finding(id: string, path: string, overrides: Partial<StoredFinding> = {}): StoredFinding {
  return {
    id,
    path,
    startLine: 1,
    endLine: 1,
    severity: 'major',
    category: 'bug',
    title: `Finding ${id}`,
    explanation: '',
    fix: null,
    inDiff: true,
    inlineCommentId: null,
    status: 'open',
    appliedSha: null,
    ...overrides,
  };
}

function source(path: string, overrides: Partial<SourceFile> = {}): SourceFile {
  return { path, previousPath: null, status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b', content: null, ...overrides };
}

function review(overrides: Partial<ReviewState> = {}): ReviewState {
  return {
    sha: HEAD,
    at: '2026-12-17T00:00:00.000Z',
    verdict: 'request_changes',
    summary: 'Earlier summary.',
    findings: [],
    resolvedSinceLast: 0,
    checks: [],
    usage: null,
    error: null,
    note: null,
    ...overrides,
  };
}

describe('planIncremental', () => {
  it('sends only the files changed since the last review, or never reviewed', () => {
    const files = [source('a.ts'), source('b.ts'), source('c.ts'), source('d.ts', { previousPath: 'old-d.ts' })];
    const plan = planIncremental(
      files,
      new Set(['b.ts', 'old-d.ts']),
      review({
        reviewedFiles: ['a.ts', 'b.ts', 'd.ts', 'gone.ts'],
        findings: [finding('1', 'a.ts'), finding('2', 'b.ts'), finding('3', 'gone.ts')],
      }),
    );
    expect(plan.files.map((file) => file.path)).toEqual(['b.ts', 'c.ts', 'd.ts']);
    expect(plan.unchanged).toEqual(['a.ts']);
    expect(plan.carried.map((item) => item.id)).toEqual(['1']);
    // Findings on changed files, and on files no longer in the pull request, go back to Claude.
    expect(plan.previous.map((item) => item.id)).toEqual(['2', '3']);
  });

  it('judges again a finding that names a file changed since, with its own file', () => {
    // Lockfiles are not among the files Lyzard reviews: only the compare says they changed.
    const files = [source('package.json'), source('src/a.ts'), source('apps/web/package.json')];
    const plan = planIncremental(
      files,
      new Set(['package-lock.json']),
      review({
        reviewedFiles: ['package.json', 'package-lock.json', 'src/a.ts', 'apps/web/package.json'],
        findings: [
          finding('lock', 'package.json', { title: '`@types/node` changed without regenerating package-lock.json' }),
          finding('other', 'src/a.ts', { title: 'Unchecked null', explanation: 'See package.json for the version.' }),
          finding('web', 'apps/web/package.json', { title: 'Lockfile out of date', explanation: 'apps/web/package-lock.json was not updated.' }),
          finding('done', 'src/a.ts', { title: 'Mentions package-lock.json', status: 'applied' }),
        ],
      }),
    );
    // package.json goes back to Claude with its finding.
    expect(plan.files.map((file) => file.path)).toEqual(['package.json']);
    expect(plan.changed).toEqual(['package-lock.json']);
    expect(plan.previous.map((item) => item.id)).toEqual(['lock']);
    // "apps/web/package-lock.json" is another file: the root lockfile changing does not reopen it.
    expect(plan.carried.map((item) => item.id)).toEqual(['other', 'web', 'done']);
  });

  it('merges check results and the walkthrough', () => {
    const previous = [
      { name: 'Docs', status: 'fail' as const, details: 'README missing' },
      { name: 'Tests', status: 'pass' as const, details: '' },
    ];
    expect(
      mergeChecks(previous, [
        { name: 'Docs', status: 'not_applicable', details: '' },
        { name: 'Tests', status: 'fail', details: 'no test' },
      ]),
    ).toEqual([previous[0], { name: 'Tests', status: 'fail', details: 'no test' }]);
    expect(
      mergeWalkthrough(
        [
          { path: 'a.ts', change: 'old a' },
          { path: 'b.ts', change: 'old b' },
        ],
        [{ path: 'b.ts', change: 'new b' }],
        ['a.ts'],
      ),
    ).toEqual([
      { path: 'b.ts', change: 'new b' },
      { path: 'a.ts', change: 'old a' },
    ]);
  });
});

describe('review prompt', () => {
  const input: ReviewInput = {
    title: 'Title',
    description: '',
    author: 'dev',
    baseRef: 'main',
    headRef: 'feature',
    headSha: HEAD,
    files: [source('src/user.ts', { patch: PATCH, content: CONTENT })],
    rules: [{ path: 'CLAUDE.md', content: 'Use the alias.' }],
    docs: [],
    checks: [{ name: 'Docs', instructions: 'Update the README.' }],
    previousFindings: [],
    language: 'en',
    maxFindings: 10,
    minSeverity: 'nit',
    maxContextChars: 100_000,
  };

  it('puts repository rules in the cached context and the pull request after it', () => {
    const prompt = buildReviewPrompt(input, prepareDiffContext(input.files, input.maxContextChars));
    expect(prompt.context).toContain('<repository_rules>');
    expect(prompt.context).toContain('<custom_checks>');
    expect(prompt.context).not.toContain('src/user.ts');
    expect(prompt.prompt).not.toContain('Use the alias.');
    expect(prompt.prompt).toContain('<diff path="src/user.ts"');
  });

  it('tells an incremental review what it already covered', () => {
    const prompt = buildReviewPrompt(
      {
        ...input,
        related: '<related_code>x</related_code>',
        incremental: {
          sinceSha: 'a'.repeat(40),
          unchanged: ['src/other.ts'],
          previousSummary: 'Earlier summary.',
          previousChecks: [{ name: 'Docs', status: 'fail', details: 'README missing' }],
        },
      },
      prepareDiffContext(input.files, input.maxContextChars),
    );
    expect(prompt.prompt).toContain('already reviewed at commit aaaaaaaaaaaa');
    expect(prompt.prompt).toContain('<already_reviewed note="unchanged since the previous review; not shown">\nsrc/other.ts\n</already_reviewed>');
    expect(prompt.prompt).toContain('Earlier summary.');
    expect(prompt.prompt).toContain('- Docs: fail — README missing');
    expect(prompt.prompt).toContain('<related_code>x</related_code>');
  });
});

describe('diff context excerpts', () => {
  it('anchors pure deletions to the line after them', () => {
    const parsed = parsePatch(['@@ -10,4 +10,3 @@', ' keep', '-gone', ' after', ' end'].join('\n'));
    expect(changeAnchors(parsed)).toEqual([11]);
  });

  it('shows big files as an excerpt but validates fixes against the whole file', () => {
    const lines = Array.from({ length: 900 }, (_, index) => `const value${index + 1} = ${index + 1};`);
    lines[449] = 'export function changed() {';
    lines[450] = '  return 2;';
    lines[451] = '}';
    const content = lines.join('\n');
    const patch = ['@@ -450,3 +450,3 @@', ' export function changed() {', '-  return 1;', '+  return 2;', ' }'].join('\n');
    const context = prepareDiffContext([source('src/big.ts', { patch, content })], 400_000, { excerpts: true });
    expect(context.excerpted).toEqual(['src/big.ts']);
    expect(context.contents.get('src/big.ts')).toBe(content);
    expect(context.text).toContain('451|   return 2;');
    expect(context.text).not.toContain('const value200 = 200;');
    expect(context.text.length).toBeLessThan(content.length / 3);

    const whole = prepareDiffContext([source('src/big.ts', { patch, content })], 400_000);
    expect(whole.excerpted).toEqual([]);
    expect(whole.text).toContain('const value200 = 200;');
  });
});

describe('relatedUsages', () => {
  it('shows where code outside the pull request uses a changed definition', async () => {
    const contents: Record<string, string> = {
      'src/user.ts': CONTENT,
      'src/routes.ts': "import { getUser } from './user';\n\nexport async function show(id: string) {\n  return getUser(id);\n}\n",
      'src/unrelated.ts': 'export const x = 1;\n',
    };
    const graph = new CodeGraph(new Map(Object.entries(contents).map(([path, text]) => [path, parseSource(path, text)!])));
    const usages = await relatedUsages(
      graph,
      [{ path: 'src/user.ts', changedLines: changeAnchors(parsePatch(PATCH)) }],
      new Set(['src/user.ts']),
      async (path) => contents[path] ?? null,
    );
    expect(usages).toEqual([{ path: 'src/routes.ts', names: ['getUser'], text: expect.stringContaining('4|   return getUser(id);') }]);
    expect(relatedSection(usages)).toContain('<usage path="src/routes.ts" uses="getUser">');
    expect(relatedSection([])).toBe('');
  });
});

describe('incremental review job', () => {
  let env: ReturnType<typeof setup>;
  let context: PrJobContext;
  let llm: ReturnType<typeof fakeLlm>;
  let compare: { status: string; files: Array<{ filename: string }> };

  beforeEach(async () => {
    env = setup();
    env.gh
      .override('GET /repos/acme/app/pulls/1/files', () => [
        { filename: 'src/user.ts', status: 'modified', additions: 2, deletions: 1, patch: PATCH },
        { filename: 'src/other.ts', status: 'modified', additions: 1, deletions: 0, patch: OTHER_PATCH },
      ])
      .override('GET /repos/acme/app/contents/src/other.ts', () => ({ type: 'file', encoding: 'base64', content: base64(OTHER_CONTENT), path: 'src/other.ts' }))
      .override('GET /repos/acme/app/compare/:basehead', () => compare);
    llm = fakeLlm({ review: REVIEW_OUTPUT });
    context = { octokit: env.gh.octokit(), pr: { owner: 'acme', repo: 'app', number: 1 }, deps: testDeps(llm) };
    await reviewPullRequest(context, 'auto');
    env.pr.head.sha = NEW_COMMIT;
  });

  const state = () => extractState(env.comments[0]!.body, 'test-secret')!;

  it('records which files the review covered', () => {
    expect(state().review?.reviewedFiles).toEqual(['src/user.ts', 'src/other.ts']);
  });

  it('sends only the files changed since the last review and keeps the other findings', async () => {
    compare = { status: 'ahead', files: [{ filename: 'src/other.ts' }] };
    const first = state().review!.findings[0]!;
    await reviewPullRequest(context, 'auto');

    expect(llm.calls).toHaveLength(2);
    const prompt = llm.calls[1]!.prompt;
    expect(prompt).toContain('<diff path="src/other.ts"');
    expect(prompt).not.toContain('<diff path="src/user.ts"');
    expect(prompt).toContain('<already_reviewed note="unchanged since the previous review; not shown">\nsrc/user.ts\n</already_reviewed>');

    const after = state().review!;
    expect(after.sha).toBe(NEW_COMMIT);
    expect(after.findings.map((item) => item.id)).toEqual([first.id]);
    expect(after.verdict).toBe('request_changes');
    expect(after.note).toContain('Incremental review: 1 file changed since ccccccc');
    expect(after.reviewedFiles?.sort()).toEqual(['src/other.ts', 'src/user.ts']);
  });

  it('carries the findings over without Claude when no file of the pull request changed', async () => {
    compare = { status: 'ahead', files: [{ filename: 'README.md' }] };
    await reviewPullRequest(context, 'auto');

    expect(llm.calls).toHaveLength(1);
    const after = state().review!;
    expect(after.sha).toBe(NEW_COMMIT);
    expect(after.findings).toHaveLength(1);
    expect(after.note).toContain('No file of this pull request changed since the review of ccccccc');
    expect(env.gh.sent('PATCH', '/check-runs/7').at(-1)!.body).toMatchObject({ conclusion: 'failure' });
  });

  it('judges a finding again when a file it names changed, even one Claude does not read', async () => {
    // A fresh pull request whose finding is about its lockfile, which Lyzard regenerates later.
    env = setup();
    env.gh
      .override('GET /repos/acme/app/pulls/1/files', () => [
        { filename: 'src/user.ts', status: 'modified', additions: 2, deletions: 1, patch: PATCH },
        { filename: 'package-lock.json', status: 'modified', additions: 8, deletions: 8, patch: '@@ -1 +1 @@\n-a\n+b' },
      ])
      .override('GET /repos/acme/app/compare/:basehead', () => compare);
    const lockFinding = { ...REVIEW_OUTPUT.findings[0]!, title: 'Version changed without regenerating package-lock.json' };
    llm = fakeLlm({ review: { ...REVIEW_OUTPUT, findings: [lockFinding] } });
    context = { octokit: env.gh.octokit(), pr: { owner: 'acme', repo: 'app', number: 1 }, deps: testDeps(llm) };
    await reviewPullRequest(context, 'auto');
    expect(llm.calls[0]!.prompt).toContain('\npackage-lock.json (modified)\n</unreviewed_files>');
    env.pr.head.sha = NEW_COMMIT;

    compare = { status: 'ahead', files: [{ filename: 'package-lock.json' }] };
    await reviewPullRequest(context, 'auto');

    expect(llm.calls).toHaveLength(2);
    const prompt = llm.calls[1]!.prompt;
    expect(prompt).toContain('<diff path="src/user.ts"');
    expect(prompt).toContain('Version changed without regenerating package-lock.json');
    // Claude is told the lockfile changed, though it does not read it.
    expect(prompt).toContain('<unreviewed_files');
    expect(prompt).toContain('\npackage-lock.json (modified, changed since the previous review)\n</unreviewed_files>');
    expect(prompt).not.toContain('<diff path="package-lock.json"');
  });

  it('reviews everything again after a force-push or on request', async () => {
    compare = { status: 'diverged', files: [] };
    await reviewPullRequest(context, 'auto');
    expect(llm.calls[1]!.prompt).toContain('<diff path="src/user.ts"');

    env.pr.head.sha = 'e'.repeat(40);
    compare = { status: 'ahead', files: [{ filename: 'src/other.ts' }] };
    await reviewPullRequest(context, 'manual');
    expect(llm.calls[2]!.prompt).toContain('<diff path="src/user.ts"');
    expect(llm.calls[2]!.prompt).not.toContain('<already_reviewed');
  });
});
