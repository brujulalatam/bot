import type { EditProblem } from '@/chat/engine';
import type { FixOutcomeStatus, FixProblem } from '@/fix/store';
import type { LockProblem } from '@/sandbox/protocol';
import type { AnchorInfo } from '@/dashboard/render';
import type { RouteAdjustment, RouteReason } from '@/routing/router';
import type { ToolStatus } from '@/security/types';

/** An on-chain id (transaction hash, contract address) as code, linked to the explorer when possible. */
const explorerLink = (id: string, url: string | null | undefined): string => (url ? `[\`${id}\`](${url})` : `\`${id}\``);

export type Language = 'en' | 'es';

export const LANGUAGE_NAMES: Record<Language, string> = {
  en: 'English',
  es: 'Spanish (Rioplatense, addressing the reader with "vos")',
};

export type Severity = 'critical' | 'major' | 'minor' | 'nit';
export type Verdict = 'approve' | 'comment' | 'request_changes';
export type CiCategory = 'code' | 'flaky' | 'infrastructure';
export type CheckStatus = 'pass' | 'fail' | 'not_applicable';

/** What the dashboard footer says about a review. It never names the model: only tokens and cost. */
export interface FooterInfo {
  sha: string;
  /** How the model was picked, already translated; null when it was not routed. */
  route: string | null;
  input: string;
  /** Input tokens read from the prompt cache, formatted; null when none. */
  cached: string | null;
  output: string;
  costUsd: number;
}

export interface Messages {
  /** The pull request a change to files CI or the build run goes to (src/jobs/change-pull.ts). */
  changePull: {
    target: (pull: number, branch: string) => string;
    sandboxHeading: string;
    notRun: string;
    lockUpdated: (paths: string) => string;
    lockProblem: Record<LockProblem, string>;
    installFailed: string;
    checksFailed: string;
    noChecks: string;
    incomplete: string;
    outputOf: (name: string) => string;
    footer: (author: string, asAuthor: boolean) => string;
    notHeld: (pull: number) => string;
  };
  title: string;
  reviewing: string;
  paused: string;
  configError: (detail: string) => string;
  reviewFailed: (detail: string) => string;
  ciFailed: (detail: string) => string;
  nothingToReview: string;
  incrementalNote: (files: number, shortSha: string) => string;
  carriedForwardNote: (shortSha: string) => string;
  severity: Record<Severity, string>;
  verdict: Record<Verdict, string>;
  ciCategory: Record<CiCategory, string>;
  checkStatus: Record<CheckStatus, string>;
  sections: { ci: string; review: string; security: string; checks: string; tips: string };
  findingsCount: (count: number) => string;
  resolvedCount: (count: number) => string;
  noFindings: string;
  checksCount: (passed: number, failed: number) => string;
  ciCount: (failures: number, codeIssues: number) => string;
  ciOutdated: string;
  rootCause: string;
  evidence: string;
  suggestedFix: string;
  showFix: string;
  fixNewFile: (path: string) => string;
  humanOnly: string;
  /** Heading of the ways a person can resolve a finding that has no fix. */
  humanOptions: (count: number) => string;
  /** The comment that asks Lyzard to apply one of them (`ref`: the finding id, outside its own thread). */
  optionCommand: (mention: string, option: number, ref?: string) => string;
  /** The question that asks Lyzard how to resolve a finding (`where`: its place, outside its own thread). */
  askCommand: (mention: string, where?: string) => string;
  /** How to ask for one: in the finding's own review thread, in the conversation, or with no options listed. */
  humanOptionsTip: { thread: (command: string) => string; conversation: (command: string) => string; ask: (command: string) => string };
  /** The name of one option, as its checkbox shows it. */
  optionLabel: (option: number) => string;
  /** Under the options once one was picked: being applied, pushed, or not pushed (they can pick again). */
  optionRunning: (option: number) => string;
  optionApplied: (option: number, shortSha: string) => string;
  optionNotApplied: (option: number) => string;
  /** The picked option is in a pull request of its own. */
  optionProposed: (option: number, pull: number) => string;
  /** Over the diff of a picked option a person must read first, and the checkbox that opens its pull request. */
  optionPrepared: (option: number) => string;
  actionApplyChange: string;
  fixInDashboard: string;
  /** Report fixes: why the worker left a finding unchanged. */
  fixProblem: Record<FixProblem, string>;
  /** Report fixes of GitHub Actions workflows, made by code instead of the model. */
  hardening: {
    done: (steps: string[]) => string;
    pinned: (actions: string[]) => string;
    permissions: string;
    persist: (count: number) => string;
    left: (items: string[]) => string;
    notTag: (action: string) => string;
    writes: (signal: string) => string;
    writesPersist: (signal: string) => string;
    declared: string;
    checkoutSet: string;
    unparsed: string;
    nothing: string;
    applyByHand: string;
  };
  /** Report fixes: the pull request Lyzard opens. */
  fixPr: {
    titleAll: (count: number) => string;
    intro: (branch: string, sha: string, login: string) => string;
    sections: Record<FixOutcomeStatus, string>;
    commits: string;
    line: (start: number, end: number) => string;
  };
  lines: (start: number, end: number) => string;
  actionApplyFix: string;
  actionApplyAll: (count: number) => string;
  actionApplyCiFix: string;
  actionWriteCiFix: string;
  actionRelease: (repo: string, tag: string) => string;
  actionRerun: string;
  actionRunning: string;
  actionDone: (shortSha: string) => string;
  actionRerunDone: string;
  actionFailed: (reason: string) => string;
  /** Why a dashboard action failed, shown through `actionFailed`. */
  actionReasons: { fork: string; rerunRefused: string; commitError: string; ciWriteNothing: string; ciWriteProposed: (pull: number) => string };
  appliedFinding: (shortSha: string) => string;
  checkHeader: { name: string; result: string; details: string };
  footer: (info: FooterInfo) => string;
  routeReason: Record<RouteReason, string>;
  routeAdjustment: Record<RouteAdjustment, string>;
  anchored: (anchor: AnchorInfo) => string;
  stateReset: string;
  tips: (mention: string) => string[];
  summaryHeading: string;
  walkthrough: string;
  fileColumn: string;
  changeColumn: string;
  checkRunTitle: { blocked: (count: number) => string; passed: string; skipped: string; failed: string };
  /** The "Review again" button on the check run page (label ≤ 20, description ≤ 40 characters). */
  checkRunAction: { label: string; description: string };
  actionReviewAgain: string;
  /** Releasing a version another repository has not published yet; `reason` is one of `reasons`. */
  release: {
    pullBody: (info: { name: string; from: string; tag: string; origin: string; author: string }) => string;
    opened: (repo: string, tag: string, pull: number) => string;
    tagExists: (repo: string, tag: string) => string;
    alreadyRunning: (repo: string, tag: string) => string;
    gone: string;
    handedOff: (repo: string, tag: string, pull: number, reason: string) => string;
    stopped: (repo: string, tag: string, reason: string) => string;
    released: (repo: string, tag: string) => string;
    rerun: (repo: string, tag: string) => string;
    locked: (repo: string, tag: string, shortSha: string, url: string) => string;
    lockByHand: string;
    privateOrigin: string;
    reasons: {
      noAccess: string;
      changed: string;
      branchExists: (branch: string) => string;
      refused: string;
      closed: (pull: number) => string;
      notAllowed: string;
      badConfig: string;
      held: string;
      moved: string;
      checksFailed: string;
      notMergeable: string;
      noTag: string;
      timeout: string;
      wrongTag: string;
      crashed: string;
    };
  };
  replies: {
    paused: string;
    resumed: string;
    reviewQueued: string;
    ciQueued: string;
    ciWritePicked: (author: string, title: string) => string;
    ciWriteGone: string;
    noCiFailures: string;
    /** `update lockfile`: no package.json of the pull request changes dependencies next to a package-lock.json. */
    lockfileNothing: string;
    lockfileInSync: string;
    /** Lyzard cannot regenerate it: an unsupported setup, or npm failed. */
    lockfileBlocked: (reason: string) => string;
    committed: (shortSha: string, url: string) => string;
    commitFailed: (reason: string) => string;
    /** Why the edits Lyzard wrote cannot be pushed, as the reason of `commitFailed`. */
    editProblem: Record<EditProblem, string>;
    /** The change touches protected files: it went to its own pull request, waits under the finding, or is only shown here. */
    changeProposed: (pull: number, asAuthor: boolean) => string;
    pullFailed: (reason: string) => string;
    changePrepared: string;
    changeByHand: string;
    /** Ticked "apply this change" (with its option), or the change it named is no longer the one waiting. */
    changePicked: (author: string, option: number) => string;
    changeStale: string;
    cannotCommitFork: string;
    cannotCommitPermission: string;
    needsWriteAccess: string;
    /** `apply option N` named no finding with options, or a number it does not have. */
    optionNotFound: (example: string) => string;
    /** Opens the reply to a ticked option: who picked which. */
    optionPicked: (author: string, option: number, title: string) => string;
    /** One edit ticked several options of a finding: only `applied` runs. */
    optionIgnored: (applied: number, ignored: number[]) => string;
    /** Another option of the finding was already picked (running or pushed). */
    optionAlreadyChosen: (option: number) => string;
    error: (detail: string) => string;
  };
  /** The security scan section, and the findings the scan reports by itself. */
  security: {
    headline: (info: { tools: number; hits: number; confirmed: number; dependencies: number; packages: number }) => string;
    toolStatus: Record<ToolStatus, string>;
    header: { tool: string; status: string; results: string };
    outside: (count: number) => string;
    notChecked: (count: number) => string;
    detectedBy: string;
    vulnerableTitle: (name: string, version: string, count: number) => string;
    maliciousTitle: (name: string, version: string) => string;
    vulnerableIntro: string;
    fixedIn: (versions: string) => string;
    upgradeHint: string;
    knownMalicious: string;
    suspiciousIntro: (rules: string) => string;
    suspiciousHint: string;
  };
  /** Comments from automatic merges (`merge.auto`). */
  autoMerge: {
    merged: (shortSha: string, deletedBranch: string | null) => string;
    notMerged: (reason: string) => string;
    reasons: { dirty: string; blocked: string; behind: string; refused: (detail: string) => string };
  };
}

/** A branch name as inline code (backticks cannot be escaped inside it). */
const branchCode = (branch: string): string => `\`${branch.replace(/`/g, '')}\``;

/** Estimated cost, e.g. "≈ $0.04" / "≈ US$ 0,04". */
export function formatUsd(usd: number, language: Language): string {
  if (usd < 0.005) return language === 'es' ? '< US$ 0,01' : '< $0.01';
  const value = usd.toFixed(2);
  return language === 'es' ? `≈ US$ ${value.replace('.', ',')}` : `≈ $${value}`;
}

const en: Messages = {
  changePull: {
    target: (pull, branch) => `Merging this brings the change into \`${branch}\`, the branch of #${pull}.`,
    sandboxHeading: 'Tried in an isolated copy',
    notRun: 'This change was not run before opening the pull request, and no lockfile was updated. Check that CI passes.',
    lockUpdated: (paths) => `Updated to match: ${paths}.`,
    lockProblem: {
      unsupported: '⚠️ The lockfile was not updated: Lyzard only does it for npm, pnpm and Bun (`bun.lock`). Install the dependencies and push it to this branch.',
      failed: '⚠️ The lockfile could not be updated. Install the dependencies and push it to this branch.',
    },
    installFailed: '⚠️ The dependencies could not be installed there, so the checks did not run. The isolated copy has no credentials: private packages fail this way. Check that CI passes.',
    checksFailed: 'Some checks failed there. It has no secrets, database or internet, so a failure may come from that: compare with CI.',
    noChecks: 'There were no checks to run there: look at CI.',
    incomplete: '⚠️ The run stopped before the end (out of time or memory).',
    outputOf: (name) => `Output of ${name}`,
    footer: (author, asAuthor) => (asAuthor ? `Written by Lyzard at the request of ${author}, who opened it through Lyzard.` : `Opened by Lyzard at the request of ${author}. To have the next ones opened in your name, sign in to the Lyzard dashboard with GitHub.`),
    notHeld: (pull) => `Lyzard could not hold #${pull} from auto-merge, so it closed it`,
  },
  title: '🦎 Lyzard',
  reviewing: '⏳ Reviewing the latest changes…',
  paused: '⏸️ Automatic reviews are paused on this pull request.',
  configError: (detail) => `⚠️ \`.lyzard.yml\` is invalid, using defaults: ${detail}`,
  reviewFailed: (detail) => `⚠️ The review could not finish: ${detail}`,
  ciFailed: (detail) => `⚠️ The CI analysis could not finish: ${detail}`,
  nothingToReview: 'Nothing to review: every changed file is ignored or binary.',
  incrementalNote: (files, sha) =>
    `Incremental review: ${files} ${files === 1 ? 'file' : 'files'} changed since ${sha}; findings on the other files carry over.`,
  carriedForwardNote: (sha) => `No file of this pull request changed since the review of ${sha}; its findings carry over.`,
  severity: { critical: '🔴 Critical', major: '🟠 Major', minor: '🟡 Minor', nit: '⚪ Nit' },
  verdict: {
    approve: '🟢 Looks good',
    comment: '🟡 Worth a look',
    request_changes: '🔴 Changes requested',
  },
  ciCategory: { code: '🔧 Code issue', flaky: '🎲 Flaky', infrastructure: '🏗️ Infrastructure' },
  checkStatus: { pass: '✅ Pass', fail: '❌ Fail', not_applicable: '➖ N/A' },
  sections: {
    ci: '🧪 CI failure analysis',
    review: '🔍 Code review',
    security: '🛡️ Security scan',
    checks: '✅ Checks & automations',
    tips: '💡 Tips & options',
  },
  findingsCount: (count) => (count === 1 ? '1 finding' : `${count} findings`),
  resolvedCount: (count) => `${count} resolved since the last review`,
  noFindings: 'No issues found in this change.',
  checksCount: (passed, failed) => `${passed} passed · ${failed} failed`,
  ciCount: (failures, codeIssues) =>
    `${failures} ${failures === 1 ? 'failure' : 'failures'} · ${codeIssues} caused by the code`,
  ciOutdated: 'This analysis is for an older commit.',
  rootCause: 'Root cause',
  evidence: 'Evidence',
  suggestedFix: 'Suggested fix',
  showFix: 'Show the suggested fix',
  fixNewFile: (path) => `New file ${path}`,
  humanOnly: 'Needs a person',
  humanOptions: (count) => `${count} ${count === 1 ? 'way' : 'ways'} to resolve it`,
  optionCommand: (mention, option, ref) => `${mention} apply option ${option}${ref ? ` ${ref}` : ''}`,
  askCommand: (mention, where) => `${mention} how do I resolve ${where ? `the finding in ${where}` : 'this'}?`,
  humanOptionsTip: {
    thread: (command) =>
      `☑️ Tick one and Lyzard pushes it as a commit (write access needed). Or reply in this thread with \`${command}\` (or another number).`,
    conversation: (command) =>
      `☑️ Tick one and Lyzard pushes it as a commit (write access needed). Or comment \`${command}\` (or another number).`,
    ask: (command) => `💬 Not sure how? Comment \`${command}\` and Lyzard suggests ways to resolve it.`,
  },
  optionLabel: (option) => `Option ${option}`,
  optionRunning: (option) => `⏳ Applying option ${option}…`,
  optionApplied: (option, sha) => `✅ Option ${option} applied in ${sha}`,
  optionNotApplied: (option) => `⚠️ Option ${option} was not pushed: see Lyzard's reply. Tick one again to retry.`,
  optionProposed: (option, pull) => `🔀 Option ${option} is in its own pull request: #${pull}. Merge it to bring it here, or tick another option.`,
  optionPrepared: (option) => `📝 Option ${option} is ready but not pushed: CI would run it as soon as the pull request opens. Read the diff first:`,
  actionApplyChange: '**Open a pull request with this change**',
  fixInDashboard: 'The fix also changes other places: apply it from the Lyzard comment of this pull request.',
  fixProblem: {
    'no-answer': 'Lyzard did not answer for this finding.',
    'no-edits': 'Lyzard marked it fixed but proposed no change.',
    'did-not-apply': 'The proposed change did not apply to the code on the branch.',
    'ci-files': 'The fix changes files that CI or the build runs on their own (workflows, build files, package scripts or lockfiles): they run with the repository\'s secrets, so a person makes that change.',
    'outside-repository': 'The proposed change pointed outside the repository.',
    'existing-file': 'The proposed change would have replaced a file that exists.',
    'unseen-file': 'The proposed change edits a file Lyzard did not read.',
    'too-large': 'The change is too large to make automatically.',
    'file-gone': 'The file is no longer on the branch.',
    'commit-failed': 'The change could not be committed.',
    'ci-finding': 'This finding is in a file that CI or the build runs on its own (workflows, Dockerfiles, build files, lockfiles): those run with the repository\'s secrets, so Lyzard does not change them. A person makes it, following the recommendation.',
    'workflows-permission': 'GitHub refused the workflow change: the Lyzard app needs the **Workflows (write)** permission. An owner of the organization gives it in the app\'s settings and accepts it on the installation; until then, a person applies the change below.',
    'ci-options': 'This finding is in a file that CI or the build runs on its own (workflows, Dockerfiles, build files, lockfiles), which run with the repository\'s secrets, so Lyzard does not change it on its own: pick one of the options and Lyzard writes the change for you to read before anything is committed.',
    'prepared-change': 'Lyzard wrote the change, but it touches files that CI or the build runs on their own, which run with the repository\'s secrets: read the diff and, if it is right, apply it, and Lyzard commits exactly that in a pull request.',
    'change-stale': 'The branch changed since Lyzard prepared this change, so it no longer gives the diff you read: pick the option again for a new one.',
    'change-applied': 'Lyzard committed the change you approved, exactly as you read it.',
    lockfile: 'The fix changes a dependency version, but Lyzard could not update the lockfile to match (another package manager, a private registry, workspaces or dependencies that are not registry versions), and the change alone would break installs: a person makes it.',
  },
  hardening: {
    done: (steps) => `Hardened by Lyzard without the model: ${steps.join('; ')}.`,
    pinned: (actions) => `pinned ${actions.map((action) => `\`${action}\``).join(', ')} to the commit of the tag`,
    permissions: 'added `permissions: contents: read`',
    persist: (count) => `added \`persist-credentials: false\` to ${count === 1 ? 'the checkout' : `${count} checkouts`}`,
    left: (items) => `Left to a person: ${items.join('; ')}.`,
    notTag: (action) => `\`${action}\` is a branch, not a tag: pin it to a commit by hand (some actions read their ref, like a toolchain name)`,
    writes: (signal) => `the permissions, because the workflow looks like it writes (\`${signal}\`): declare only the ones it needs`,
    writesPersist: (signal) => `\`persist-credentials\`, because a later step looks like it uses the checkout's credentials (\`${signal}\`)`,
    declared: 'the permissions, because they are already declared: review them',
    checkoutSet: 'a checkout that already sets `persist-credentials`',
    unparsed: 'part of the workflow Lyzard could not read safely',
    nothing: 'Lyzard found nothing in this workflow it can harden on its own.',
    applyByHand: 'The change, to apply by hand (`git apply`):',
  },
  fixPr: {
    titleAll: (count) => `Fix ${count} findings of Lyzard's report`,
    intro: (branch, sha, login) => `Fixes from Lyzard's report on \`${branch}\` (commit \`${sha}\`), asked for by @${login}.`,
    sections: { fixed: 'Fixed', human: 'Left to a person', 'not-a-problem': 'Not a problem', failed: 'Not changed' },
    commits:
      'Each fix is its own commit, so you can review them one by one. Lyzard wrote this code and the checks already ran on it with the repository\'s secrets: review it as you would a contribution from outside before merging. Lyzard does not merge this pull request: a person does.',
    line: (start, end) => (end > start ? `lines ${start}–${end}` : `line ${start}`),
  },
  lines: (start, end) => (start === end ? `line ${start}` : `lines ${start}–${end}`),
  actionApplyFix: 'Apply this fix',
  actionApplyAll: (count) => `Apply all ${count} suggested fixes in one commit`,
  actionApplyCiFix: 'Apply this CI fix',
  actionWriteCiFix: 'Write this CI fix',
  actionRelease: (repo, tag) => `Release \`${tag}\` of ${repo}: open the version pull request there, merge it when its checks pass, and run this CI again`,
  actionRerun: 'Re-run the failed jobs',
  actionRunning: '⏳ Working on it…',
  actionDone: (sha) => `✅ Applied in ${sha}`,
  actionRerunDone: '✅ Re-run requested',
  actionFailed: (reason) => `⚠️ Could not apply: ${reason}`,
  actionReasons: {
    fork: 'the pull request comes from a fork',
    rerunRefused: 'GitHub refused the re-run',
    commitError: 'unexpected error while committing',
    ciWriteNothing: 'Lyzard pushed nothing: see its reply. Tick it again to retry',
    ciWriteProposed: (pull) => `the fix is in its own pull request, #${pull}: merge it there`,
  },
  appliedFinding: (sha) => `✅ Fixed in ${sha}`,
  checkHeader: { name: 'Check', result: 'Result', details: 'Details' },
  footer: ({ sha, route, input, cached, output, costUsd }) =>
    `Reviewed ${sha}${route ? ` (${route})` : ''} · ${input} input${cached ? ` (${cached} cached)` : ''} / ${output} output tokens · ${formatUsd(costUsd, 'en')}`,
  routeReason: {
    pinned: 'model set by the operator',
    'repo-config': 'set in .lyzard.yml',
    'docs-only': 'auto: docs or config only',
    'small-change': 'auto: small change',
    'standard-change': 'auto: regular change',
    'large-change': 'auto: large change',
    'sensitive-change': 'auto: touches sensitive code',
    'ci-analysis': 'auto: CI analysis',
    'ci-fix': 'auto: CI fix',
    'ci-large': 'auto: many CI failures',
    'chat-question': 'auto: question',
    'chat-question-large': 'auto: question on a large diff',
    'chat-change': 'auto: change request',
    'chat-change-sensitive': 'auto: change to sensitive code',
    'project-small': 'auto: small project',
    'project-review': 'auto: large or sensitive project',
    'project-part': 'auto: one part of the project',
    'project-part-sensitive': 'auto: sensitive part of the project',
    'project-synthesis': 'auto: final report',
  },
  routeAdjustment: {
    learned: 'raised after earlier retries',
    budget: 'lowered, daily budget almost used',
    capped: 'capped by routing.max_tier',
    escalated: 'escalated after a failed check',
  },
  anchored: ({ network, seq, txHash, txUrl, contractId, contractUrl }) =>
    [
      `🔗 State #${seq} recorded on Stellar ${network}`,
      txHash ? `Transaction: ${explorerLink(txHash, txUrl)}` : '',
      contractId ? `Contract: ${explorerLink(contractId, contractUrl)}` : '',
    ]
      .filter(Boolean)
      .join('<br>'),
  stateReset:
    '⚠️ The saved state of this dashboard did not match its on-chain record (it was edited, replayed or copied), so Lyzard discarded it and started over.',
  tips: (mention) => [
    `Ask anything or request a change: \`${mention} why is this lock needed?\`, \`${mention} rename this function\`. Requests for changes are pushed as a new commit.`,
    `\`${mention} review\` reviews the latest commit again. From the web: tick "Review this pull request again" above, add the \`lyzard-review\` label, or press "Review again" on the Lyzard check.`,
    `\`${mention} fix ci\` analyzes the failing CI and pushes a fix when the cause is in the code.`,
    `\`${mention} release dependency\` releases the version of another repository the failing CI needs, when you can write there too: opens the version pull request, merges it once its checks pass and runs the CI again.`,
    `\`${mention} update lockfile\` regenerates package-lock.json after a dependency version change in this pull request, so \`npm ci\` passes again.`,
    `\`${mention} pause\` / \`${mention} resume\` stops or restarts automatic reviews on this pull request.`,
    `\`${mention} apply option 2\` applies one of the ways listed under a finding that needs a person (in its thread, or followed by the finding id here).`,
    'Tick a checkbox above to apply a suggested fix. Add the `lyzard-skip` label to skip a pull request.',
    'Configure Lyzard with a `.lyzard.yml` file and review rules in `.lyzard/rules/*.md`.',
  ],
  summaryHeading: '🦎 Summary by Lyzard',
  walkthrough: 'Walkthrough',
  fileColumn: 'File',
  changeColumn: 'Change',
  checkRunTitle: {
    blocked: (count) => `${count} blocking ${count === 1 ? 'issue' : 'issues'} found`,
    passed: 'No blocking issues',
    skipped: 'Review skipped',
    failed: 'Review could not finish',
  },
  checkRunAction: { label: 'Review again', description: 'Run a new Lyzard review of this commit' },
  actionReviewAgain: '🔁 Review this pull request again',
  release: {
    pullBody: ({ name, from, tag, origin, author }) =>
      `Bumps \`${name}\` from ${from} to ${tag}, which ${origin} needs and is not released yet.\n\n@${author} asked for it there. The version comes from the pending changesets, when the repository uses them. Lyzard merges this once every check passes, unless it carries the hold label or gets another commit; the release workflow of this repository publishes the tag.`,
    opened: (repo, tag, pull) =>
      `🏷️ I opened ${repo}#${pull} to release \`${tag}\`. I merge it when its checks pass, wait for the tag and then get this CI going again.`,
    tagExists: (repo, tag) => `🏷️ \`${tag}\` is already released in ${repo}: getting this CI going again.`,
    alreadyRunning: (repo, tag) => `The release of \`${tag}\` in ${repo} is already in progress.`,
    gone: 'There is no release to make for the latest commit. Say `fix ci` to analyze its CI again.',
    handedOff: (repo, tag, pull, reason) => `🧑 I can't merge ${repo}#${pull} myself: ${reason}. Merge it there; I keep waiting for \`${tag}\` for a day.`,
    stopped: (repo, tag, reason) => `⚠️ I could not release \`${tag}\` in ${repo}: ${reason}.`,
    released: (repo, tag) => `🏷️ ${repo} released \`${tag}\`, but GitHub refused to run this CI again: re-run it by hand.`,
    rerun: (repo, tag) => `🏷️ ${repo} released \`${tag}\`. I ran the failed jobs again.`,
    locked: (repo, tag, sha, url) => `🏷️ ${repo} released \`${tag}\`. I updated bun.lock to it in [${sha}](${url}), which runs the CI again.`,
    privateOrigin: 'a private repository',
    lockByHand: 'I could not update bun.lock safely: run `bun install` and push it, or the install will fail again.',
    reasons: {
      noAccess: 'the person who asked has no write access to that repository',
      changed: 'its default branch is no longer one version bump away from that tag',
      branchExists: (branch) => `the branch \`${branch}\` already exists there. Merge its pull request or delete it, then try again`,
      refused: 'GitHub refused the change',
      closed: (pull) => `pull request #${pull} was closed without merging`,
      notAllowed: 'that repository turned `merge.releases` off',
      badConfig: 'the `.lyzard.yml` of that repository is not valid',
      held: 'it is a draft or carries the hold label',
      moved: 'it is no longer the change I wrote',
      checksFailed: 'its checks failed',
      notMergeable: 'GitHub does not let it merge (a conflict or a required review)',
      noTag: 'the version is merged, but no tag appeared: check the release workflow there',
      timeout: 'its pull request was not ready in time',
      wrongTag: 'the tag exists but holds another version',
      crashed: 'something failed on my side while I was following it',
    },
  },
  replies: {
    paused: '⏸️ Automatic reviews are paused on this pull request. Say `resume` to turn them back on.',
    resumed: '▶️ Automatic reviews are back on for this pull request.',
    reviewQueued: '🔍 On it: reviewing the latest commit.',
    ciQueued: '🧪 On it: analyzing the failing CI.',
    ciWritePicked: (author, title) => `🔧 @${author} asked Lyzard to write the fix for **${title}**.`,
    ciWriteGone: 'That CI failure is no longer in the analysis: the CI ran again since. Tick the fix of the new analysis.',
    noCiFailures: 'There are no failing CI jobs on the latest commit.',
    lockfileNothing: 'No package.json in this pull request changes its dependencies next to a package-lock.json, so there is no lockfile to update.',
    lockfileInSync: 'package-lock.json already matches package.json: nothing to push.',
    lockfileBlocked: (reason) => `I can't regenerate the lockfile: ${reason}. I only do it for npm lockfiles from the public registry, without workspaces, overrides or dependencies from URLs, git or files; run \`npm install\` and push it yourself.`,
    committed: (sha, url) => `Pushed [${sha}](${url}).`,
    commitFailed: (reason) => `⚠️ I could not push the change: ${reason}`,
    editProblem: {
      mismatch: 'the proposed change does not match the current code',
      secret: 'the proposed change contains something that looks like a credential',
      protected: 'it changes files that CI or the build runs on its own (manifests, lockfiles, workflows, build files), and I cannot show it whole for you to approve. Make it by hand',
    },
    changeProposed: (pull, asAuthor) => `🔀 This changes files that CI or the build runs on its own, so it goes in its own pull request${asAuthor ? ', opened in your name' : ''}: #${pull}. Merge it to bring the change here.`,
    pullFailed: (reason) => `⚠️ I could not open the pull request: ${reason}`,
    changePrepared: '📝 Not pushed yet: CI would run this change as soon as its pull request opens, so a person reads it first. The diff is under the finding: tick **Open a pull request with this change** there.',
    changeByHand: '📝 Not pushed: this changes files that CI or the build runs on its own (manifests, lockfiles, workflows, build files), so a person makes it. Here is the change:',
    changePicked: (author, option) => `☑️ ${author} approved the change prepared for option ${option}.`,
    changeStale: 'That change no longer applies: the branch or the picked option changed since I prepared it. Tick the option again for a new one.',
    cannotCommitFork:
      'This pull request comes from a fork, so I cannot push to its branch. Here is the change instead.',
    cannotCommitPermission:
      'Only collaborators with write access can ask me to push changes. Here is the change instead.',
    needsWriteAccess: 'Only collaborators with write access can use this command.',
    optionNotFound: (example) =>
      `I could not tell which option to apply. Reply in the review thread of the finding with \`${example}\`, or comment it here followed by the finding id shown under its options, e.g. \`${example} a1b2c3d4\`.`,
    optionPicked: (author, option, title) => `☑️ ${author} picked option ${option}: **${title}**`,
    optionIgnored: (applied, ignored) =>
      `Only one option per finding is applied: applying option ${applied}, not ${ignored.join(', ')}.`,
    optionAlreadyChosen: (option) =>
      `Option ${option} of this finding was already picked, and only one option per finding is applied. To change what it did, ask for the change in a comment.`,
    error: (detail) => `⚠️ Something went wrong: ${detail}`,
  },
  security: {
    headline: ({ tools, hits, confirmed, dependencies, packages }) =>
      [
        `${tools} ${tools === 1 ? 'tool' : 'tools'}`,
        `${hits} ${hits === 1 ? 'result' : 'results'} on the changes`,
        `${confirmed} confirmed`,
        ...(dependencies > 0 ? [`${dependencies} vulnerable ${dependencies === 1 ? 'dependency' : 'dependencies'}`] : []),
        ...(packages > 0 ? [`${packages} suspicious ${packages === 1 ? 'package' : 'packages'}`] : []),
      ].join(' · '),
    toolStatus: { ok: '✅ Ran', skipped: '➖ Nothing to scan', unavailable: '⚪ Not available', failed: '⚠️ Failed', timeout: '⏱️ Timed out' },
    header: { tool: 'Tool', status: 'Status', results: 'Results' },
    outside: (count) => `${count} more ${count === 1 ? 'result' : 'results'} on code this pull request does not change ${count === 1 ? 'was' : 'were'} left out.`,
    notChecked: (count) =>
      `${count} ${count === 1 ? 'result was' : 'results were'} not checked by the review (informational, or on files it did not read).`,
    detectedBy: 'Detected by',
    vulnerableTitle: (name, version, count) =>
      `${name}@${version} has ${count} known ${count === 1 ? 'vulnerability' : 'vulnerabilities'}`,
    maliciousTitle: (name, version) => `${name}@${version} looks malicious`,
    vulnerableIntro: 'This pull request adds this dependency, or moves it to a version with published advisories:',
    fixedIn: (versions) => `fixed in ${versions}`,
    upgradeHint: 'Move to a fixed version, or explain in the pull request why the vulnerable code cannot be reached.',
    knownMalicious:
      'OSV lists this exact version as a known malicious package. Remove it, and rotate the credentials of every machine that installed it.',
    suspiciousIntro: (rules) => `GuardDog's analysis of the published package rates it as likely malicious (${rules}).`,
    suspiciousHint: 'Read the package source before installing it, and do not run its install scripts until then.',
  },
  autoMerge: {
    merged: (sha, branch) =>
      `🦎 Merged automatically: the review of ${sha} holds nothing back and every check passed.` +
      (branch ? ` Deleted the branch ${branchCode(branch)}.` : ''),
    notMerged: (reason) => `🦎 Auto-merge is on, but I could not merge this pull request: ${reason}`,
    reasons: {
      dirty: 'it has conflicts with its base branch.',
      blocked: 'branch protection rules (required reviews or checks) are not met yet.',
      behind: 'its branch is behind the base branch and has to be updated first.',
      refused: (detail) => `GitHub refused the merge (${detail}).`,
    },
  },
};

const es: Messages = {
  changePull: {
    target: (pull, branch) => `Al mergearlo, el cambio entra en \`${branch}\`, la rama de #${pull}.`,
    sandboxHeading: 'Probado en una copia aislada',
    notRun: 'Este cambio no se ejecutó antes de abrir el pull request y no se actualizó ningún lockfile. Revisá que el CI pase.',
    lockUpdated: (paths) => `Actualizado para que coincida: ${paths}.`,
    lockProblem: {
      unsupported: '⚠️ El lockfile no se actualizó: Lyzard solo lo hace para npm, pnpm y Bun (`bun.lock`). Instalá las dependencias y subilo a esta rama.',
      failed: '⚠️ No se pudo actualizar el lockfile. Instalá las dependencias y subilo a esta rama.',
    },
    installFailed: '⚠️ Ahí no se pudieron instalar las dependencias, así que los chequeos no corrieron. La copia aislada no tiene credenciales: los paquetes privados fallan así. Revisá que el CI pase.',
    checksFailed: 'Algunos chequeos fallaron ahí. No tiene secretos, base de datos ni internet, así que la falla puede venir de eso: comparalo con el CI.',
    noChecks: 'No había chequeos para correr ahí: mirá el CI.',
    incomplete: '⚠️ La ejecución se cortó antes de terminar (por tiempo o memoria).',
    outputOf: (name) => `Salida de ${name}`,
    footer: (author, asAuthor) => (asAuthor ? `Escrito por Lyzard a pedido de ${author}, que lo abrió a través de Lyzard.` : `Abierto por Lyzard a pedido de ${author}. Para que los próximos salgan a tu nombre, iniciá sesión con GitHub en el panel de Lyzard.`),
    notHeld: (pull) => `Lyzard no pudo frenar el merge automático de #${pull}, así que lo cerró`,
  },
  title: '🦎 Lyzard',
  reviewing: '⏳ Revisando los últimos cambios…',
  paused: '⏸️ Las revisiones automáticas están pausadas en este pull request.',
  configError: (detail) => `⚠️ \`.lyzard.yml\` no es válido, uso la configuración por defecto: ${detail}`,
  reviewFailed: (detail) => `⚠️ La revisión no pudo terminar: ${detail}`,
  ciFailed: (detail) => `⚠️ El análisis de CI no pudo terminar: ${detail}`,
  nothingToReview: 'No hay nada para revisar: todos los archivos cambiados están ignorados o son binarios.',
  incrementalNote: (files, sha) =>
    `Revisión incremental: ${files === 1 ? '1 archivo cambió' : `${files} archivos cambiaron`} desde ${sha}; los hallazgos de los demás archivos se mantienen.`,
  carriedForwardNote: (sha) => `Ningún archivo de este pull request cambió desde la revisión de ${sha}; sus hallazgos se mantienen.`,
  severity: { critical: '🔴 Crítico', major: '🟠 Importante', minor: '🟡 Menor', nit: '⚪ Detalle' },
  verdict: {
    approve: '🟢 Se ve bien',
    comment: '🟡 Vale la pena mirarlo',
    request_changes: '🔴 Requiere cambios',
  },
  ciCategory: { code: '🔧 Problema de código', flaky: '🎲 Intermitente', infrastructure: '🏗️ Infraestructura' },
  checkStatus: { pass: '✅ Pasa', fail: '❌ Falla', not_applicable: '➖ N/A' },
  sections: {
    ci: '🧪 Análisis de fallas de CI',
    review: '🔍 Revisión de código',
    security: '🛡️ Análisis de seguridad',
    checks: '✅ Chequeos y automatizaciones',
    tips: '💡 Tips y opciones',
  },
  findingsCount: (count) => (count === 1 ? '1 hallazgo' : `${count} hallazgos`),
  resolvedCount: (count) => `${count} resueltos desde la última revisión`,
  noFindings: 'No encontré problemas en este cambio.',
  checksCount: (passed, failed) => `${passed} pasan · ${failed} fallan`,
  ciCount: (failures, codeIssues) =>
    `${failures} ${failures === 1 ? 'falla' : 'fallas'} · ${codeIssues} causadas por el código`,
  ciOutdated: 'Este análisis corresponde a un commit anterior.',
  rootCause: 'Causa raíz',
  evidence: 'Evidencia',
  suggestedFix: 'Arreglo sugerido',
  showFix: 'Ver el arreglo sugerido',
  fixNewFile: (path) => `Archivo nuevo ${path}`,
  humanOnly: 'Lo tiene que resolver una persona',
  humanOptions: (count) => `${count} ${count === 1 ? 'forma' : 'formas'} de resolverlo`,
  optionCommand: (mention, option, ref) => `${mention} aplicá la opción ${option}${ref ? ` ${ref}` : ''}`,
  askCommand: (mention, where) => `${mention} ¿cómo resuelvo ${where ? `el hallazgo de ${where}` : 'esto'}?`,
  humanOptionsTip: {
    thread: (command) =>
      `☑️ Marcá una y Lyzard la sube como un commit (hace falta permiso de escritura). O respondé en este hilo con \`${command}\` (u otro número).`,
    conversation: (command) =>
      `☑️ Marcá una y Lyzard la sube como un commit (hace falta permiso de escritura). O comentá \`${command}\` (u otro número).`,
    ask: (command) => `💬 ¿No sabés cómo? Comentá \`${command}\` y Lyzard te sugiere formas de resolverlo.`,
  },
  optionLabel: (option) => `Opción ${option}`,
  optionRunning: (option) => `⏳ Aplicando la opción ${option}…`,
  optionApplied: (option, sha) => `✅ Opción ${option} aplicada en ${sha}`,
  optionNotApplied: (option) => `⚠️ La opción ${option} no se subió: mirá la respuesta de Lyzard. Marcá una de nuevo para reintentar.`,
  optionProposed: (option, pull) => `🔀 La opción ${option} está en su propio pull request: #${pull}. Mergealo para traerla acá, o marcá otra opción.`,
  optionPrepared: (option) => `📝 La opción ${option} está lista pero sin subir: el CI la ejecutaría apenas se abra el pull request. Leé el diff primero:`,
  actionApplyChange: '**Abrir un pull request con este cambio**',
  fixInDashboard: 'El arreglo también cambia otros lugares: aplicalo desde el comentario de Lyzard de este pull request.',
  fixProblem: {
    'no-answer': 'Lyzard no respondió por este hallazgo.',
    'no-edits': 'Lyzard lo marcó como arreglado pero no propuso ningún cambio.',
    'did-not-apply': 'El cambio propuesto no se pudo aplicar al código de la rama.',
    'ci-files': 'El arreglo cambia archivos que el CI o el build ejecutan solos (workflows, archivos de build, scripts del paquete o lockfiles): corren con los secretos del repositorio, así que ese cambio lo hace una persona.',
    'outside-repository': 'El cambio propuesto apuntaba fuera del repositorio.',
    'existing-file': 'El cambio propuesto iba a reemplazar un archivo que ya existe.',
    'unseen-file': 'El cambio propuesto edita un archivo que Lyzard no leyó.',
    'too-large': 'El cambio es demasiado grande para hacerlo automáticamente.',
    'file-gone': 'El archivo ya no está en la rama.',
    'commit-failed': 'No se pudo hacer el commit del cambio.',
    'ci-finding': 'Este hallazgo está en un archivo que el CI o el build ejecutan solos (workflows, Dockerfiles, archivos de build, lockfiles): corren con los secretos del repositorio, así que Lyzard no los cambia. Lo hace una persona, siguiendo la recomendación.',
    'workflows-permission': 'GitHub rechazó el cambio del workflow: la app de Lyzard necesita el permiso **Workflows (write)**. Un owner de la organización lo da en la configuración de la app y lo acepta en la instalación; mientras tanto, una persona aplica el cambio de abajo.',
    'ci-options': 'Este hallazgo está en un archivo que el CI o el build ejecutan solos (workflows, Dockerfiles, archivos de build, lockfiles), que corren con los secretos del repositorio, así que Lyzard no lo cambia por su cuenta: elegí una de las opciones y Lyzard escribe el cambio para que lo leas antes de subir nada.',
    'prepared-change': 'Lyzard escribió el cambio, pero toca archivos que el CI o el build ejecutan solos y corren con los secretos del repositorio: leé el diff y, si está bien, aplicalo, y Lyzard sube exactamente eso en un pull request.',
    'change-stale': 'La rama cambió desde que Lyzard preparó este cambio y ya no da el diff que leíste: elegí la opción de nuevo para que lo vuelva a escribir.',
    'change-applied': 'Lyzard subió el cambio que aprobaste, tal como lo leíste.',
    lockfile: 'El arreglo cambia la versión de una dependencia, pero Lyzard no pudo actualizar el lockfile para que coincida (otro gestor de paquetes, un registry privado, workspaces o dependencias que no son versiones del registry), y el cambio solo rompería la instalación: lo hace una persona.',
  },
  hardening: {
    done: (steps) => `Lyzard lo endureció sin el modelo: ${steps.join('; ')}.`,
    pinned: (actions) => `fijó ${actions.map((action) => `\`${action}\``).join(', ')} al commit del tag`,
    permissions: 'agregó `permissions: contents: read`',
    persist: (count) => `agregó \`persist-credentials: false\` ${count === 1 ? 'al checkout' : `a ${count} checkouts`}`,
    left: (items) => `Queda para una persona: ${items.join('; ')}.`,
    notTag: (action) => `\`${action}\` es una rama, no un tag: fijalo a un commit a mano (algunas actions leen su ref, como el nombre de un toolchain)`,
    writes: (signal) => `los permisos, porque el workflow parece escribir (\`${signal}\`): declará solo los que necesita`,
    writesPersist: (signal) => `\`persist-credentials\`, porque un paso posterior parece usar las credenciales del checkout (\`${signal}\`)`,
    declared: 'los permisos, porque ya están declarados: revisalos',
    checkoutSet: 'un checkout que ya define `persist-credentials`',
    unparsed: 'una parte del workflow que Lyzard no pudo leer con seguridad',
    nothing: 'Lyzard no encontró nada en este workflow que pueda endurecer solo.',
    applyByHand: 'El cambio, para aplicar a mano (`git apply`):',
  },
  fixPr: {
    titleAll: (count) => `Arreglar ${count} hallazgos del informe de Lyzard`,
    intro: (branch, sha, login) => `Arreglos del informe de Lyzard sobre \`${branch}\` (commit \`${sha}\`), pedidos por @${login}.`,
    sections: { fixed: 'Arreglados', human: 'Para una persona', 'not-a-problem': 'No son un problema', failed: 'Sin cambios' },
    commits:
      'Cada arreglo es un commit aparte, así podés revisarlos uno por uno. Este código lo escribió Lyzard y los checks ya corrieron sobre él con los secretos del repositorio: revisalo como una contribución de afuera antes de mergear. Lyzard no mergea este pull request: lo hace una persona.',
    line: (start, end) => (end > start ? `líneas ${start}–${end}` : `línea ${start}`),
  },
  lines: (start, end) => (start === end ? `línea ${start}` : `líneas ${start}–${end}`),
  actionApplyFix: 'Aplicar este arreglo',
  actionApplyAll: (count) => `Aplicar los ${count} arreglos sugeridos en un solo commit`,
  actionApplyCiFix: 'Aplicar este arreglo de CI',
  actionWriteCiFix: 'Escribir este arreglo de CI',
  actionRelease: (repo, tag) => `Publicar \`${tag}\` de ${repo}: abrir ahí el pull request de versión, mergearlo cuando pasen sus checks y volver a correr este CI`,
  actionRerun: 'Volver a correr los jobs fallidos',
  actionRunning: '⏳ Trabajando en eso…',
  actionDone: (sha) => `✅ Aplicado en ${sha}`,
  actionRerunDone: '✅ Se pidió volver a correrlos',
  actionFailed: (reason) => `⚠️ No se pudo aplicar: ${reason}`,
  actionReasons: {
    fork: 'el pull request viene de un fork',
    rerunRefused: 'GitHub rechazó volver a correrlos',
    commitError: 'error inesperado al hacer el commit',
    ciWriteNothing: 'Lyzard no subió nada: mirá su respuesta. Marcalo de nuevo para reintentar',
    ciWriteProposed: (pull) => `el arreglo está en su propio pull request, #${pull}: mergealo ahí`,
  },
  appliedFinding: (sha) => `✅ Arreglado en ${sha}`,
  checkHeader: { name: 'Chequeo', result: 'Resultado', details: 'Detalle' },
  footer: ({ sha, route, input, cached, output, costUsd }) =>
    `Revisado ${sha}${route ? ` (${route})` : ''} · ${input} tokens de entrada${cached ? ` (${cached} desde caché)` : ''} / ${output} de salida · ${formatUsd(costUsd, 'es')}`,
  routeReason: {
    pinned: 'modelo fijado por el operador',
    'repo-config': 'fijado en .lyzard.yml',
    'docs-only': 'automático: solo docs o config',
    'small-change': 'automático: cambio chico',
    'standard-change': 'automático: cambio normal',
    'large-change': 'automático: cambio grande',
    'sensitive-change': 'automático: toca código sensible',
    'ci-analysis': 'automático: análisis de CI',
    'ci-fix': 'automático: arreglo de CI',
    'ci-large': 'automático: muchas fallas de CI',
    'chat-question': 'automático: pregunta',
    'chat-question-large': 'automático: pregunta sobre un diff grande',
    'chat-change': 'automático: pedido de cambio',
    'chat-change-sensitive': 'automático: cambio en código sensible',
    'project-small': 'automático: proyecto chico',
    'project-review': 'automático: proyecto grande o sensible',
    'project-part': 'automático: una parte del proyecto',
    'project-part-sensitive': 'automático: parte sensible del proyecto',
    'project-synthesis': 'automático: informe final',
  },
  routeAdjustment: {
    learned: 'subido por reintentos anteriores',
    budget: 'bajado, el presupuesto diario está por agotarse',
    capped: 'limitado por routing.max_tier',
    escalated: 'escalado tras un chequeo fallido',
  },
  anchored: ({ network, seq, txHash, txUrl, contractId, contractUrl }) =>
    [
      `🔗 Estado #${seq} registrado en Stellar ${network}`,
      txHash ? `Transacción: ${explorerLink(txHash, txUrl)}` : '',
      contractId ? `Contrato: ${explorerLink(contractId, contractUrl)}` : '',
    ]
      .filter(Boolean)
      .join('<br>'),
  stateReset:
    '⚠️ El estado guardado de este panel no coincidía con su registro en la blockchain (lo editaron, lo reemplazaron por uno viejo o lo copiaron de otro PR), así que Lyzard lo descartó y empezó de cero.',
  tips: (mention) => [
    `Preguntá o pedí un cambio: \`${mention} ¿por qué hace falta este lock?\`, \`${mention} renombrá esta función\`. Los cambios se suben como un commit nuevo.`,
    `\`${mention} review\` vuelve a revisar el último commit. Desde la web: marcá "Volver a revisar este pull request" arriba, agregá la etiqueta \`lyzard-review\` o tocá "Revisar de nuevo" en el check de Lyzard.`,
    `\`${mention} fix ci\` analiza el CI que falla y sube un arreglo si la causa está en el código.`,
    `\`${mention} release dependency\` publica la versión de otro repositorio que necesita el CI que falla, si también podés escribir ahí: abre el pull request de versión, lo mergea cuando pasan sus checks y vuelve a correr el CI.`,
    `\`${mention} update lockfile\` regenera package-lock.json después de un cambio de versión de una dependencia en este pull request, así \`npm ci\` vuelve a pasar.`,
    `\`${mention} pause\` / \`${mention} resume\` pausa o reactiva las revisiones automáticas en este pull request.`,
    `\`${mention} aplicá la opción 2\` aplica una de las formas listadas bajo un hallazgo que necesita una persona (en su hilo, o seguido del id del hallazgo acá).`,
    'Marcá una casilla de arriba para aplicar un arreglo. Agregá la etiqueta `lyzard-skip` para saltear un pull request.',
    'Configurá Lyzard con un archivo `.lyzard.yml` y reglas de revisión en `.lyzard/rules/*.md`.',
  ],
  summaryHeading: '🦎 Resumen de Lyzard',
  walkthrough: 'Recorrido',
  fileColumn: 'Archivo',
  changeColumn: 'Cambio',
  checkRunTitle: {
    blocked: (count) =>
      `${count} ${count === 1 ? 'problema bloqueante encontrado' : 'problemas bloqueantes encontrados'}`,
    passed: 'Sin problemas bloqueantes',
    skipped: 'Revisión salteada',
    failed: 'La revisión no pudo terminar',
  },
  checkRunAction: { label: 'Revisar de nuevo', description: 'Hacer una nueva revisión de este commit' },
  actionReviewAgain: '🔁 Volver a revisar este pull request',
  release: {
    pullBody: ({ name, from, tag, origin, author }) =>
      `Sube \`${name}\` de ${from} a ${tag}, que ${origin} necesita y todavía no está publicada.\n\nLo pidió @${author} ahí. La versión sale de los changesets pendientes, si el repositorio los usa. Lyzard mergea esto cuando pasen todos los checks, salvo que tenga la etiqueta de espera o reciba otro commit; el tag lo publica el workflow de release de este repositorio.`,
    opened: (repo, tag, pull) =>
      `🏷️ Abrí ${repo}#${pull} para publicar \`${tag}\`. Lo mergeo cuando pasen sus checks, espero el tag y después vuelvo a poner en marcha este CI.`,
    tagExists: (repo, tag) => `🏷️ \`${tag}\` ya está publicada en ${repo}: vuelvo a poner en marcha este CI.`,
    alreadyRunning: (repo, tag) => `La publicación de \`${tag}\` en ${repo} ya está en curso.`,
    gone: 'No hay ninguna versión para publicar en el último commit. Decí `fix ci` para analizar su CI de nuevo.',
    handedOff: (repo, tag, pull, reason) => `🧑 No puedo mergear ${repo}#${pull}: ${reason}. Mergealo ahí; sigo esperando \`${tag}\` durante un día.`,
    stopped: (repo, tag, reason) => `⚠️ No pude publicar \`${tag}\` en ${repo}: ${reason}.`,
    released: (repo, tag) => `🏷️ ${repo} publicó \`${tag}\`, pero GitHub rechazó volver a correr este CI: corrélo a mano.`,
    rerun: (repo, tag) => `🏷️ ${repo} publicó \`${tag}\`. Volví a correr los jobs fallidos.`,
    locked: (repo, tag, sha, url) => `🏷️ ${repo} publicó \`${tag}\`. Actualicé bun.lock en [${sha}](${url}), que vuelve a correr el CI.`,
    privateOrigin: 'un repositorio privado',
    lockByHand: 'No pude actualizar bun.lock de forma segura: corré `bun install` y subilo, o la instalación va a fallar de nuevo.',
    reasons: {
      noAccess: 'quien lo pidió no tiene permiso de escritura en ese repositorio',
      changed: 'su rama principal ya no está a un cambio de versión de ese tag',
      branchExists: (branch) => `la rama \`${branch}\` ya existe ahí. Mergeá su pull request o borrala, y probá de nuevo`,
      refused: 'GitHub rechazó el cambio',
      closed: (pull) => `el pull request #${pull} se cerró sin mergear`,
      notAllowed: 'ese repositorio apagó `merge.releases`',
      badConfig: 'el `.lyzard.yml` de ese repositorio no es válido',
      held: 'es un borrador o tiene la etiqueta de espera',
      moved: 'ya no es el cambio que escribí',
      checksFailed: 'fallaron sus checks',
      notMergeable: 'GitHub no deja mergearlo (un conflicto o una revisión obligatoria)',
      noTag: 'la versión está mergeada, pero no apareció ningún tag: revisá el workflow de release de ahí',
      timeout: 'su pull request no estuvo listo a tiempo',
      wrongTag: 'el tag existe pero tiene otra versión',
      crashed: 'algo falló de mi lado mientras la seguía',
    },
  },
  replies: {
    paused: '⏸️ Pausé las revisiones automáticas en este pull request. Decí `resume` para reactivarlas.',
    resumed: '▶️ Las revisiones automáticas volvieron a estar activas en este pull request.',
    reviewQueued: '🔍 Dale: reviso el último commit.',
    ciQueued: '🧪 Dale: analizo el CI que falla.',
    ciWritePicked: (author, title) => `🔧 @${author} le pidió a Lyzard que escriba el arreglo de **${title}**.`,
    ciWriteGone: 'Esa falla de CI ya no está en el análisis: el CI corrió de nuevo desde entonces. Marcá el arreglo del análisis nuevo.',
    noCiFailures: 'No hay jobs de CI fallando en el último commit.',
    lockfileNothing: 'Ningún package.json de este pull request cambia sus dependencias al lado de un package-lock.json: no hay lockfile para actualizar.',
    lockfileInSync: 'package-lock.json ya coincide con package.json: no hay nada para subir.',
    lockfileBlocked: (reason) => `No puedo regenerar el lockfile: ${reason}. Solo lo hago con lockfiles de npm del registry público, sin workspaces, overrides ni dependencias de URLs, git o archivos; corré \`npm install\` y subilo vos.`,
    committed: (sha, url) => `Subí [${sha}](${url}).`,
    commitFailed: (reason) => `⚠️ No pude subir el cambio: ${reason}`,
    editProblem: {
      mismatch: 'el cambio propuesto no coincide con el código actual',
      secret: 'el cambio propuesto contiene algo que parece una credencial',
      protected: 'cambia archivos que el CI o el build ejecutan solos (manifiestos, lockfiles, workflows, archivos de build) y no puedo mostrarlo entero para que lo apruebes. Hacelo a mano',
    },
    changeProposed: (pull, asAuthor) => `🔀 Esto cambia archivos que el CI o el build ejecutan solos, así que va en su propio pull request${asAuthor ? ', abierto a tu nombre' : ''}: #${pull}. Mergealo para traer el cambio acá.`,
    pullFailed: (reason) => `⚠️ No pude abrir el pull request: ${reason}`,
    changePrepared: '📝 Todavía no lo subí: el CI ejecutaría este cambio apenas se abra su pull request, así que primero lo lee una persona. El diff está debajo del hallazgo: marcá **Abrir un pull request con este cambio** ahí.',
    changeByHand: '📝 No lo subí: cambia archivos que el CI o el build ejecutan solos (manifiestos, lockfiles, workflows, archivos de build), así que lo hace una persona. Este es el cambio:',
    changePicked: (author, option) => `☑️ ${author} aprobó el cambio preparado para la opción ${option}.`,
    changeStale: 'Ese cambio ya no aplica: la rama o la opción elegida cambiaron desde que lo preparé. Marcá la opción de nuevo para tener uno nuevo.',
    cannotCommitFork:
      'Este pull request viene de un fork, así que no puedo subir commits a su rama. Te dejo el cambio acá.',
    cannotCommitPermission:
      'Solo colaboradores con permiso de escritura pueden pedirme que suba cambios. Te dejo el cambio acá.',
    needsWriteAccess: 'Solo quienes tienen permiso de escritura en el repo pueden usar este comando.',
    optionNotFound: (example) =>
      `No pude saber qué opción aplicar. Respondé en el hilo de revisión del hallazgo con \`${example}\`, o comentalo acá seguido del id del hallazgo que aparece debajo de sus opciones, por ejemplo \`${example} a1b2c3d4\`.`,
    optionPicked: (author, option, title) => `☑️ ${author} eligió la opción ${option}: **${title}**`,
    optionIgnored: (applied, ignored) =>
      `Se aplica una sola opción por hallazgo: va la opción ${applied}, no ${ignored.join(', ')}.`,
    optionAlreadyChosen: (option) =>
      `Ya se eligió la opción ${option} de este hallazgo, y se aplica una sola por hallazgo. Para cambiar lo que hizo, pedí el cambio en un comentario.`,
    error: (detail) => `⚠️ Algo salió mal: ${detail}`,
  },
  security: {
    headline: ({ tools, hits, confirmed, dependencies, packages }) =>
      [
        `${tools} ${tools === 1 ? 'herramienta' : 'herramientas'}`,
        `${hits} ${hits === 1 ? 'resultado' : 'resultados'} sobre los cambios`,
        `${confirmed} ${confirmed === 1 ? 'confirmado' : 'confirmados'}`,
        ...(dependencies > 0 ? [`${dependencies} ${dependencies === 1 ? 'dependencia vulnerable' : 'dependencias vulnerables'}`] : []),
        ...(packages > 0 ? [`${packages} ${packages === 1 ? 'paquete sospechoso' : 'paquetes sospechosos'}`] : []),
      ].join(' · '),
    toolStatus: { ok: '✅ Corrió', skipped: '➖ Nada que analizar', unavailable: '⚪ No disponible', failed: '⚠️ Falló', timeout: '⏱️ Se pasó del tiempo' },
    header: { tool: 'Herramienta', status: 'Estado', results: 'Resultados' },
    outside: (count) =>
      `Se dejaron afuera ${count} ${count === 1 ? 'resultado' : 'resultados'} sobre código que este pull request no cambia.`,
    notChecked: (count) =>
      `${count} ${count === 1 ? 'resultado no pasó' : 'resultados no pasaron'} por la revisión (informativos, o en archivos que la revisión no leyó).`,
    detectedBy: 'Detectado por',
    vulnerableTitle: (name, version, count) =>
      `${name}@${version} tiene ${count} ${count === 1 ? 'vulnerabilidad conocida' : 'vulnerabilidades conocidas'}`,
    maliciousTitle: (name, version) => `${name}@${version} parece malicioso`,
    vulnerableIntro: 'Este pull request agrega esta dependencia, o la pasa a una versión con avisos publicados:',
    fixedIn: (versions) => `corregido en ${versions}`,
    upgradeHint: 'Pasala a una versión corregida, o explicá en el pull request por qué no se puede llegar al código vulnerable.',
    knownMalicious:
      'OSV registra esta versión exacta como un paquete malicioso conocido. Sacala, y rotá las credenciales de todas las máquinas que la instalaron.',
    suspiciousIntro: (rules) => `El análisis de GuardDog del paquete publicado lo marca como probablemente malicioso (${rules}).`,
    suspiciousHint: 'Leé el código del paquete antes de instalarlo y no corras sus scripts de instalación hasta entonces.',
  },
  autoMerge: {
    merged: (sha, branch) =>
      `🦎 Mergeado automáticamente: la revisión de ${sha} no deja nada pendiente y todos los checks pasaron.` +
      (branch ? ` Borré la rama ${branchCode(branch)}.` : ''),
    notMerged: (reason) => `🦎 El merge automático está activo, pero no pude mergear este pull request: ${reason}`,
    reasons: {
      dirty: 'tiene conflictos con su rama base.',
      blocked: 'todavía no se cumplen las reglas de protección de la rama (reviews o checks obligatorios).',
      behind: 'su rama está atrás de la rama base y primero hay que actualizarla.',
      refused: (detail) => `GitHub rechazó el merge (${detail}).`,
    },
  },
};

const catalog: Record<Language, Messages> = { en, es };

export function messagesFor(language: Language): Messages {
  return catalog[language];
}

export const SEVERITY_RANK: Record<Severity, number> = { nit: 0, minor: 1, major: 2, critical: 3 };

export function atLeast(severity: Severity, minimum: Severity): boolean {
  return SEVERITY_RANK[severity] >= SEVERITY_RANK[minimum];
}
