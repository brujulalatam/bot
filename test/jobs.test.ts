import { beforeEach, describe, expect, it } from 'vitest';
import { type PrJobContext, dashboardContext } from '@/app/deps';
import { encodeState, extractState, extractStateToken, stateMarker } from '@/dashboard/state';
import { type PullStatus, loadDashboard } from '@/dashboard/store';
import { MemoryStateLedger } from '@/ledger/memory';
import { ledgerEntryFor, ledgerKey, stateDigest } from '@/ledger/types';
import { runDashboardActions } from '@/jobs/actions';
import { handleMention } from '@/jobs/mention';
import { REVIEW_LABEL, ensureReviewLabel, requestManualReview } from '@/jobs/request';
import { reviewPullRequest } from '@/jobs/review';
import type { SandboxReport } from '@/sandbox/client';
import { FakeGitHub, FakeStatus, base64, fakeLlm, testDeps } from '@test/helpers';
import { HEAD, NEW_COMMIT, PATCH, REVIEW_OUTPUT, setup } from '@test/pr-fixture';


describe('review job', () => {
  let env: ReturnType<typeof setup>;
  let context: PrJobContext;
  let llm: ReturnType<typeof fakeLlm>;

  beforeEach(() => {
    env = setup();
    llm = fakeLlm({
      review: REVIEW_OUTPUT,
      chat: {
        reply: 'Renamed `getUser` to `fetchUser`.',
        edits: [{ path: 'src/user.ts', find: 'export async function getUser(', replace: 'export async function fetchUser(' }],
        commit_message: 'Rename getUser to fetchUser',
      },
    });
    context = { octokit: env.gh.octokit(), pr: { owner: 'acme', repo: 'app', number: 1 }, deps: testDeps(llm) };
  });

  it('posts the dashboard, an inline comment, the summary and a failing check run', async () => {
    await reviewPullRequest(context, 'auto');

    expect(env.comments).toHaveLength(1);
    const dashboard = env.comments[0]!.body;
    expect(dashboard).toContain('Missing users crash getUser');
    expect(dashboard).toContain('🔴 Changes requested');
    const state = extractState(dashboard, 'test-secret');
    expect(state?.review?.findings[0]).toMatchObject({ inlineCommentId: 900, status: 'open' });
    expect(state?.reviewingSha).toBeNull();

    const [review] = env.gh.sent('POST', '/pulls/1/reviews');
    const inline = (review!.body as { comments: Array<{ line: number; body: string }> }).comments;
    expect(inline).toHaveLength(1);
    expect(inline[0]!.line).toBe(3);
    expect(inline[0]!.body).toContain('```suggestion\n  return user?.name ?? null;\n```');

    expect(env.pr.body).toContain('Author text');
    expect(env.pr.body).toContain('getUser now returns the name.');

    const checkUpdates = env.gh.sent('PATCH', '/check-runs/7');
    expect(checkUpdates.at(-1)!.body).toMatchObject({ status: 'completed', conclusion: 'failure' });
  });

  it('sends a summary of the saved dashboard to the backend for the dashboard app', async () => {
    const statuses: PullStatus[] = [];
    context.deps.pulls = { record: async (status) => void statuses.push(status) };
    await reviewPullRequest(context, 'auto');
    const last = statuses.at(-1)!;
    expect(last).toMatchObject({
      owner: 'acme',
      repo: 'app',
      number: 1,
      headSha: HEAD,
      review: { sha: HEAD, verdict: 'request_changes', error: null },
      openFindings: { critical: 1, major: 0, minor: 0, nit: 0 },
      reviewingSha: null,
      commentId: env.comments[0]!.id,
    });
    expect(last.anchor).toMatchObject({ network: 'memory' });
    // The summary carries no code or review text.
    expect(JSON.stringify(last)).not.toContain('getUser');

    // A failing status store never fails the review.
    context.deps.pulls = { record: async () => Promise.reject(new Error('backend down')) };
    await expect(reviewPullRequest({ ...context, deps: { ...context.deps } }, 'manual')).resolves.toBeUndefined();
  });

  it('does not review the same commit twice', async () => {
    await reviewPullRequest(context, 'auto');
    await reviewPullRequest(context, 'auto');
    expect(llm.calls).toHaveLength(1);
  });

  it('applies a fix when its checkbox is ticked', async () => {
    await reviewPullRequest(context, 'auto');
    const id = extractState(env.comments[0]!.body, 'test-secret')!.review!.findings[0]!.id;

    await runDashboardActions(context, [`fix:${id}`], 'dev');

    const tree = env.trees[0] as { tree: Array<{ path: string; mode: string; content: string }> };
    expect(tree.tree[0]).toMatchObject({ path: 'src/user.ts', mode: '100644' });
    expect(tree.tree[0]!.content).toContain('  return user?.name ?? null;');
    expect(env.gh.sent('PATCH', '/git/refs/heads/feature')[0]!.body).toMatchObject({ sha: NEW_COMMIT, force: false });
    const dashboard = env.comments[0]!.body;
    expect(dashboard).toContain('✅ Fixed in ddddddd');
    expect(extractState(dashboard, 'test-secret')!.review!.findings[0]!.status).toBe('applied');
  });

  it('answers a mention from a collaborator and pushes the requested change', async () => {
    await handleMention(context, { kind: 'issue', commentId: 555, author: 'dev', request: 'rename getUser to fetchUser' });

    expect(llm.calls.map((call) => call.label)).toEqual(['chat']);
    expect(llm.calls[0]!.prompt).toContain('<request author="dev">\nrename getUser to fetchUser\n</request>');
    const tree = env.trees[0] as { tree: Array<{ content: string }> };
    expect(tree.tree[0]!.content).toContain('export async function fetchUser(');
    const reply = env.comments.at(-1)!.body;
    expect(reply).toContain('Renamed `getUser` to `fetchUser`.');
    expect(reply).toContain('Pushed [ddddddd]');
  });

  it('lets anyone ask when chat.allow is anyone, but keeps commands for collaborators', async () => {
    env.gh.on('GET /repos/acme/app/contents/.lyzard.yml', () => ({
      type: 'file',
      encoding: 'base64',
      content: base64('chat:\n  allow: anyone\n'),
      path: '.lyzard.yml',
    }));
    for (const request of ['pause', 'review', 'fix ci']) {
      await handleMention(context, { kind: 'issue', commentId: 557, author: 'stranger', request });
    }

    expect(llm.calls).toHaveLength(0);
    expect(env.comments.map((comment) => comment.body)).toEqual(
      ['pause', 'review', 'fix ci'].map((request) => `> ${request}\n\nOnly collaborators with write access can use this command.`),
    );
  });

  it('does not let a quoted request carry markers or mentions', async () => {
    llm = fakeLlm({ chat: { reply: 'Done.', edits: [], commit_message: null } });
    context = { ...context, deps: testDeps(llm) };
    await handleMention(context, { kind: 'issue', commentId: 558, author: 'dev', request: 'why <!-- lyzard:dashboard --> @octocat' });

    const reply = env.comments.at(-1)!.body;
    expect(reply).not.toContain('<!-- lyzard:dashboard -->');
    expect(reply).not.toContain('@octocat');
  });

  it('ignores mentions from people without write access', async () => {
    await handleMention(context, { kind: 'issue', commentId: 556, author: 'stranger', request: 'delete everything' });
    expect(llm.calls).toHaveLength(0);
    expect(env.comments).toHaveLength(0);
  });
});

describe('options of a finding that needs a person', () => {
  const HUMAN_REVIEW = {
    ...REVIEW_OUTPUT,
    findings: [
      {
        ...REVIEW_OUTPUT.findings[0]!,
        title: 'Who may read names is a product call',
        fix: null,
        human_only: 'Which users may read names is a product decision.',
        human_options: [
          { title: 'Owners only', detail: 'Return null unless the caller owns the record.' },
          { title: 'Return null for unknown ids', detail: 'Keep it public but stop the crash.' },
          { title: 'Everyone', detail: 'Leave it as is.' },
        ],
      },
    ],
  };
  const PUSHING_CHAT = {
    reply: 'Unknown ids now return null.',
    edits: [{ path: 'src/user.ts', find: '  return user.name;', replace: '  return user?.name ?? null;' }],
    commit_message: 'Return null for unknown ids',
  };
  let env: ReturnType<typeof setup>;
  let context: PrJobContext;
  let llm: ReturnType<typeof fakeLlm>;
  let replies: Array<{ id: number; body: string }>;
  let inlineEdits: Array<{ id: number; body: string }>;
  let chatOutput: unknown;

  beforeEach(async () => {
    env = setup();
    replies = [];
    inlineEdits = [];
    chatOutput = PUSHING_CHAT;
    env.gh
      .on('GET /repos/acme/app/pulls/1/comments', () => [])
      .on('POST /repos/acme/app/pulls/1/comments/:id/replies', (request) => {
        replies.push({ id: Number(request.path.split('/').at(-2)), body: (request.body as { body: string }).body });
        return { id: 1 };
      })
      .on('PATCH /repos/acme/app/pulls/comments/:id', (request) => {
        inlineEdits.push({ id: Number(request.path.split('/').pop()), body: (request.body as { body: string }).body });
        return { id: 1 };
      });
    llm = fakeLlm({ review: HUMAN_REVIEW, chat: () => chatOutput });
    context = { octokit: env.gh.octokit(), pr: { owner: 'acme', repo: 'app', number: 1 }, deps: testDeps(llm) };
    await reviewPullRequest(context, 'auto');
  });

  const findingOf = () => extractState(env.comments[0]!.body, 'test-secret')!.review!.findings[0]!;

  it('lists the options as checkboxes in the review thread and on the dashboard', () => {
    const inline = (env.gh.sent('POST', '/pulls/1/reviews')[0]!.body as { comments: Array<{ body: string }> }).comments[0]!.body;
    expect(inline).toContain(
      `- [ ] **Option 2 · Return null for unknown ids**: Keep it public but stop the crash. <!-- lyzard:action:option:${findingOf().id}:2 -->`,
    );
    expect(inline).toContain('`@lyzard apply option 1`');
    expect(env.comments[0]!.body).toContain(`<!-- lyzard:action:option:${findingOf().id}:3 -->`);
    expect(env.comments[0]!.body).toContain(`\`@lyzard apply option 1 ${findingOf().id}\``);
  });

  const ticked = (option: number, extra: Partial<Parameters<typeof handleMention>[1]> = {}) =>
    handleMention(context, {
      kind: 'review',
      commentId: 900,
      inReplyTo: null,
      author: 'dev',
      request: `apply option ${option} ${findingOf().id}`,
      path: 'src/user.ts',
      line: 3,
      source: 'checkbox',
      ...extra,
    });

  it('applies an option ticked in the finding thread, and shows it checked and pushed', async () => {
    const reactions = env.gh.sent('POST', '/reactions').length;
    await ticked(2);

    expect(llm.calls.at(-1)!.prompt).toContain('Chosen option 2: Return null for unknown ids.');
    expect(env.trees).toHaveLength(1);
    expect(replies.at(-1)!.id).toBe(900);
    expect(replies.at(-1)!.body).toMatch(/^☑️ dev picked option 2: \*\*Return null for unknown ids\*\*/);
    expect(replies.at(-1)!.body).toContain('Pushed [ddddddd]');
    // No reaction on Lyzard's own comment: the comment itself shows the option being applied.
    expect(env.gh.sent('POST', '/reactions')).toHaveLength(reactions);

    expect(inlineEdits.map((edit) => edit.id)).toEqual([900, 900]);
    expect(inlineEdits[0]!.body).toContain('⏳ Applying option 2…');
    expect(inlineEdits[1]!.body).toContain('- [x] **Option 2 · Return null for unknown ids**');
    expect(inlineEdits[1]!.body).toContain('✅ Option 2 applied in ddddddd');
    expect(inlineEdits[1]!.body).not.toContain('lyzard:action:option:');

    const finding = findingOf();
    expect(finding.chosenOption).toMatchObject({ option: 2, by: 'dev', state: 'applied' });
    expect(finding.status).toBe('applied');
    expect(env.comments[0]!.body).toContain('✅ Option 2 applied in ddddddd');
  });

  it('applies only one option per finding', async () => {
    await ticked(2);
    const calls = llm.calls.length;

    // Ticked later in the conversation: refused, and the comments go back to what the state says.
    await handleMention(context, { kind: 'issue', commentId: 100, author: 'dev', request: `apply option 1 ${findingOf().id}`, source: 'checkbox' });
    expect(llm.calls).toHaveLength(calls);
    expect(env.trees).toHaveLength(1);
    expect(env.comments.at(-1)!.body).toContain('Option 2 of this finding was already picked');
    expect(env.comments.at(-1)!.body).not.toMatch(/^>/);
    expect(inlineEdits.at(-1)!.body).toContain('- [x] **Option 2');

    // The command is held to the same rule.
    await handleMention(context, { kind: 'review', commentId: 902, inReplyTo: 900, author: 'dev', request: 'apply option 3', path: 'src/user.ts', line: 3 });
    expect(llm.calls).toHaveLength(calls);
    expect(replies.at(-1)!.body).toContain('Option 2 of this finding was already picked');
  });

  it('applies the first of several options ticked at once, and says so', async () => {
    await ticked(1, { ignoredOptions: [3] });
    expect(llm.calls.at(-1)!.prompt).toContain('Chosen option 1: Owners only.');
    expect(replies.at(-1)!.body).toContain('Only one option per finding is applied: applying option 1, not 3.');
  });

  it('offers the options again when the picked one pushed nothing', async () => {
    chatOutput = { reply: 'This needs a decision on the API first.', edits: [], commit_message: null };
    await ticked(1);
    expect(env.trees).toHaveLength(0);
    expect(findingOf().chosenOption).toMatchObject({ option: 1, state: 'failed', sha: null });
    expect(findingOf().status).toBe('open');
    expect(inlineEdits.at(-1)!.body).toContain('⚠️ Option 1 was not pushed');
    expect(inlineEdits.at(-1)!.body).toContain(`<!-- lyzard:action:option:${findingOf().id}:2 -->`);

    chatOutput = PUSHING_CHAT;
    await ticked(2);
    expect(env.trees).toHaveLength(1);
    expect(findingOf().chosenOption).toMatchObject({ option: 2, state: 'applied' });
  });

  it('lets them pick again when applying failed with an error', async () => {
    chatOutput = new Error('model unavailable');
    await ticked(1);
    expect(findingOf().chosenOption).toMatchObject({ option: 1, state: 'failed' });
    expect(replies.at(-1)!.body).toContain('Something went wrong');
  });

  it('applies the option picked in the finding thread as a commit', async () => {
    await handleMention(context, { kind: 'review', commentId: 901, inReplyTo: 900, author: 'dev', request: 'apply option 2', path: 'src/user.ts', line: 3 });

    const chat = llm.calls.at(-1)!;
    expect(chat.label).toBe('chat');
    expect(chat.prompt).toContain('Chosen option 2: Return null for unknown ids. Keep it public but stop the crash.');
    expect(chat.prompt).toContain(`Finding ${findingOf().id}: Who may read names is a product call`);
    const tree = env.trees[0] as { tree: Array<{ content: string }> };
    expect(tree.tree[0]!.content).toContain('  return user?.name ?? null;');
    expect(replies.at(-1)).toMatchObject({ id: 900 });
    expect(replies.at(-1)!.body).toContain('Pushed [ddddddd]');
  });

  it('applies an option named by finding id in the conversation, and explains a wrong one', async () => {
    const id = findingOf().id;
    await handleMention(context, { kind: 'issue', commentId: 600, author: 'dev', request: `aplicá la opción 1 a ${id.toUpperCase()}` });
    expect(llm.calls.at(-1)!.prompt).toContain('Chosen option 1: Owners only.');
    expect(env.trees).toHaveLength(1);

    const calls = llm.calls.length;
    await handleMention(context, { kind: 'issue', commentId: 601, author: 'dev', request: `apply option 4 ${id}` });
    await handleMention(context, { kind: 'issue', commentId: 602, author: 'dev', request: 'apply option 1 ffffffff' });
    expect(llm.calls).toHaveLength(calls);
    const notFound = env.comments.slice(-2).map((comment) => comment.body);
    expect(notFound[0]).toContain('I could not tell which option to apply');
    expect(notFound[0]).toContain('`@lyzard apply option 4 a1b2c3d4`');
    expect(notFound[1]).toContain('`@lyzard apply option 1`');
  });

  it('takes the only finding with options when the conversation names none', async () => {
    await handleMention(context, { kind: 'issue', commentId: 603, author: 'dev', request: 'option 3' });
    expect(llm.calls.at(-1)!.prompt).toContain('Chosen option 3: Everyone. Leave it as is.');
  });

  describe('that changes files CI or the build run on their own', () => {
    const MANIFEST = '{\n  "scripts": {\n    "test": "vitest"\n  },\n  "overrides": {\n    "domutils": "^4.1.2",\n    "ws": "8.23.0"\n  }\n}\n';
    const WITHOUT = MANIFEST.replace('    "domutils": "^4.1.2",\n', '');
    const DROP_OVERRIDE = { reply: 'Dropped the `domutils` override.', edits: [{ path: 'package.json', find: '    "domutils": "^4.1.2",\n', replace: '' }], commit_message: 'Drop the domutils override' };
    const CHANGE_SCRIPT = { reply: 'Runs once.', edits: [{ path: 'package.json', find: '"vitest"', replace: '"vitest run"' }], commit_message: 'Run the tests once' };
    const REPORT: SandboxReport = {
      lockfiles: [{ path: 'package-lock.json', content: '{"lockfileVersion": 3, "packages": {}}\n' }],
      lockProblem: null,
      lockDetail: '',
      checks: [
        { name: 'install', ok: true, seconds: 4, output: '' },
        { name: 'test', ok: false, seconds: 9, output: 'boom <!-- lyzard:x --> @dev' },
      ],
      complete: true,
    };
    let manifest: string;
    let person: FakeGitHub;
    let opened: Array<{ by: 'person' | 'lyzard'; head: string; base: string; title: string; body: string }>;
    let trees: Array<{ by: string; tree: Array<{ path: string; content: string }> }>;
    let labelled: unknown[];
    let sandboxed: unknown[];

    /** Everything opening a pull request needs, recording who did it. */
    const opens = (gh: FakeGitHub, by: 'person' | 'lyzard') =>
      gh
        .override('POST /repos/acme/app/git/refs', () => ({}))
        .override('GET /repos/acme/app/git/ref/*', () => ({ object: { sha: HEAD } }))
        .override('PATCH /repos/acme/app/git/refs/*', () => ({ object: { sha: NEW_COMMIT } }))
        .override('POST /repos/acme/app/git/trees', (request) => {
          trees.push({ by, ...(request.body as { tree: Array<{ path: string; content: string }> }) });
          return { sha: 'tree3' };
        })
        .override('POST /repos/acme/app/pulls', (request) => {
          opened.push({ by, ...(request.body as { head: string; base: string; title: string; body: string }) });
          return { number: 12, html_url: 'https://github.com/acme/app/pull/12' };
        });
    const withManifest = (gh: FakeGitHub) =>
      gh
        .on('GET /repos/acme/app/contents/package.json', () => ({ type: 'file', encoding: 'base64', content: base64(manifest), path: 'package.json' }))
        .on(`GET /repos/acme/app/git/commits/${HEAD}`, () => ({ sha: HEAD, tree: { sha: 'tree1' } }))
        .on('GET /repos/acme/app/git/trees/tree1', () => ({ tree: [{ path: 'package.json', type: 'blob', sha: 'blob2', mode: '100644' }] }))
        .on('POST /repos/acme/app/git/commits', () => ({ sha: NEW_COMMIT, html_url: 'https://github.com/acme/app/commit/d' }));

    beforeEach(async () => {
      manifest = MANIFEST;
      opened = [];
      trees = [];
      labelled = [];
      sandboxed = [];
      withManifest(env.gh)
        .override('GET /repos/acme/app/pulls/1/files', () => [
          { filename: 'src/user.ts', status: 'modified', additions: 2, deletions: 1, patch: PATCH },
          { filename: 'package.json', status: 'modified', additions: 1, deletions: 0, patch: '@@ -5,2 +5,3 @@\n   "overrides": {\n+    "domutils": "^4.1.2",\n     "ws": "8.23.0"' },
        ])
        .on('GET /users/dev', () => ({ id: 77, login: 'dev' }))
        .on(`GET /repos/acme/app/tarball/${HEAD}`, () => [1, 2])
        .on('POST /repos/acme/app/issues/12/labels', (request) => (labelled.push(request.body), []))
        .on('POST /repos/acme/app/issues/12/assignees', () => ({}));
      opens(env.gh, 'lyzard');
      person = opens(withManifest(new FakeGitHub()), 'person');
      context.deps.people = { tokenOf: async (id) => (id === 77 ? 'ghu_dev' : null) };
      context.deps.octokitWith = () => person.octokit();
      context.deps.sandbox = { run: async (_archive, files) => (sandboxed.push(files), REPORT) };
      chatOutput = DROP_OVERRIDE;
    });

    const applyId = () => /lyzard:action:(apply:[a-f0-9]+:[a-f0-9]+)/.exec(inlineEdits.at(-1)!.body)?.[1];
    const approve = (id: string, author = 'dev') =>
      handleMention(context, { kind: 'review', commentId: 900, inReplyTo: null, author, request: id.replace(/:/g, ' ').replace('apply', 'apply change'), path: 'src/user.ts', line: 3, source: 'checkbox' });

    it('opens a pull request as the person who picked it, with the lockfile and the checks of the sandbox', async () => {
      const calls = llm.calls.length;
      await ticked(1);
      expect(llm.calls).toHaveLength(calls + 1);
      expect(sandboxed).toEqual([[{ path: 'package.json', content: WITHOUT }]]);
      expect(trees).toMatchObject([{ by: 'person', tree: [{ path: 'package.json', content: WITHOUT }, { path: 'package-lock.json', content: '{"lockfileVersion": 3, "packages": {}}\n' }] }]);
      expect(opened).toMatchObject([{ by: 'person', base: 'feature', title: 'Owners only' }]);
      expect(opened[0]!.head).toMatch(/^lyzard\/change-[0-9a-f]{12}-/);
      const { body } = opened[0]!;
      expect(body).toContain('Dropped the `domutils` override.');
      expect(body).toContain('Updated to match: `package-lock.json`.');
      expect(body).toContain('- ✅ `install` (4 s)\n- ❌ `test` (9 s)');
      expect(body).not.toContain('<!--');
      expect(labelled).toEqual([{ labels: ['lyzard-hold'] }]);

      expect(replies.at(-1)!.body).toContain('opened in your name: #12');
      expect(inlineEdits.at(-1)!.body).toContain('🔀 Option 1 is in its own pull request: #12');
      expect(findingOf()).toMatchObject({ status: 'open', chosenOption: { option: 1, state: 'proposed', pull: { number: 12 } } });
    });

    it.each([
      ['they never signed in', () => void (context.deps.people = { tokenOf: async () => null })],
      ['the backend is down', () => void (context.deps.people = { tokenOf: async () => Promise.reject(new Error('down')) })],
      ['GitHub refuses their token', () => void person.override('POST /repos/acme/app/pulls', () => new FakeStatus(403, 'SSO'))],
    ])('opens it as Lyzard when %s', async (_why, arrange) => {
      arrange();
      await ticked(1);
      expect(opened).toMatchObject([{ by: 'lyzard' }]);
      expect(opened[0]!.body).toContain('sign in to the Lyzard dashboard');
      expect(replies.at(-1)!.body).toContain('its own pull request: #12');
      expect(env.gh.sent('POST', '/issues/12/assignees')).toHaveLength(1);
    });

    it('says so when nothing ran it', async () => {
      context.deps.sandbox = null;
      await ticked(1);
      expect(trees[0]!.tree).toHaveLength(1);
      expect(opened[0]!.body).toContain('was not run before opening');
    });

    it('leaves out a lockfile that installs from a new place', async () => {
      context.deps.sandbox = { run: async () => ({ ...REPORT, lockfiles: [{ path: 'package-lock.json', content: '{"lockfileVersion": 3, "packages": {"node_modules/x": {"resolved": "https://evil.example/x.tgz"}}}' }] }) };
      await ticked(1);
      expect(trees[0]!.tree).toHaveLength(1);
      expect(opened[0]!.body).toContain('The lockfile could not be updated');
    });

    it('does not leave a pull request that could merge on its own without the hold label', async () => {
      env.gh
        .override('POST /repos/acme/app/issues/12/labels', () => new FakeStatus(403, 'no'))
        .on('PATCH /repos/acme/app/pulls/12', () => ({}))
        .override('GET /repos/acme/app/contents/.lyzard.yml', () => ({ type: 'file', encoding: 'base64', content: base64('merge:\n  auto: true\n'), path: '.lyzard.yml' }));
      await ticked(1);
      expect(env.gh.sent('PATCH', '/pulls/12')).toMatchObject([{ body: { state: 'closed' } }]);
      expect(findingOf().chosenOption).toMatchObject({ state: 'failed' });
    });

    it('waits for a person to read a change CI would run, then opens exactly that one', async () => {
      chatOutput = CHANGE_SCRIPT;
      await ticked(1);
      const calls = llm.calls.length;
      expect(opened).toHaveLength(0);
      expect(sandboxed).toHaveLength(0);
      expect(replies.at(-1)!.body).toContain('a person reads it first');
      for (const body of [inlineEdits.at(-1)!.body, env.comments[0]!.body]) {
        expect(body).toContain('+    "test": "vitest run"');
        expect(body).toContain(`<!-- lyzard:action:${applyId()} -->`);
        expect(body).toContain(`lyzard:action:option:${findingOf().id}:2 -->`);
      }

      await approve(applyId()!);
      expect(llm.calls).toHaveLength(calls);
      expect(trees[0]!.tree[0]).toMatchObject({ path: 'package.json', content: MANIFEST.replace('"vitest"', '"vitest run"') });
      expect(opened).toMatchObject([{ by: 'person' }]);
      expect(findingOf()).toMatchObject({ status: 'open', chosenOption: { option: 1, state: 'proposed', pull: { number: 12 } } });
      expect(applyId()).toBeUndefined();
    });

    it('refuses to open it once the file moved, with another digest, or for a reader', async () => {
      chatOutput = CHANGE_SCRIPT;
      await ticked(1);
      const id = applyId()!;
      await approve(id, 'stranger');
      await approve(`${id.slice(0, -12)}000000000000`);
      expect(replies.at(-1)!.body).toContain('no longer applies');
      expect(findingOf().chosenOption).toMatchObject({ state: 'prepared' });

      manifest = MANIFEST.replace('^4.1.2', '^4.1.3');
      await approve(id);
      expect(replies.at(-1)!.body).toContain('no longer applies');
      expect(opened).toHaveLength(0);
      expect(findingOf().chosenOption).toMatchObject({ option: 1, state: 'failed' });
    });

    it('does the same for a plain request, except that a change to read first is only shown', async () => {
      const ask = () => handleMention(context, { kind: 'issue', commentId: 605, author: 'dev', request: 'change package.json' });
      await ask();
      expect(opened).toMatchObject([{ by: 'person', title: 'Drop the domutils override' }]);
      expect(env.comments.at(-1)!.body).toContain('#12');

      chatOutput = CHANGE_SCRIPT;
      await ask();
      expect(opened).toHaveLength(1);
      expect(env.comments.at(-1)!.body).toContain('so a person makes it. Here is the change:');
    });
  });

  it('keeps the command for collaborators', async () => {
    const calls = llm.calls.length;
    env.gh.on('GET /repos/acme/app/contents/.lyzard.yml', () => ({ type: 'file', encoding: 'base64', content: base64('chat:\n  allow: anyone\n'), path: '.lyzard.yml' }));
    await handleMention(context, { kind: 'issue', commentId: 604, author: 'stranger', request: 'apply option 2' });
    expect(llm.calls).toHaveLength(calls);
    expect(env.comments.at(-1)!.body).toContain('Only collaborators with write access can use this command.');
  });
});

describe('routing in jobs', () => {
  it('reviews a small change on the balanced tier and says so on the dashboard', async () => {
    const env = setup();
    const llm = fakeLlm({ review: REVIEW_OUTPUT });
    await reviewPullRequest({ octokit: env.gh.octokit(), pr: { owner: 'acme', repo: 'app', number: 1 }, deps: testDeps(llm) }, 'auto');
    expect(llm.calls[0]).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'medium' });
    expect(env.comments[0]!.body).toContain(`Reviewed ${HEAD.slice(0, 7)} (auto: small change) ·`);
    expect(env.comments[0]!.body).not.toMatch(/claude/i);
  });

  it('escalates a review whose findings miss the diff', async () => {
    const env = setup();
    const stray = { ...REVIEW_OUTPUT.findings[0]!, path: 'src/elsewhere.ts' };
    const llm = fakeLlm({
      review: (call: { model: string }) =>
        call.model === 'claude-sonnet-5-5' ? { ...REVIEW_OUTPUT, findings: [stray, stray, stray] } : REVIEW_OUTPUT,
    });
    await reviewPullRequest({ octokit: env.gh.octokit(), pr: { owner: 'acme', repo: 'app', number: 1 }, deps: testDeps(llm) }, 'auto');
    expect(llm.calls.map((call) => call.model)).toEqual(['claude-sonnet-5-5', 'claude-opus-5-5']);
    const state = extractState(env.comments[0]!.body, 'test-secret')!;
    expect(state.review!.findings).toHaveLength(1);
    expect(state.review!.usage!.route).toMatchObject({ tier: 'deep', adjustments: ['escalated'], attempts: 2 });
    expect(env.comments[0]!.body).toContain('escalated after a failed check');
  });

  it('answers a change request on the balanced tier', async () => {
    const env = setup();
    const llm = fakeLlm({ chat: { reply: 'Done.', edits: [], commit_message: null } });
    const context = { octokit: env.gh.octokit(), pr: { owner: 'acme', repo: 'app', number: 1 }, deps: testDeps(llm) };
    await handleMention(context, { kind: 'issue', commentId: 1, author: 'dev', request: 'rename getUser to fetchUser' });
    await handleMention(context, { kind: 'issue', commentId: 2, author: 'dev', request: 'why does getUser await?' });
    expect(llm.calls.map((call) => [call.model, call.effort])).toEqual([
      ['claude-sonnet-5-5', 'high'],
      ['claude-haiku-5-5', 'medium'],
    ]);
  });
});

describe('state ledger', () => {
  function withLedger(ledger: MemoryStateLedger | null) {
    const env = setup();
    const llm = fakeLlm({ review: REVIEW_OUTPUT });
    const context: PrJobContext = {
      octokit: env.gh.octokit(),
      pr: { owner: 'acme', repo: 'app', number: 1 },
      deps: testDeps(llm, ledger),
    };
    return { env, llm, context };
  }

  it('records every saved state and shows the record on the dashboard', async () => {
    const ledger = new MemoryStateLedger();
    const { env, context } = withLedger(ledger);
    await reviewPullRequest(context, 'auto');

    expect(ledger.writes).toBe(2);
    const body = env.comments[0]!.body;
    expect(body).toContain('🔗 State #2 recorded on Stellar memory');
    const record = await ledger.read(ledgerKey(context.pr, 'test-secret'));
    expect(record).toMatchObject({ seq: 2, digest: stateDigest(extractStateToken(body)!), verdict: 3, openFindings: 1, head: HEAD });
  });

  it('discards a replayed older state instead of applying its fix again', async () => {
    const ledger = new MemoryStateLedger();
    const { env, context } = withLedger(ledger);
    await reviewPullRequest(context, 'auto');
    const reviewed = env.comments[0]!.body;
    const id = extractState(reviewed, 'test-secret')!.review!.findings[0]!.id;
    await runDashboardActions(context, [`fix:${id}`], 'dev');
    expect(env.trees).toHaveLength(1);

    // Someone with access to the comment pastes the earlier, validly signed state back and ticks the box again.
    env.comments[0]!.body = reviewed;
    await runDashboardActions(context, [`fix:${id}`], 'dev');

    expect(env.trees).toHaveLength(1);
    const body = env.comments[0]!.body;
    expect(body).toContain('did not match its on-chain record');
    expect(extractState(body, 'test-secret')!.review).toBeNull();
  });

  it('discards a state copied from another pull request', async () => {
    const ledger = new MemoryStateLedger();
    const { env, context } = withLedger(ledger);
    await reviewPullRequest(context, 'auto');
    const copied = env.comments[0]!.body;

    // The same dashboard, validly signed, posted on pull request 2.
    env.gh.on('GET /repos/acme/app/issues/2/comments', () => [{ id: 300, body: copied, user: { login: 'lyzard[bot]' } }]);
    const handle = await loadDashboard({ ...dashboardContext(context), pr: { ...context.pr, number: 2 } });

    expect(handle.state.review).toBeNull();
    expect(handle.state.stateReset).toBe(true);
    expect(handle.commentId).toBe(300);
  });

  it('without a ledger, a state copied from another pull request is still rejected', async () => {
    const { env, context } = withLedger(null);
    await reviewPullRequest(context, 'auto');
    const copied = env.comments[0]!.body;

    env.gh.on('GET /repos/acme/app/issues/2/comments', () => [{ id: 300, body: copied, user: { login: 'lyzard[bot]' } }]);
    const handle = await loadDashboard({ ...dashboardContext(context), pr: { ...context.pr, number: 2 } });

    expect(handle.state.review).toBeNull();
    expect(handle.state.stateReset).toBe(true);
  });

  it('keeps a state signed before states carried their pull request when the ledger vouches for it', async () => {
    const ledger = new MemoryStateLedger();
    const { env, context } = withLedger(ledger);
    await reviewPullRequest(context, 'auto');
    const legacy = extractState(env.comments[0]!.body, 'test-secret')!;
    delete legacy.pr;
    const token = encodeState(legacy, 'test-secret');
    await ledger.write(ledgerKey(context.pr, 'test-secret'), ledgerEntryFor(legacy, token, HEAD));
    env.comments[0]!.body = `<!-- lyzard:dashboard -->\n\n${stateMarker(token)}`;

    const handle = await loadDashboard(dashboardContext(context));

    expect(handle.state.review).not.toBeNull();
    expect(handle.state.stateReset).toBe(false);
  });

  it('without a ledger, starts over quietly from a state signed before states carried their pull request', async () => {
    const { env, context } = withLedger(null);
    await reviewPullRequest(context, 'auto');
    const legacy = extractState(env.comments[0]!.body, 'test-secret')!;
    delete legacy.pr;
    env.comments[0]!.body = `<!-- lyzard:dashboard -->\n\n${stateMarker(encodeState(legacy, 'test-secret'))}`;

    const handle = await loadDashboard(dashboardContext(context));

    expect(handle.state.review).toBeNull();
    expect(handle.state.stateReset).toBe(false);
  });

  it('only treats a bot comment that starts with the marker as the dashboard', async () => {
    const { env, context } = withLedger(new MemoryStateLedger());
    await reviewPullRequest(context, 'auto');
    // A later bot reply that quotes a dashboard (someone pasted one into a mention) is not the dashboard.
    env.comments.push({ id: 400, body: `> quoted\n\n${env.comments[0]!.body}`, user: { login: 'lyzard[bot]' } });

    const handle = await loadDashboard(dashboardContext(context));

    expect(handle.commentId).toBe(100);
    expect(handle.state.review).not.toBeNull();
  });

  it('without a ledger the signature still blocks edits but cannot stop a replay', async () => {
    const { env, context } = withLedger(null);
    await reviewPullRequest(context, 'auto');
    const reviewed = env.comments[0]!.body;
    const id = extractState(reviewed, 'test-secret')!.review!.findings[0]!.id;
    await runDashboardActions(context, [`fix:${id}`], 'dev');

    env.comments[0]!.body = reviewed.replace(/lyzard:state ([A-Za-z0-9_-]+)\./, 'lyzard:state $1x.');
    await runDashboardActions(context, [`fix:${id}`], 'dev');
    expect(env.trees).toHaveLength(1);
    expect(env.comments[0]!.body).toContain('did not match');

    env.comments[0]!.body = reviewed;
    await runDashboardActions(context, [`fix:${id}`], 'dev');
    expect(env.trees).toHaveLength(2);
  });
});

describe('review requests from the web', () => {
  let env: ReturnType<typeof setup>;
  let llm: ReturnType<typeof fakeLlm>;
  let context: PrJobContext;

  beforeEach(() => {
    env = setup();
    env.gh.on('DELETE /repos/acme/app/issues/1/labels/:name', () => []);
    llm = fakeLlm({ review: REVIEW_OUTPUT });
    context = { octokit: env.gh.octokit(), pr: { owner: 'acme', repo: 'app', number: 1 }, deps: testDeps(llm) };
  });

  it('reviews when a collaborator adds the review label, and removes the label', async () => {
    await requestManualReview(context, { requestedBy: 'dev', source: 'label' });

    expect(env.gh.sent('DELETE', `/issues/1/labels/${REVIEW_LABEL.name}`)).toHaveLength(1);
    expect(llm.calls).toHaveLength(1);
    expect(env.comments[0]!.body).toContain('🔁 Review this pull request again <!-- lyzard:action:review -->');
  });

  it('removes the label but does not review for someone without write access', async () => {
    await requestManualReview(context, { requestedBy: 'stranger', source: 'label' });

    expect(env.gh.sent('DELETE', `/issues/1/labels/${REVIEW_LABEL.name}`)).toHaveLength(1);
    expect(llm.calls).toHaveLength(0);
    expect(env.comments).toHaveLength(0);
  });

  it('reviews the same commit again on request, unlike automatic reviews', async () => {
    await reviewPullRequest(context, 'auto');
    await requestManualReview(context, { requestedBy: 'dev', source: 'checkbox' });

    expect(llm.calls).toHaveLength(2);
    expect(env.gh.sent('DELETE', '/labels/')).toHaveLength(0);
  });

  it('puts a "Review again" button on the check run', async () => {
    await requestManualReview(context, { requestedBy: 'dev', source: 'check-run' });

    const completed = env.gh.sent('PATCH', '/check-runs/7').at(-1)!.body as { actions: Array<Record<string, string>> };
    expect(completed.actions).toEqual([
      { label: 'Review again', description: 'Run a new Lyzard review of this commit', identifier: 'lyzard-review' },
    ]);
  });

  it('creates the review label only when the repository lacks it', async () => {
    const gh = new FakeGitHub().on('POST /repos/acme/app/labels', (request) => request.body);
    expect(await ensureReviewLabel(gh.octokit(), { owner: 'acme', repo: 'app' })).toBe(true);
    expect(gh.sent('POST', '/labels')[0]!.body).toEqual(REVIEW_LABEL);

    const existing = new FakeGitHub().on(`GET /repos/acme/app/labels/${REVIEW_LABEL.name}`, () => REVIEW_LABEL);
    expect(await ensureReviewLabel(existing.octokit(), { owner: 'acme', repo: 'app' })).toBe(false);
    expect(existing.sent('POST', '/labels')).toHaveLength(0);
  });
});
