import { type PrJobContext, dashboardContext, renderOptions, repositoryScope } from '@/app/deps';
import { type ChatInput, type ChatThread, runChat } from '@/chat/engine';
import { type Command, parseCommand } from '@/chat/commands';
import { routePreferences } from '@/config/repo-config';
import { fence, redactSecrets, sanitizeModelText, truncate } from '@/core/text';
import type { SearchReplaceEdit } from '@/diff/edits';
import { loadDashboard, saveDashboard } from '@/dashboard/store';
import { editsToChanges } from '@/fixes/changes';
import { CommitError, commitChanges } from '@/github/commit';
import { getFileText, looksBinary } from '@/github/files';
import { hasWriteAccess } from '@/github/permissions';
import { loadRepoContext } from '@/github/repo-context';
import { type PullRequestInfo, fetchPullRequest } from '@/github/types';
import { type Messages, messagesFor } from '@/i18n/messages';
import { describeLlmError } from '@/llm/client';
import { prepareDiffContext } from '@/review/context';
import { analyzeCiFailures } from '@/jobs/ci';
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

async function answer(context: PrJobContext, mention: Mention, info: PullRequestInfo, writer: boolean, m: Messages): Promise<void> {
  const { octokit, pr, deps } = context;
  const { config } = await loadRepoContext(octokit, pr, info.defaultBranch);
  const files = await collectSourceFiles(octokit, info, config);
  const diff = prepareDiffContext(files, CHAT_DIFF_BUDGET);

  const extraFiles = new Map<string, string>();
  if (mention.path && !diff.contents.has(mention.path)) {
    const content = await getFileText(octokit, pr, mention.path, info.headSha);
    if (content !== null && !looksBinary(content) && content.length <= 150_000) extraFiles.set(mention.path, content);
  }
  const dashboard = await loadDashboard(dashboardContext(context));
  const canCommit = writer && info.sameRepo;

  const input: ChatInput = {
    title: info.title,
    description: info.body,
    diff,
    extraFiles,
    thread: await loadThread(context, mention),
    findings: dashboard.state.review?.findings ?? [],
    request: { author: mention.author, text: mention.request },
    canCommit,
    language: config.language,
  };
  const stats = diffStats(files, createSensitivityCheck(config.routing.sensitive_paths));
  const changeRequest = looksLikeChangeRequest(mention.request);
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
      check: (chat) => (chat.editsValid ? null : 'the proposed edits do not match the current code'),
    },
  );

  const parts = [sanitizeModelText(result.reply)];
  if (!result.editsValid) parts.push(m.replies.commitFailed('the proposed change does not match the current code'));
  if (result.edits.length > 0 && canCommit) {
    try {
      const commit = await commitChanges(
        octokit,
        pr,
        info.headRef,
        editsToChanges(result.edits),
        `${redactSecrets(result.commitMessage ?? 'Apply change requested in review').slice(0, 72)}\n\nRequested by ${mention.author}, applied by Lyzard.`,
      );
      parts.push(m.replies.committed(commit.sha.slice(0, 7), commit.url));
    } catch (error) {
      parts.push(m.replies.commitFailed(error instanceof CommitError ? error.message : 'unexpected error'));
      if (!(error instanceof CommitError)) deps.logger.error({ err: error }, 'chat commit failed');
    }
  } else if (result.edits.length > 0) {
    parts.push(info.sameRepo ? m.replies.cannotCommitPermission : m.replies.cannotCommitFork, editsAsMarkdown(result.edits));
  }
  await reply(context, mention, parts.join('\n\n'));
}

async function setPaused(context: PrJobContext, info: PullRequestInfo, paused: boolean): Promise<void> {
  const { config } = await loadRepoContext(context.octokit, context.pr, info.defaultBranch);
  const dashboard = dashboardContext(context);
  const handle = await loadDashboard(dashboard);
  handle.state.paused = paused;
  await saveDashboard(dashboard, handle, renderOptions(context, config, info.headSha));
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
      case 'ask':
        await answer(context, mention, info, writer, m);
        return;
    }
  } catch (error) {
    log.error({ err: error }, 'mention failed');
    await reply(context, mention, m.replies.error(describeLlmError(error))).catch(() => undefined);
  }
}
