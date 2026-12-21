import { fence, redactSecrets, sanitizeModelText } from '@/core/text';
import type { StoredFinding } from '@/dashboard/state';
import type { Octokit, PullRequestInfo } from '@/github/types';
import { type Messages, type Severity, atLeast } from '@/i18n/messages';
import type { Logger } from '@/core/logger';
import { renderHumanNote } from '@/review/human-note';

/** The marker of an inline finding comment; its group is the finding id. */
export const FINDING_MARKER = /<!-- lyzard:finding:([a-f0-9]+) -->/;

export function renderInlineComment(finding: StoredFinding, m: Messages, mention: string): string {
  const parts = [`**${m.severity[finding.severity]} · ${sanitizeModelText(finding.title)}**`, '', sanitizeModelText(finding.explanation)];
  // A GitHub suggestion only covers the commented lines: a fix that also changes other places is
  // applied from the dashboard, never half-applied from here.
  if (finding.fix && (finding.fix.edits ?? []).length > 0) parts.push('', `🔧 ${m.fixInDashboard}`);
  else if (finding.fix) parts.push('', fence(redactSecrets(finding.fix.replacement), 'suggestion'));
  else if (finding.humanOnly) parts.push('', renderHumanNote(finding, m, mention, 'thread'));
  parts.push('', `<sub>🦎 Lyzard</sub>`, `<!-- lyzard:finding:${finding.id} -->`);
  return parts.join('\n');
}

interface ReviewCommentInput {
  path: string;
  line: number;
  side: 'RIGHT';
  start_line?: number;
  start_side?: 'RIGHT';
  body: string;
}

function toComment(finding: StoredFinding, m: Messages, mention: string): ReviewCommentInput {
  return {
    path: finding.path,
    line: finding.endLine,
    side: 'RIGHT',
    ...(finding.startLine !== finding.endLine ? { start_line: finding.startLine, start_side: 'RIGHT' as const } : {}),
    body: renderInlineComment(finding, m, mention),
  };
}

/**
 * Posts the most important new findings as inline review comments (Gitar-style: few, only where they
 * matter) and records the comment ids so later reviews do not post them twice.
 */
export async function postInlineComments(
  octokit: Octokit,
  pr: PullRequestInfo,
  findings: StoredFinding[],
  minSeverity: Severity,
  m: Messages,
  logger: Logger,
  mention: string,
): Promise<StoredFinding[]> {
  const pending = findings.filter(
    (finding) =>
      finding.status === 'open' && finding.inDiff && finding.inlineCommentId === null && atLeast(finding.severity, minSeverity),
  );
  if (pending.length === 0) return findings;

  const posted = new Map<string, number>();
  const { owner, repo, number } = pr.ref;
  try {
    const { data: review } = await octokit.rest.pulls.createReview({
      owner,
      repo,
      pull_number: number,
      commit_id: pr.headSha,
      event: 'COMMENT',
      comments: pending.map((finding) => toComment(finding, m, mention)),
    });
    const { data: comments } = await octokit.rest.pulls.listCommentsForReview({
      owner,
      repo,
      pull_number: number,
      review_id: Number(review.id),
      per_page: 100,
    });
    for (const comment of comments) {
      const id = FINDING_MARKER.exec(comment.body)?.[1];
      if (id) posted.set(id, Number(comment.id));
    }
  } catch (error) {
    // One bad line rejects the whole review; fall back to posting comments one by one.
    logger.warn({ err: error }, 'batched inline review failed, posting comments individually');
    for (const finding of pending) {
      try {
        const comment = toComment(finding, m, mention);
        const { data } = await octokit.rest.pulls.createReviewComment({
          owner,
          repo,
          pull_number: number,
          commit_id: pr.headSha,
          ...comment,
        });
        posted.set(finding.id, Number(data.id));
      } catch (inner) {
        logger.warn({ err: inner, finding: finding.id }, 'inline comment rejected');
      }
    }
  }

  return findings.map((finding) => {
    const commentId = posted.get(finding.id);
    return commentId === undefined ? finding : { ...finding, inlineCommentId: commentId };
  });
}
