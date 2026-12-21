import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PrJobContext } from '@/app/deps';
import { extractState } from '@/dashboard/state';
import { reviewPullRequest } from '@/jobs/review';
import { type ToolCommand, type ToolOutput, ToolUnavailableError } from '@/security/process';
import { fakeLlm, testDeps } from '@test/helpers';
import { HEAD, PATCH, REVIEW_OUTPUT, setup } from '@test/pr-fixture';

const LOCKFILE = '{\n  "packages": {\n    "node_modules/lodash": { "version": "4.17.15" }\n  }\n}\n';
const LOCK_PATCH = '@@ -1,3 +1,3 @@\n {\n-  "packages": {}\n+  "packages": {\n }';

function osv(folder: string, vulnerable: boolean): string {
  return JSON.stringify({
    results: [
      {
        source: { path: `${folder}/package-lock.json` },
        packages: [
          {
            package: { name: 'lodash', version: '4.17.15', ecosystem: 'npm' },
            groups: vulnerable ? [{ ids: ['GHSA-35jh-r3h4-6jhm'], aliases: ['CVE-2021-23337'], max_severity: '9.8' }] : [],
            vulnerabilities: vulnerable ? [{ id: 'GHSA-35jh-r3h4-6jhm', summary: 'Command injection in lodash' }] : [],
          },
        ],
      },
    ],
  });
}

/** Opengrep finds a command injection on line 3 of src/user.ts; OSV finds lodash in the head lockfile; the rest is not installed. */
async function fakeTools(command: ToolCommand): Promise<ToolOutput> {
  if (command.binary === 'opengrep') {
    const target = command.args[command.args.length - 1]!.replace(/\\/g, '/');
    const head = target.slice(0, target.indexOf('/head/') + '/head'.length);
    const output = command.args[command.args.indexOf('--output') + 1]!;
    await writeFile(
      output,
      JSON.stringify({
        runs: [
          {
            tool: { driver: { rules: [] } },
            results: [
              {
                ruleId: 'security-rules.lyzard.js.child-process-injection',
                level: 'error',
                message: { text: 'A shell command is built from a value that is not a constant' },
                locations: [{ physicalLocation: { artifactLocation: { uri: `${head}/src/user.ts` }, region: { startLine: 3 } } }],
              },
            ],
          },
        ],
      }),
    );
    return { stdout: '', stderr: '', code: 0 };
  }
  if (command.binary === 'osv-scanner') {
    const lockfile = command.args[command.args.indexOf('-L') + 1]!.replace(/\\/g, '/');
    const folder = lockfile.replace(/\/package-lock\.json$/, '');
    const isHead = folder.endsWith('/head');
    return { stdout: osv(folder, isHead), stderr: '', code: isHead ? 1 : 0 };
  }
  if (command.binary === 'guarddog') return { stdout: JSON.stringify({ results: {}, risk_score: { label: 'no_risks_detected' } }), stderr: '', code: 0 };
  throw new ToolUnavailableError(command.binary);
}

describe('review job with the security scan', () => {
  let env: ReturnType<typeof setup>;
  let llm: ReturnType<typeof fakeLlm>;
  let context: PrJobContext;

  beforeEach(() => {
    env = setup();
    env.gh.on('GET /repos/acme/app/contents/package-lock.json', (_request, url) => (url.searchParams.get('ref') === HEAD ? LOCKFILE : '{}\n'));
    const output = { ...REVIEW_OUTPUT, findings: [{ ...REVIEW_OUTPUT.findings[0]!, category: 'security', scanner_refs: ['S1'] }] };
    llm = fakeLlm({ review: output });
    const deps = testDeps(llm);
    deps.security = { run: fakeTools, rulesDir: tmpdir(), timeoutMs: 10_000 };
    context = { octokit: env.gh.octokit(), pr: { owner: 'acme', repo: 'app', number: 1 }, deps };
  });

  it('hands the scanner results to Claude and shows which tools a finding confirms', async () => {
    await reviewPullRequest(context, 'auto');

    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]!.prompt).toContain('S1 high code opengrep/lyzard.js.child-process-injection src/user.ts:3');
    const dashboard = env.comments[0]!.body;
    expect(dashboard).toContain('🛡️ Security scan');
    expect(dashboard).toContain('Detected by: `opengrep` `lyzard.js.child-process-injection`');
    const state = extractState(dashboard, 'test-secret')!;
    expect(state.review!.security).toMatchObject({ hits: 1, shown: 1, confirmed: 1 });
    expect(state.review!.findings[0]!.sources).toEqual([{ tool: 'opengrep', rule: 'lyzard.js.child-process-injection' }]);
  });

  it('reports a vulnerable dependency of a lockfile-only pull request without calling Claude', async () => {
    env.gh.override('GET /repos/acme/app/pulls/1/files', () => [
      { filename: 'package-lock.json', status: 'modified', additions: 1, deletions: 1, patch: LOCK_PATCH },
    ]);
    await reviewPullRequest(context, 'auto');

    expect(llm.calls).toHaveLength(0);
    const dashboard = env.comments[0]!.body;
    // Rendered text never forms an @mention, so "@" gets a zero-width space after it.
    expect(dashboard).toContain('lodash@\u200b4.17.15 has 1 known vulnerability');
    expect(dashboard).toContain('`package-lock.json` · line 3');
    expect(dashboard).not.toContain('GitHub code scanning');
    const checkRun = env.gh.sent('PATCH', '/check-runs/7').at(-1)!.body as { conclusion: string };
    expect(checkRun.conclusion).toBe('failure');
  });

  it('recomputes dependency findings on every review instead of showing them to Claude as previous findings', async () => {
    env.gh.override('GET /repos/acme/app/pulls/1/files', () => [
      { filename: 'src/user.ts', status: 'modified', additions: 2, deletions: 1, patch: PATCH },
      { filename: 'package-lock.json', status: 'modified', additions: 1, deletions: 1, patch: LOCK_PATCH },
    ]);
    await reviewPullRequest(context, 'auto');
    const first = extractState(env.comments[0]!.body, 'test-secret')!.review!;
    const dependency = first.findings.find((finding) => finding.scanner)!;
    expect(dependency.title).toBe('lodash@4.17.15 has 1 known vulnerability');

    await reviewPullRequest(context, 'manual');
    expect(llm.calls).toHaveLength(2);
    expect(llm.calls[1]!.prompt).toContain('<previous_findings>');
    expect(llm.calls[1]!.prompt).not.toContain(dependency.id);
    const second = extractState(env.comments[0]!.body, 'test-secret')!.review!;
    expect(second.findings.filter((finding) => finding.scanner).map((finding) => finding.id)).toEqual([dependency.id]);
  });
});
