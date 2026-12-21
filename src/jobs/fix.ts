import type { AppDeps } from '@/app/deps';
import { routePreferences } from '@/config/repo-config';
import { redactSecrets, sanitizeModelText, truncate } from '@/core/text';
import type { SearchReplaceEdit } from '@/diff/edits';
import {
  type FixPartInput,
  PART_CHARS,
  PART_MAX_FINDINGS,
  type PlannedOutcome,
  applyEdits,
  changeDiff,
  fixablePath,
  orderFindings,
  planParts,
  runFixPart,
  runOptionsPart,
} from '@/fix/engine';
import type { FixOption, FixOutcome, FixOutcomeStatus, ReportFix } from '@/fix/store';
import { CommitError, WorkflowPermissionError, commitChanges } from '@/github/commit';
import { looksBinary } from '@/github/files';
import { loadRepoContext } from '@/github/repo-context';
import { type Octokit, isStatus } from '@/github/types';
import { type Messages, messagesFor } from '@/i18n/messages';
import { reviewJob } from '@/jobs/catalog';
import { projectGraph } from '@/jobs/project';
import { describeLlmError, type Usage } from '@/llm/client';
import { editsToChanges } from '@/fixes/changes';
import { lockfileUpdates } from '@/fixes/npm-lock';
import {
  type HardeningResult,
  codeBlock,
  githubTagResolver,
  hardenWorkflow,
  hardeningFor,
  isWorkflowFile,
  unifiedDiff,
} from '@/fixes/workflow-hardening';
import { type ProjectFinding, sumUsage } from '@/project/engine';
import type { ProjectReport } from '@/project/store';
import { createSensitivityCheck } from '@/routing/signals';

/** Attempts at the final save: a paid fix (and maybe an open pull request) must not be lost to a hiccup. */
const FINAL_SAVE_ATTEMPTS = 3;
const SECTION_ORDER: FixOutcomeStatus[] = ['fixed', 'human', 'not-a-problem', 'failed'];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function failureMessage(error: unknown): string {
  if (isStatus(error, 404)) return 'GitHub could not find the branch or the repository (was it renamed or deleted?)';
  if (isStatus(error, 403)) return 'GitHub refused access to the repository';
  if (isStatus(error, 422)) return 'GitHub refused to create the branch or the pull request';
  if (error instanceof Error && error.name === 'FixError') return error.message;
  return describeLlmError(error);
}

class FixError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FixError';
  }
}

/** Inline code that stays inline whatever the text holds. */
const code = (text: string): string => `\`${text.replace(/[`\r\n]/g, ' ')}\``;

/** Text the model wrote (titles, notes), made safe to post on GitHub. */
const modelText = (text: string): string => sanitizeModelText(text).replace(/\s*\n\s*/g, ' ').trim();
/** The backend keeps notes up to 2000 characters. */
const NOTE_LIMIT = 1990;

/** What Lyzard hardened in a workflow and what it left, as one line for the outcome note. */
function hardeningSummary(m: Messages, result: HardeningResult): string {
  const steps = result.applied.map((step) =>
    step.kind === 'pinned' ? m.hardening.pinned(step.actions) : step.kind === 'permissions' ? m.hardening.permissions : m.hardening.persist(step.count),
  );
  const left = [
    ...new Set(
      result.skipped.map((skip) =>
        skip.kind === 'not-a-tag'
          ? m.hardening.notTag(skip.action)
          : skip.kind === 'writes'
            ? skip.change === 'permissions'
              ? m.hardening.writes(skip.signal)
              : m.hardening.writesPersist(skip.signal)
            : skip.kind === 'permissions-declared'
              ? m.hardening.declared
              : skip.kind === 'checkout-set'
                ? m.hardening.checkoutSet
                : m.hardening.unparsed,
      ),
    ),
  ];
  return [steps.length > 0 ? m.hardening.done(steps) : m.hardening.nothing, left.length > 0 ? m.hardening.left(left) : '']
    .filter(Boolean)
    .join(' ');
}

/** A diff in a code block within `budget` characters, cut at a line with "…" when it does not fit. */
function fittedDiff(diff: string, budget: number): string {
  const lines = diff.split('\n');
  for (let keep = lines.length; keep > 0; keep -= 1) {
    const block = codeBlock(keep === lines.length ? diff : [...lines.slice(0, keep), '…'].join('\n'), 'diff');
    if (block.length <= budget) return block;
  }
  return '';
}

/**
 * A diff as a code block for a note, within `budget`; empty when it quotes a credential (the note is
 * stored and shown) or has a line the dashboard would read as the end of its code block.
 */
function noteDiff(diff: string, budget: number): string {
  const showable = redactSecrets(diff) === diff && !/^\s*```/m.test(diff);
  return showable ? fittedDiff(diff, budget) : '';
}

interface HardenedWorkflow {
  finding: ProjectFinding;
  before: string;
  after: string;
  summary: string;
}

export function fixBranchName(fix: Pick<ReportFix, 'id'>): string {
  return `lyzard/fix-${fix.id.replace(/[^0-9A-Za-z-]/g, '')}`;
}

export function fixCommitMessage(finding: ProjectFinding, report: Pick<ProjectReport, 'id'>): string {
  const title = truncate(redactSecrets(finding.title).replace(/\s+/g, ' ').trim(), 100);
  return `${title}\n\nLyzard report ${report.id}, finding ${finding.id}.`;
}

/** The pull request's description: what was fixed, left to a person or not changed, finding by finding. */
export function fixPullBody(m: Messages, report: ProjectReport, fix: ReportFix, sha: string, findings: Map<string, ProjectFinding>): string {
  const lines = [m.fixPr.intro(report.branch, sha.slice(0, 7), fix.requestedBy)];
  for (const status of SECTION_ORDER) {
    const outcomes = fix.outcomes.filter((outcome) => outcome.status === status);
    if (outcomes.length === 0) continue;
    lines.push('', `### ${m.fixPr.sections[status]} (${outcomes.length})`, '');
    for (const outcome of outcomes) {
      const finding = findings.get(outcome.findingId);
      if (!finding) continue;
      const where = `${code(finding.path)} ${m.fixPr.line(finding.startLine, finding.endLine)}`;
      lines.push(`- ${m.severity[finding.severity]} · **${modelText(finding.title)}** · ${where}`);
      // The first paragraph: a diff to apply by hand stays in the dashboard.
      if (outcome.note) lines.push(`  ${modelText(outcome.note.split('\n\n')[0]!)}`);
    }
  }
  lines.push('', m.fixPr.commits, '', '<sub>🦎 Lyzard</sub>');
  return lines.join('\n');
}

/**
 * Fixes findings of a finished project report: reads the files at the branch head, asks for each
 * finding's edits (in parts for big requests, through the model router), keeps only edits that apply,
 * commits them on a new branch (one commit per finding) and opens a pull request against the report's
 * branch with the hold label, so a person merges it after Lyzard's own review.
 */
export async function runFixJob(octokit: Octokit, deps: AppDeps, installationId: number, fix: ReportFix, report: ProjectReport): Promise<void> {
  const repo = { owner: report.owner, repo: report.repo };
  const log = deps.logger.child({ repo: `${repo.owner}/${repo.repo}`, job: 'fix', fix: fix.id, report: report.id });
  const m = messagesFor(fix.language);
  const outcomes = new Map<string, FixOutcome>();
  const ordered = (): FixOutcome[] => fix.findingIds.flatMap((id) => (outcomes.has(id) ? [outcomes.get(id)!] : []));
  const record = (planned: PlannedOutcome): void => {
    const base = planned.problem ? m.fixProblem[planned.problem] : truncate(modelText(planned.note), 600);
    const note = [base, planned.detail ?? ''].filter(Boolean).join('\n\n');
    const human = planned.status === 'human';
    // Model text, made safe like a note; the dashboard shows it as inline Markdown.
    const options = (human ? (planned.options ?? []) : []).flatMap((option): FixOption[] => {
      const title = truncate(modelText(option.title), 200);
      return title ? [{ title, detail: truncate(modelText(option.detail), 800) }] : [];
    });
    outcomes.set(planned.findingId, {
      findingId: planned.findingId,
      status: planned.status,
      note: note.length > NOTE_LIMIT ? truncate(note, NOTE_LIMIT) : note,
      ...(options.length > 0 ? { options } : {}),
      ...(human && planned.change ? { change: planned.change } : {}),
    });
  };

  // Progress saves go one after another and are not awaited; the final one is, and is retried.
  let saving: Promise<void> = Promise.resolve();
  const update = (changes: Partial<ReportFix>): void => {
    Object.assign(fix, changes);
    const snapshot = structuredClone(fix);
    saving = saving.then(() => deps.fixes.save(snapshot)).catch((error: unknown) => log.warn({ err: error }, 'could not save the fix'));
  };
  const finish = async (changes: Partial<ReportFix>): Promise<void> => {
    Object.assign(fix, changes, { outcomes: ordered(), progress: null, finishedAt: new Date().toISOString() });
    await saving;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await deps.fixes.save(structuredClone(fix));
        return;
      } catch (error) {
        if (attempt >= FINAL_SAVE_ATTEMPTS) throw error;
        log.warn({ err: error, attempt }, 'could not save the finished fix; retrying');
        await sleep(2000 * attempt);
      }
    }
  };

  try {
    update({ status: 'running', error: null });
    const result = report.result;
    if (report.status !== 'done' || !result) throw new FixError('The report is not finished.');
    const earlier = await octokit.rest.pulls.list({ ...repo, head: `${repo.owner}:${fixBranchName(fix)}`, state: 'all', per_page: 1 });
    const openedBefore = earlier.data[0];
    if (openedBefore) {
      for (const outcome of fix.outcomes) outcomes.set(outcome.findingId, outcome);
      if (openedBefore.state === 'open') {
        const { data: earlierInfo } = await octokit.rest.repos.get(repo);
        const earlierContext = await loadRepoContext(octokit, repo, earlierInfo.default_branch);
        await octokit.rest.issues.addLabels({ ...repo, issue_number: openedBefore.number, labels: [earlierContext.config.merge.hold_label] });
        await deps.jobs.enqueue(reviewJob(installationId, { ...repo, number: openedBefore.number }));
      }
      await finish({ status: 'done', pull: { number: openedBefore.number, url: openedBefore.html_url, branch: fixBranchName(fix) } });
      return;
    }
    const { data: info } = await octokit.rest.repos.get(repo);
    const { data: branch } = await octokit.rest.repos.getBranch({ ...repo, branch: report.branch });
    const headSha = branch.commit.sha;
    const context = await loadRepoContext(octokit, repo, info.default_branch);
    const { data: tree } = await octokit.rest.git.getTree({ ...repo, tree_sha: headSha, recursive: 'true' });
    if (tree.truncated) throw new FixError('The repository is too large for Lyzard to list all of its files.');
    const blobs = new Map(tree.tree.flatMap((entry) => (entry.type === 'blob' && entry.path && entry.sha ? [[entry.path, { sha: entry.sha, size: entry.size ?? 0 }] as const] : [])));
    const existing = new Set(blobs.keys());

    const wanted = new Set(fix.findingIds);
    const byId = new Map(result.findings.map((finding) => [finding.id, finding]));
    const findings = orderFindings(result.findings.filter((finding) => wanted.has(finding.id)));
    const present = findings.filter((finding) => {
      if (existing.has(finding.path)) return true;
      record({ findingId: finding.id, status: 'failed', note: '', problem: 'file-gone' });
      return false;
    });

    const graph = await projectGraph(octokit, deps, repo, headSha, context.config, log);
    const loaded = new Map<string, string | null>();
    const read = async (path: string): Promise<string | null> => {
      if (loaded.has(path)) return loaded.get(path)!;
      let text = graph?.loaded.contents.get(path) ?? null;
      const blob = blobs.get(path);
      if (text === null && blob) {
        const { data } = await octokit.rest.git.getBlob({ ...repo, file_sha: blob.sha });
        text = Buffer.from(data.content, data.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
      }
      const usable = text !== null && !looksBinary(text) ? text : null;
      loaded.set(path, usable);
      return usable;
    };
    const related = (path: string): string[] => (graph ? [...graph.loaded.graph.dependencies(path), ...graph.loaded.graph.dependents(path)] : []);
    const sensitive = createSensitivityCheck(context.config.routing.sensitive_paths);
    const scope = `${repo.owner}/${repo.repo}`.toLowerCase();
    const usages: Usage[] = [];
    const changes: Array<{ finding: ProjectFinding; edits: SearchReplaceEdit[]; diff?: string }> = [];
    // A pick made on the finding's outcome (one finding): an option to carry out, or a prepared change.
    const choice = fix.scope === 'finding' ? (fix.choice ?? null) : null;
    const chosen = choice?.kind === 'option' ? choice : null;

    if (choice?.kind === 'apply') {
      // No model: the edits a person read as a diff, committed only if they still give that diff.
      for (const finding of present) {
        const before = new Map<string, string>();
        let unreadable = false;
        for (const path of new Set(choice.edits.map((edit) => edit.path))) {
          if (!existing.has(path)) continue;
          const text = await read(path);
          if (text === null) unreadable = true;
          else before.set(path, text);
        }
        const after = unreadable ? null : applyEdits(choice.edits, before);
        if (!after || changeDiff(before, after) !== choice.diff) {
          record({ findingId: finding.id, status: 'failed', note: '', problem: 'change-stale' });
          continue;
        }
        changes.push({ finding, edits: choice.edits, diff: choice.diff });
        record({ findingId: finding.id, status: 'fixed', note: '', problem: 'change-applied' });
      }
    }

    // Findings in files CI or the build runs on their own never go to the model for a fix (they run
    // with the repository's secrets): a workflow gets the hardening its finding asks for, made by code
    // and checked by parsing it; the others get options to pick from. A picked option does go to the
    // model, and a change it writes to those files is kept for a person to read and apply.
    const resolveTag = githubTagResolver(octokit);
    const workflowTexts = new Map<string, string>();
    const hardened: HardenedWorkflow[] = [];
    const forModel: ProjectFinding[] = [];
    const forOptions: Array<{ finding: ProjectFinding; planned: PlannedOutcome }> = [];
    for (const finding of choice?.kind === 'apply' ? [] : present) {
      if (chosen || fixablePath(finding.path)) {
        forModel.push(finding);
        continue;
      }
      const wanted = isWorkflowFile(finding.path) ? hardeningFor([finding.title, finding.explanation, finding.recommendation].join('\n')) : null;
      if (!wanted) {
        forOptions.push({ finding, planned: { findingId: finding.id, status: 'human', note: '', problem: 'ci-finding' } });
        continue;
      }
      const before = workflowTexts.get(finding.path) ?? (await read(finding.path));
      if (before === null) {
        record({ findingId: finding.id, status: 'failed', note: '', problem: 'unseen-file' });
        continue;
      }
      let result: HardeningResult;
      try {
        result = await hardenWorkflow(before, wanted, resolveTag);
      } catch (error) {
        log.warn({ err: error, finding: finding.id }, 'could not harden a workflow');
        forOptions.push({ finding, planned: { findingId: finding.id, status: 'human', note: '', problem: 'ci-finding' } });
        continue;
      }
      const summary = hardeningSummary(m, result);
      if (result.content === before) {
        forOptions.push({ finding, planned: { findingId: finding.id, status: 'human', note: '', detail: summary } });
        continue;
      }
      workflowTexts.set(finding.path, result.content);
      record({ findingId: finding.id, status: 'fixed', note: '', detail: summary });
      hardened.push({ finding, before, after: result.content, summary });
    }

    // Options for the findings left to a person: the model proposes, and writes nothing.
    for (let start = 0; start < forOptions.length; start += PART_MAX_FINDINGS) {
      const batch = forOptions.slice(start, start + PART_MAX_FINDINGS);
      const shown = new Map<string, string>();
      let chars = 0;
      for (const { finding } of batch) {
        const text = shown.has(finding.path) ? null : await read(finding.path);
        if (text === null || chars + text.length > PART_CHARS) continue;
        shown.set(finding.path, text);
        chars += text.length;
      }
      let offered = new Map<string, FixOption[]>();
      try {
        const input: FixPartInput = {
          repository: `${repo.owner}/${repo.repo}`,
          branch: report.branch,
          headSha,
          reviewedSha: report.sha,
          findings: batch.map((item) => item.finding),
          files: shown,
          tree: [...existing],
          rules: context.rules,
          docs: context.docs,
          language: fix.language,
        };
        const { result: run, usage } = await deps.router.run(
          scope,
          { task: 'chat', changeRequest: false, writesCode: false, files: shown.size, codeFiles: shown.size, changedLines: 0, sensitiveFiles: 0, contextChars: chars },
          routePreferences(context.config, 'chat'),
          { attempt: (route) => runOptionsPart(deps.llm, input, route), usageOf: (answer) => answer.usage, check: () => null },
        );
        usages.push(usage);
        offered = run.options;
      } catch (error) {
        log.warn({ err: error }, 'could not get options for findings left to a person');
      }
      for (const { planned } of batch) {
        const options = offered.get(planned.findingId) ?? [];
        record({ ...planned, ...(options.length > 0 ? { options, problem: planned.problem === 'ci-finding' ? 'ci-options' : planned.problem } : {}) });
      }
    }
    update({ outcomes: ordered(), ...(usages.length > 0 ? { usage: sumUsage(usages) } : {}) });

    const { parts, tooLarge } = planParts(forModel, (path) => blobs.get(path)?.size ?? 0, related);
    tooLarge.forEach((finding) => record({ findingId: finding.id, status: 'failed', note: '', problem: 'too-large' }));
    update({ outcomes: ordered() });

    let working = new Map<string, string>();
    for (const [index, part] of parts.entries()) {
      update({ progress: { part: index + 1, parts: parts.length } });
      const shown = new Map<string, string>();
      for (const path of part.paths) {
        const text = working.get(path) ?? (await read(path));
        if (text !== null) shown.set(path, text);
      }
      const readable = part.findings.filter((finding) => {
        if (shown.has(finding.path)) return true;
        record({ findingId: finding.id, status: 'failed', note: '', problem: 'unseen-file' });
        return false;
      });
      if (readable.length === 0) continue;
      for (const [path, text] of shown) if (!working.has(path)) working.set(path, text);
      const input: FixPartInput = {
        repository: `${repo.owner}/${repo.repo}`,
        branch: report.branch,
        headSha,
        reviewedSha: report.sha,
        findings: readable,
        files: shown,
        tree: [...existing],
        rules: context.rules,
        docs: context.docs,
        language: fix.language,
        chosen: chosen ? { findingId: readable[0]!.id, title: chosen.title, detail: chosen.detail } : null,
      };
      const before = working;
      // The shown files as the branch head has them: prepared changes are built against these.
      const head = new Map<string, string>();
      for (const path of shown.keys()) {
        const text = await read(path);
        if (text !== null) head.set(path, text);
      }
      const { result: run, usage } = await deps.router.run(
        scope,
        {
          task: 'chat',
          changeRequest: true,
          writesCode: true,
          files: shown.size,
          codeFiles: shown.size,
          changedLines: 0,
          sensitiveFiles: [...shown.keys()].filter(sensitive).length,
          contextChars: [...shown.values()].reduce((total, text) => total + text.length, 0),
        },
        routePreferences(context.config, 'chat'),
        {
          attempt: (choice) => runFixPart(deps.llm, input, existing, before, choice, head),
          usageOf: (answer) => answer.usage,
          check: (answer) => (answer.invalid > 0 ? `${answer.invalid} fix(es) did not apply to the code` : null),
        },
      );
      usages.push(usage);
      working = run.working;
      run.outcomes.forEach(record);
      changes.push(...run.changes);
      update({ usage: sumUsage(usages), outcomes: ordered() });
    }

    if (changes.length === 0 && hardened.length === 0) {
      log.info({ outcomes: fix.outcomes.length }, 'nothing to commit');
      await finish({ status: 'done', pull: null });
      return;
    }

    const branchName = fixBranchName(fix);
    await octokit.rest.git.createRef({ ...repo, ref: `refs/heads/${branchName}`, sha: headSha });
    let committed = 0;
    // What the fix branch holds once earlier commits land, for the files a lockfile depends on.
    const onBranch = new Map<string, string>();
    const contentAt = async (path: string): Promise<string | null> => onBranch.get(path) ?? (existing.has(path) ? await read(path) : null);
    for (const { finding, edits, diff } of changes) {
      const fileChanges = editsToChanges(edits);
      // A dependency version change goes out with its lockfile, or not at all: alone it breaks installs.
      const locks = await lockfileUpdates(fileChanges, contentAt);
      if (locks.problem) {
        log.info({ finding: finding.id, problem: locks.problem }, 'dependency change without a matching lockfile');
        record({ findingId: finding.id, status: 'human', note: '', problem: 'lockfile' });
        continue;
      }
      try {
        const committing = [...fileChanges, ...locks.changes];
        await commitChanges(octokit, repo, branchName, committing, fixCommitMessage(finding, report));
        committed += 1;
        for (const change of committing) {
          if (!change.path.endsWith('package.json') && !change.path.endsWith('package-lock.json')) continue;
          const applied = change.transform(await contentAt(change.path));
          if (applied.ok) onBranch.set(change.path, applied.content);
        }
      } catch (error) {
        if (!(error instanceof CommitError)) throw error;
        log.warn({ err: error, finding: finding.id }, 'could not commit a fix');
        // An applied change to a workflow, refused for the missing permission: a person applies it.
        if (error instanceof WorkflowPermissionError && diff) record({ findingId: finding.id, status: 'human', note: '', problem: 'workflows-permission', detail: noteDiff(diff, NOTE_LIMIT - m.fixProblem['workflows-permission'].length - 2), change: { diff, edits } });
        else record({ findingId: finding.id, status: 'failed', note: '', problem: 'commit-failed' });
      }
    }
    for (const item of hardened) {
      const change = { path: item.finding.path, transform: () => ({ ok: true as const, content: item.after }) };
      try {
        await commitChanges(octokit, repo, branchName, [change], fixCommitMessage(item.finding, report));
        committed += 1;
      } catch (error) {
        if (!(error instanceof CommitError)) throw error;
        log.warn({ err: error, finding: item.finding.id }, 'could not commit a workflow hardening');
        if (!(error instanceof WorkflowPermissionError)) {
          record({ findingId: item.finding.id, status: 'failed', note: '', problem: 'commit-failed' });
          continue;
        }
        // Without the permission, the change is still made: a person applies it.
        const head = `${item.summary}\n\n${m.hardening.applyByHand}\n\n`;
        const diff = unifiedDiff(item.finding.path, item.before, item.after);
        const block = diff ? noteDiff(diff, NOTE_LIMIT - m.fixProblem['workflows-permission'].length - 2 - head.length) : '';
        record({ findingId: item.finding.id, status: 'human', note: '', problem: 'workflows-permission', detail: block ? `${head}${block}` : item.summary });
      }
    }
    if (committed === 0) {
      await octokit.rest.git.deleteRef({ ...repo, ref: `heads/${branchName}` }).catch(() => undefined);
      await finish({ status: 'done', pull: null });
      return;
    }

    fix.outcomes = ordered();
    const single = fix.scope === 'finding' ? byId.get(fix.findingIds[0]!) : undefined;
    const title = single ? truncate(modelText(single.title), 120) : m.fixPr.titleAll(committed);
    const { data: pull } = await octokit.rest.pulls.create({
      ...repo,
      head: branchName,
      base: report.branch,
      title,
      body: fixPullBody(m, report, fix, report.sha ?? headSha, byId),
    });
    const held = await octokit.rest.issues.addLabels({ ...repo, issue_number: pull.number, labels: [context.config.merge.hold_label] }).then(
      () => true,
      (error: unknown) => {
        log.warn({ err: error }, 'could not add the hold label');
        return false;
      },
    );
    if (!held) {
      await octokit.rest.pulls.update({ ...repo, pull_number: pull.number, state: 'closed' }).catch(() => undefined);
      throw new FixError(`Lyzard could not hold pull request #${pull.number} from auto-merge, so it closed it. The branch ${branchName} still has the commits.`);
    }
    await deps.jobs.enqueue(reviewJob(installationId, { ...repo, number: pull.number }));
    log.info({ pull: pull.number, fixed: committed, costUsd: fix.usage?.costUsd ?? 0 }, 'fix pull request opened');
    await finish({ status: 'done', pull: { number: pull.number, url: pull.html_url, branch: branchName } });
  } catch (error) {
    log.error({ err: error }, 'fix failed');
    await finish({ status: 'failed', error: failureMessage(error) });
  }
}
