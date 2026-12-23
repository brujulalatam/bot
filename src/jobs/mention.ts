import { type PrJobContext, dashboardContext, renderOptions, repositoryScope } from '@/app/deps';
import { chatContextFiles } from '@/chat/context';
import { type ChatInput, type ChatThread, runChat } from '@/chat/engine';
import { type Command, parseCommand } from '@/chat/commands';
import { type RepoConfig, createPathFilter, routePreferences } from '@/config/repo-config';
import { fence, redactSecrets, sanitizeModelText, truncate } from '@/core/text';
import type { SearchReplaceEdit } from '@/diff/edits';
import { actionId } from '@/dashboard/actions';
import type { CiGroupState, HumanOption, StoredFinding } from '@/dashboard/state';
import { pathsInLog } from '@/ci/collect';
import { loadDashboard, saveDashboard } from '@/dashboard/store';
import type { PreparedChange } from '@/fix/store';
import { editsToChanges } from '@/fixes/changes';
import { isManifest, syncLockfiles } from '@/fixes/npm-lock';
import { loadCodeGraph } from '@/github/code-graph';
import { CommitError, commitChanges } from '@/github/commit';
import { getFileText, getLargeFileText, listPrFiles, looksBinary } from '@/github/files';
import { hasWriteAccess } from '@/github/permissions';
import { loadRepoContext } from '@/github/repo-context';
import { type PullRequestInfo, fetchPullRequest } from '@/github/types';
import { type Messages, messagesFor } from '@/i18n/messages';
import { describeLlmError } from '@/llm/client';
import { prepareDiffContext } from '@/review/context';
import { blockingChoice, canAwaitApproval, changeDigest } from '@/review/human-note';
import { FINDING_MARKER, renderInlineComment } from '@/review/inline';
import { type ChangePull, StaleChangeError, openChangePull } from '@/jobs/change-pull';
import { analyzeCiFailures } from '@/jobs/ci';
import { startRelease } from '@/jobs/release';
import { collectSourceFiles, reviewPullRequest } from '@/jobs/review';
import { createSensitivityCheck, diffStats, looksLikeChangeRequest } from '@/routing/signals';

export interface Mention {
  /** Where the comment lives: the PR conversation or an inline review thread. */
  kind: 'issue' | 'review';
  commentId: number;
  author: string;
  /** The request with the mention removed. */
  request: string;
  /** Inline comments only. */
  path?: string;
  line?: number | null;
  diffHunk?: string;
  inReplyTo?: number | null;
  /**
   * A person ticked an option's checkbox in one of Lyzard's comments (`commentId`) instead of writing the
   * command; `request` is the command it stands for.
   */
  source?: 'checkbox';
  /** With a ticked option: other options of the same finding ticked in the same edit, which are not applied. */
  ignoredOptions?: number[];
}

const CHAT_DIFF_BUDGET = 250_000;

function editsAsMarkdown(edits: SearchReplaceEdit[]): string {
  return edits
    .map((edit) => {
      const removed = edit.find === '' ? [] : edit.find.split('\n').map((line) => `-${line}`);
      const added = edit.replace.split('\n').map((line) => `+${line}`);
      return `\`${edit.path}\`\n\n${fence(redactSecrets([...removed, ...added].join('\n')), 'diff')}`;
    })
    .join('\n\n');
}

async function reply(context: PrJobContext, mention: Mention, body: string): Promise<void> {
  const { octokit, pr } = context;
  if (mention.kind === 'review') {
    await octokit.rest.pulls.createReplyForReviewComment({
      owner: pr.owner,
      repo: pr.repo,
      pull_number: pr.number,
      comment_id: mention.inReplyTo ?? mention.commentId,
      body,
    });
    return;
  }
  // A ticked checkbox has no comment to quote: the reply opens with the option picked.
  if (mention.source === 'checkbox') {
    await octokit.rest.issues.createComment({ owner: pr.owner, repo: pr.repo, issue_number: pr.number, body });
    return;
  }
  // The quote is someone else's text: it must not carry Lyzard's markers or ping anyone.
  const quote = sanitizeModelText(truncate(mention.request.split('\n')[0] ?? '', 140, '…'));
  await octokit.rest.issues.createComment({
    owner: pr.owner,
    repo: pr.repo,
    issue_number: pr.number,
    body: `> ${quote}\n\n${body}`,
  });
}

async function react(context: PrJobContext, mention: Mention): Promise<void> {
  // The ticked box is in Lyzard's own comment, which shows the option being applied instead.
  if (mention.source === 'checkbox') return;
  const { octokit, pr } = context;
  const params = { owner: pr.owner, repo: pr.repo, comment_id: mention.commentId, content: 'eyes' as const };
  try {
    if (mention.kind === 'review') await octokit.rest.reactions.createForPullRequestReviewComment(params);
    else await octokit.rest.reactions.createForIssueComment(params);
  } catch {
    // Reactions are cosmetic.
  }
}

async function loadThread(context: PrJobContext, mention: Mention): Promise<ChatThread | null> {
  if (mention.kind !== 'review' || !mention.path) return null;
  const rootId = mention.inReplyTo ?? mention.commentId;
  const comments = await context.octokit.paginate(context.octokit.rest.pulls.listReviewComments, {
    owner: context.pr.owner,
    repo: context.pr.repo,
    pull_number: context.pr.number,
    per_page: 100,
  });
  const thread = comments
    .filter((comment) => comment.id === rootId || comment.in_reply_to_id === rootId)
    .filter((comment) => comment.id !== mention.commentId)
    .map((comment) => ({ author: comment.user?.login ?? 'unknown', body: comment.body }));
  return { path: mention.path, line: mention.line ?? null, diffHunk: mention.diffHunk ?? '', comments: thread };
}

/** A request Lyzard builds for the person (an option they picked): its text, the file it is about, and lines that open the reply. */
interface BuiltRequest {
  text: string;
  path: string;
  preface?: string[];
  /** Called as soon as the commit exists, before the reply is posted. */
  onPushed?: (sha: string) => void;
  /** Title of the pull request a change to protected files goes to; the request's first line by default. */
  title?: string;
  /** Called when that pull request is open. */
  onProposed?: (pull: ChangePull) => void;
  /** Keeps a change to protected files a person must read first. Without it, the reply only shows the change. */
  onPrepared?: (change: PreparedChange) => void;
}

/**
 * Files outside the diff the request needs (the ones it names, the definitions the focus file uses),
 * from the code graph. Best effort: without a graph the request only sees the diff and its thread.
 */
async function neededFiles(
  context: PrJobContext,
  info: PullRequestInfo,
  config: RepoConfig,
  focus: string[],
  text: string,
  shown: Set<string>,
): Promise<Map<string, string>> {
  if (!config.graph.enabled) return new Map();
  try {
    const keep = createPathFilter(config);
    const loaded = await loadCodeGraph(context.octokit, context.pr, info.headSha, context.deps.symbols, {
      maxFiles: config.graph.max_files,
      ignore: (path) => !keep(path),
    });
    if (!loaded) return new Map();
    const read = async (path: string): Promise<string | null> => {
      const content = await loaded.read(path);
      return content !== null && !looksBinary(content) ? content : null;
    };
    return await chatContextFiles(loaded.graph, focus, text, shown, read);
  } catch (error) {
    context.deps.logger.warn({ err: error }, 'could not load the files a request needs');
    return new Map();
  }
}

async function answer(
  context: PrJobContext,
  mention: Mention,
  info: PullRequestInfo,
  writer: boolean,
  m: Messages,
  built?: BuiltRequest,
): Promise<string | null> {
  const { octokit, pr, deps } = context;
  const { config } = await loadRepoContext(octokit, pr, info.defaultBranch);
  const files = await collectSourceFiles(octokit, info, config);
  const diff = prepareDiffContext(files, CHAT_DIFF_BUDGET);

  const extraFiles = new Map<string, string>();
  const path = built?.path ?? mention.path;
  if (path && !diff.contents.has(path)) {
    const content = await getFileText(octokit, pr, path, info.headSha);
    if (content !== null && !looksBinary(content) && content.length <= 150_000) extraFiles.set(path, content);
  }
  const shown = new Set([...diff.contents.keys(), ...extraFiles.keys()]);
  const needed = await neededFiles(context, info, config, path ? [path] : [], built?.text ?? mention.request, shown);
  for (const [file, content] of needed) extraFiles.set(file, content);
  const dashboard = await loadDashboard(dashboardContext(context));
  const canCommit = writer && info.sameRepo;

  const input: ChatInput = {
    title: info.title,
    description: info.body,
    diff,
    extraFiles,
    thread: await loadThread(context, mention),
    findings: dashboard.state.review?.findings ?? [],
    request: { author: mention.author, text: built?.text ?? mention.request },
    canCommit,
    language: config.language,
  };
  const stats = diffStats(files, createSensitivityCheck(config.routing.sensitive_paths));
  // A picked option is a change by definition, whatever its words.
  const changeRequest = built !== undefined || looksLikeChangeRequest(mention.request);
  const { result } = await deps.router.run(
    repositoryScope(context),
    {
      task: 'chat',
      files: stats.files,
      codeFiles: stats.codeFiles,
      changedLines: stats.changedLines,
      sensitiveFiles: stats.sensitiveFiles,
      contextChars: diff.text.length + [...extraFiles.values()].reduce((sum, text) => sum + text.length, 0),
      writesCode: canCommit && changeRequest,
      changeRequest,
    },
    routePreferences(config, 'chat'),
    {
      attempt: (choice) => runChat(deps.llm, input, choice),
      usageOf: (chat) => chat.usage,
      // A stronger model cannot make a protected file pushable: only the other problems are worth a retry.
      check: (chat) => (chat.problem === null || chat.problem === 'protected' ? null : `the proposed edits cannot be used: ${chat.problem}`),
    },
  );

  const parts = [...(built?.preface ?? []), sanitizeModelText(result.reply)];
  let pushed: string | null = null;
  const { prepared } = result;
  if (prepared && canCommit && !result.readFirst) {
    try {
      const pull = await openChangePull(context, info, config, m, {
        change: prepared,
        author: mention.author,
        title: built?.title ?? result.commitMessage ?? mention.request,
        summary: sanitizeModelText(result.reply),
      });
      built?.onProposed?.(pull);
      parts.push(m.replies.changeProposed(pull.number, pull.asAuthor));
    } catch (error) {
      if (!(error instanceof CommitError) && !(error instanceof StaleChangeError)) deps.logger.error({ err: error }, 'could not open the pull request of a change');
      parts.push(error instanceof StaleChangeError ? m.replies.changeStale : m.replies.pullFailed(error instanceof CommitError ? error.message : 'unexpected error'), fence(prepared.diff, 'diff'));
    }
  } else if (prepared && canCommit && built?.onPrepared && canAwaitApproval(prepared)) {
    built.onPrepared(prepared);
    parts.push(m.replies.changePrepared);
  } else if (prepared) parts.push(m.replies.changeByHand, fence(prepared.diff, 'diff'));
  else if (result.problem) parts.push(m.replies.commitFailed(m.replies.editProblem[result.problem]));
  if (result.edits.length > 0 && canCommit) {
    try {
      const commit = await commitChanges(
        octokit,
        pr,
        info.headRef,
        editsToChanges(result.edits),
        `${redactSecrets(result.commitMessage ?? 'Apply change requested in review').slice(0, 72)}\n\nRequested by ${mention.author}, applied by Lyzard.`,
      );
      pushed = commit.sha;
      built?.onPushed?.(commit.sha);
      parts.push(m.replies.committed(commit.sha.slice(0, 7), commit.url));
    } catch (error) {
      parts.push(m.replies.commitFailed(error instanceof CommitError ? error.message : 'unexpected error'));
      if (!(error instanceof CommitError)) deps.logger.error({ err: error }, 'chat commit failed');
    }
  } else if (result.edits.length > 0) {
    parts.push(info.sameRepo ? m.replies.cannotCommitPermission : m.replies.cannotCommitFork, editsAsMarkdown(result.edits));
  }
  await reply(context, mention, parts.join('\n\n'));
  return pushed;
}

/**
 * The finding an `apply option` command points at, among those that list options: by id (or a unique prefix of
 * it) when the command names one; otherwise the finding of the review thread it was posted in; otherwise the
 * only open one, if there is a single one.
 */
export function findOptionFinding(
  findings: StoredFinding[],
  where: { ref?: string; threadRootId?: number | null },
): StoredFinding | null {
  const withOptions = findings.filter((finding) => (finding.humanOptions ?? []).length > 0);
  if (where.ref) {
    const matches = withOptions.filter((finding) => finding.id.startsWith(where.ref!));
    return matches.length === 1 ? matches[0]! : null;
  }
  if (where.threadRootId !== undefined && where.threadRootId !== null) {
    return withOptions.find((finding) => finding.inlineCommentId === where.threadRootId) ?? null;
  }
  const open = withOptions.filter((finding) => finding.status === 'open');
  return open.length === 1 ? open[0]! : null;
}

/** The finding id in the marker of a review thread's first comment (a thread the state lost track of). */
async function threadFindingId(context: PrJobContext, commentId: number): Promise<string | null> {
  try {
    const { data } = await context.octokit.rest.pulls.getReviewComment({ owner: context.pr.owner, repo: context.pr.repo, comment_id: commentId });
    // Only Lyzard's own comments carry a marker that counts.
    if (data.user?.type !== 'Bot') return null;
    return FINDING_MARKER.exec(data.body)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** What the person asked for, spelled out for the chat: the finding and the option they picked. */
export function optionRequest(finding: StoredFinding, number: number, option: HumanOption): string {
  return [
    `Apply option ${number} of the review finding below and push it as a commit. Change only what this option needs.`,
    '',
    `Finding ${finding.id}: ${finding.title}`,
    `Where: ${finding.path}, lines ${finding.startLine}-${finding.endLine}`,
    `Problem: ${finding.explanation}`,
    `Why it needed a person: ${finding.humanOnly ?? ''}`,
    `Chosen option ${number}: ${option.title}${option.detail ? `. ${option.detail}` : ''}`,
  ].join('\n');
}

/** Puts a finding's review comment in step with its state (a picked option shows checked). Cosmetic: never fails the job. */
async function refreshInlineComment(context: PrJobContext, commentId: number | null, finding: StoredFinding, m: Messages): Promise<void> {
  if (commentId === null) return;
  const { octokit, pr, deps } = context;
  try {
    await octokit.rest.pulls.updateReviewComment({
      owner: pr.owner,
      repo: pr.repo,
      comment_id: commentId,
      body: renderInlineComment(finding, m, deps.mention),
    });
  } catch (error) {
    deps.logger.warn({ err: error, finding: finding.id }, 'could not update the review comment of the finding');
  }
}

/**
 * Applies the option a person picked, by command or by ticking its checkbox. Only one option of a finding is
 * applied: while one runs or once one was pushed, picking another only gets an explanation. The pick is kept in
 * the state, so the dashboard and the finding's review comment show it checked, then pushed or not.
 */
async function applyOption(
  context: PrJobContext,
  mention: Mention,
  info: PullRequestInfo,
  writer: boolean,
  m: Messages,
  command: { option: number; ref?: string },
): Promise<void> {
  const dashboard = dashboardContext(context);
  const handle = await loadDashboard(dashboard);
  const findings = handle.state.review?.findings ?? [];
  const threadRootId = mention.kind === 'review' ? (mention.inReplyTo ?? mention.commentId) : null;
  let found = findOptionFinding(findings, { ...(command.ref ? { ref: command.ref } : {}), threadRootId });
  if (!found && !command.ref && threadRootId !== null) {
    const id = await threadFindingId(context, threadRootId);
    if (id) found = findings.find((candidate) => candidate.id === id && (candidate.humanOptions ?? []).length > 0) ?? null;
  }
  const option = found?.humanOptions?.[command.option - 1];
  if (!found || !option) {
    await reply(context, mention, m.replies.optionNotFound(m.optionCommand(context.deps.mention, command.option)));
    return;
  }
  const finding = found;

  const { config } = await loadRepoContext(context.octokit, context.pr, info.defaultBranch);
  const render = renderOptions(context, config, info.headSha);
  // The review comment whose box was ticked, when the state lost track of the finding's thread.
  const inlineId = finding.inlineCommentId ?? (mention.source === 'checkbox' && mention.kind === 'review' ? mention.commentId : null);
  const show = async (): Promise<void> => {
    await saveDashboard(dashboard, handle, render);
    await refreshInlineComment(context, inlineId, finding, m);
  };

  const blocking = blockingChoice(finding);
  if (blocking) {
    await reply(context, mention, m.replies.optionAlreadyChosen(blocking.option));
    // GitHub already shows the new box ticked: put the comments back as the state has them.
    if (mention.source === 'checkbox') await show();
    return;
  }

  const chosen = { option: command.option, by: mention.author, state: 'running' as const, sha: null, at: new Date().toISOString() };
  finding.chosenOption = chosen;
  try {
    await show();
  } catch (error) {
    // Nothing ran yet: take the pick back so a retry or a new pick is not refused.
    delete finding.chosenOption;
    try {
      await show();
    } catch (undoError) {
      context.deps.logger.warn({ err: undoError, finding: finding.id }, 'could not undo the running pick');
    }
    throw error;
  }
  const preface: string[] = [];
  if (mention.source === 'checkbox') {
    preface.push(m.replies.optionPicked(mention.author, command.option, sanitizeModelText(option.title).replace(/\s+/g, ' ').trim()));
  }
  if (mention.ignoredOptions && mention.ignoredOptions.length > 0) preface.push(m.replies.optionIgnored(command.option, mention.ignoredOptions));
  const outcome: { sha: string | null; change: PreparedChange | null; pull: ChangePull | null } = { sha: null, change: null, pull: null };
  try {
    await answer(context, mention, info, writer, m, {
      text: optionRequest(finding, command.option, option),
      path: finding.path,
      title: option.title,
      preface,
      onProposed: (pull) => {
        outcome.pull = pull;
      },
      onPushed: (sha) => {
        outcome.sha = sha;
      },
      onPrepared: (change) => {
        outcome.change = change;
      },
    });
  } finally {
    // A pick that pushed nothing here (no change, an error, a change in another pull request or left to read) lets them pick again.
    const pushed = outcome.sha;
    if (outcome.pull) finding.chosenOption = { ...chosen, state: 'proposed', pull: { number: outcome.pull.number, url: outcome.pull.url } };
    else if (outcome.change) finding.chosenOption = { ...chosen, state: 'prepared', change: outcome.change };
    else finding.chosenOption = { ...chosen, state: pushed ? 'applied' : 'failed', sha: pushed };
    if (pushed) {
      finding.status = 'applied';
      finding.appliedSha = pushed;
    }
    try {
      await show();
    } catch (error) {
      context.deps.logger.error({ err: error, finding: finding.id }, 'could not record the outcome of the picked option');
    }
  }
}

/**
 * Opens the pull request of the change prepared for a picked option, after a person read its diff: no model
 * runs, and the edits must still give that exact diff on the branch head.
 */
async function applyPreparedChange(
  context: PrJobContext,
  mention: Mention,
  info: PullRequestInfo,
  m: Messages,
  command: { findingId: string; digest: string },
): Promise<void> {
  const { octokit, pr } = context;
  const dashboard = dashboardContext(context);
  const handle = await loadDashboard(dashboard);
  const { config } = await loadRepoContext(octokit, pr, info.defaultBranch);
  const render = renderOptions(context, config, info.headSha);
  const finding = handle.state.review?.findings.find((candidate) => candidate.id === command.findingId);
  const inlineId = finding?.inlineCommentId ?? (mention.source === 'checkbox' && mention.kind === 'review' ? mention.commentId : null);
  const show = async (): Promise<void> => {
    await saveDashboard(dashboard, handle, render);
    if (finding) await refreshInlineComment(context, inlineId, finding, m);
  };

  const chosen = finding?.chosenOption;
  const change = chosen?.state === 'prepared' ? chosen.change : undefined;
  if (!finding || !chosen || !change || changeDigest(change) !== command.digest) {
    await reply(context, mention, m.replies.changeStale);
    // GitHub already shows the box ticked: put the comments back as the state has them.
    if (mention.source === 'checkbox') await show();
    return;
  }
  if (!info.sameRepo) {
    await reply(context, mention, m.replies.cannotCommitFork);
    return;
  }

  const base = { option: chosen.option, by: mention.author, sha: null, at: new Date().toISOString() };
  finding.chosenOption = { ...base, state: 'running' };
  try {
    await show();
    const option = finding.humanOptions?.[chosen.option - 1];
    const pull = await openChangePull(context, info, config, m, {
      change,
      author: mention.author,
      title: option?.title ?? finding.title,
      summary: sanitizeModelText([finding.title, option?.detail ?? ''].filter(Boolean).join('\n\n')),
    });
    finding.chosenOption = { ...base, state: 'proposed', pull: { number: pull.number, url: pull.url } };
    await reply(context, mention, `${m.replies.changePicked(mention.author, chosen.option)}\n\n${m.replies.changeProposed(pull.number, pull.asAuthor)}`);
  } catch (error) {
    if (error instanceof StaleChangeError) await reply(context, mention, m.replies.changeStale);
    else if (error instanceof CommitError) await reply(context, mention, m.replies.pullFailed(error.message));
    else throw error;
  } finally {
    if (finding.chosenOption.state === 'running') finding.chosenOption = { ...base, state: 'failed' };
    try {
      await show();
    } catch (error) {
      context.deps.logger.error({ err: error, finding: finding.id }, 'could not record the outcome of an applied change');
    }
  }
}

/** The request for a CI failure the analysis explained but gave no edits for: its cause and suggested fix. */
export function ciWriteRequest(group: CiGroupState): string {
  return [
    'Fix the CI failure below and push it as a commit. Change only what the fix needs; when it is in a test, keep what the test checks.',
    '',
    `Failure: ${group.title}`,
    `Failing checks: ${group.jobs.join(', ')}`,
    `Root cause: ${group.rootCause}`,
    `Suggested fix: ${group.suggestedFix}`,
    group.evidence.trim() !== '' ? `Evidence from the log:\n${group.evidence}` : '',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

/**
 * Writes the fix a CI analysis suggested for a code-caused failure it gave no edits for, as a chat
 * request (so it reads the files the failure names and pushes like one). The checkbox shows running,
 * then done with the commit, or failed so it can be ticked again.
 */
async function writeCiFix(context: PrJobContext, mention: Mention, info: PullRequestInfo, writer: boolean, m: Messages, groupId: string): Promise<void> {
  const dashboard = dashboardContext(context);
  const { config } = await loadRepoContext(context.octokit, context.pr, info.defaultBranch);
  const render = renderOptions(context, config, info.headSha);
  const handle = await loadDashboard(dashboard);
  const group = handle.state.ci?.groups.find((candidate) => candidate.id === groupId && candidate.category === 'code');
  if (!group) {
    await reply(context, mention, m.replies.ciWriteGone);
    return;
  }
  const id = actionId({ kind: 'ci-write', groupId });
  handle.state.actions[id] = { state: 'running', message: '', commitSha: null };
  await saveDashboard(dashboard, handle, render);
  const named = pathsInLog([group.evidence, group.rootCause, group.suggestedFix].join('\n'), context.pr.repo);
  const outcome: { sha: string | null; pull: number | null } = { sha: null, pull: null };
  try {
    await answer(context, mention, info, writer, m, {
      text: ciWriteRequest(group),
      path: named[0] ?? '',
      title: group.title,
      onProposed: (pull) => {
        outcome.pull = pull.number;
      },
      preface: mention.source === 'checkbox' ? [m.replies.ciWritePicked(mention.author, sanitizeModelText(group.title).replace(/\s+/g, ' ').trim())] : [],
      onPushed: (sha) => {
        outcome.sha = sha;
      },
    });
  } finally {
    try {
      const latest = await loadDashboard(dashboard);
      latest.state.actions[id] = outcome.sha
        ? { state: 'done', message: '', commitSha: outcome.sha }
        : { state: 'failed', message: outcome.pull ? m.actionReasons.ciWriteProposed(outcome.pull) : m.actionReasons.ciWriteNothing, commitSha: null };
      await saveDashboard(dashboard, latest, render);
    } catch (error) {
      context.deps.logger.error({ err: error, group: groupId }, 'could not record the outcome of a CI fix');
    }
  }
}

async function setPaused(context: PrJobContext, info: PullRequestInfo, paused: boolean): Promise<void> {
  const { config } = await loadRepoContext(context.octokit, context.pr, info.defaultBranch);
  const dashboard = dashboardContext(context);
  const handle = await loadDashboard(dashboard);
  handle.state.paused = paused;
  await saveDashboard(dashboard, handle, renderOptions(context, config, info.headSha));
}

/** `update lockfile`: regenerates the package-lock.json next to each package.json the pull request changes. */
async function updateLockfile(context: PrJobContext, mention: Mention, info: PullRequestInfo, m: Messages): Promise<void> {
  const { octokit, pr } = context;
  if (!info.sameRepo) {
    await reply(context, mention, m.replies.cannotCommitFork);
    return;
  }
  const manifests = (await listPrFiles(octokit, pr)).filter((file) => file.status !== 'removed' && isManifest(file.path)).map((file) => file.path);
  const sync = await syncLockfiles(manifests, (path) => getLargeFileText(octokit, pr, path, info.headSha));
  if (sync.problem) {
    await reply(context, mention, m.replies.lockfileBlocked(sanitizeModelText(sync.problem)));
    return;
  }
  if (sync.checked === 0) {
    await reply(context, mention, m.replies.lockfileNothing);
    return;
  }
  if (sync.changes.length === 0) {
    await reply(context, mention, m.replies.lockfileInSync);
    return;
  }
  try {
    const commit = await commitChanges(octokit, pr, info.headRef, sync.changes, `Update package-lock.json\n\nRequested by ${mention.author}, applied by Lyzard.`);
    await reply(context, mention, m.replies.committed(commit.sha.slice(0, 7), commit.url));
  } catch (error) {
    if (!(error instanceof CommitError)) throw error;
    await reply(context, mention, m.replies.commitFailed(error.message));
  }
}

export async function handleMention(context: PrJobContext, mention: Mention): Promise<void> {
  const { octokit, pr, deps } = context;
  const log = deps.logger.child({ pr: `${pr.owner}/${pr.repo}#${pr.number}`, job: 'mention', author: mention.author });
  const info = await fetchPullRequest(octokit, pr);
  const { config } = await loadRepoContext(octokit, pr, info.defaultBranch);
  if (!config.chat.enabled) return;

  const writer = await hasWriteAccess(octokit, pr, mention.author);
  if (config.chat.allow === 'write' && !writer) {
    log.info('ignored a mention from a user without write access');
    return;
  }
  const m = messagesFor(config.language);
  await react(context, mention);

  const command: Command = parseCommand(mention.request);
  // Commands that change the pull request's state or spend the budget always need write access,
  // even when `chat.allow: anyone` lets everybody ask questions.
  if (command.kind !== 'help' && command.kind !== 'ask' && !writer) {
    await reply(context, mention, m.replies.needsWriteAccess).catch(() => undefined);
    return;
  }
  try {
    switch (command.kind) {
      case 'help':
        await reply(context, mention, m.tips(deps.mention).map((tip) => `- ${tip}`).join('\n'));
        return;
      case 'pause':
        await setPaused(context, info, true);
        await reply(context, mention, m.replies.paused);
        return;
      case 'resume':
        await setPaused(context, info, false);
        await reply(context, mention, m.replies.resumed);
        return;
      case 'review':
        await reply(context, mention, m.replies.reviewQueued);
        await reviewPullRequest(context, 'manual');
        return;
      case 'fix-ci': {
        await reply(context, mention, m.replies.ciQueued);
        const outcome = await analyzeCiFailures(context, { force: true, applyFix: writer });
        if (outcome === 'no-failures') await reply(context, mention, m.replies.noCiFailures);
        return;
      }
      case 'option':
        await applyOption(context, mention, info, writer, m, command);
        return;
      case 'apply-change':
        await applyPreparedChange(context, mention, info, m, command);
        return;
      case 'ci-write':
        await writeCiFix(context, mention, info, writer, m, command.groupId);
        return;
      case 'release':
        await reply(context, mention, await startRelease(context, info, command.groupId, mention.author, m));
        return;
      case 'lockfile':
        await updateLockfile(context, mention, info, m);
        return;
      case 'ask':
        await answer(context, mention, info, writer, m);
        return;
    }
  } catch (error) {
    log.error({ err: error }, 'mention failed');
    await reply(context, mention, m.replies.error(describeLlmError(error))).catch(() => undefined);
  }
}
