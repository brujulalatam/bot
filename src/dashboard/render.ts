import { actionId, checkbox } from '@/dashboard/actions';
import type { CiGroupState, DashboardState, StoredFinding } from '@/dashboard/state';
import { escapeTableCell, fence, formatTokens, redactSecrets, sanitizeModelText, shortSha } from '@/core/text';
import { type Language, type Messages, SEVERITY_RANK, messagesFor } from '@/i18n/messages';
import type { Usage } from '@/llm/client';
import { renderHumanNote } from '@/review/human-note';

export const DASHBOARD_MARKER = '<!-- lyzard:dashboard -->';

/** Where the dashboard state is recorded on chain. */
export interface AnchorInfo {
  network: string;
  seq: number;
  /** The transaction that recorded this state (only right after a write). */
  txHash?: string | null;
  txUrl: string | null;
  /** Address of the contract that holds the record. */
  contractId?: string | null;
  contractUrl?: string | null;
}

export interface RenderOptions {
  language: Language;
  /** How people address the bot, e.g. "@lyzard". */
  mention: string;
  headSha: string | null;
  anchor?: AnchorInfo | null;
}

function routeLabel(usage: Usage, m: Messages): string | null {
  if (!usage.route) return null;
  const adjustments = usage.route.adjustments.map((adjustment) => m.routeAdjustment[adjustment]);
  return [m.routeReason[usage.route.reason], ...adjustments].join(', ');
}

function actionLine(state: DashboardState, id: string, label: string, m: Messages): string {
  const status = state.actions[id];
  if (!status) return checkbox(id, label);
  if (status.state === 'running') return `- ${m.actionRunning}`;
  if (status.state === 'failed') return `- ${m.actionFailed(sanitizeModelText(status.message))}`;
  return `- ${status.commitSha ? m.actionDone(shortSha(status.commitSha)) : m.actionRerunDone}`;
}

/** Like `actionLine`, for actions that say to tick them again: a failed one keeps its box under the reason. */
function retryLine(state: DashboardState, id: string, label: string, m: Messages): string {
  const line = actionLine(state, id, label, m);
  return state.actions[id]?.state === 'failed' ? `${line}\n${checkbox(id, label)}` : line;
}

function fixDiff(original: string, replacement: string): string {
  const removed = original === '' ? [] : original.split('\n').map((line) => `-${line}`);
  const added = replacement === '' ? [] : replacement.split('\n').map((line) => `+${line}`);
  return [...removed, ...added].join('\n');
}

function details(summary: string, body: string, open = false): string {
  return [`<details${open ? ' open' : ''}>`, `<summary>${summary}</summary>`, '', body, '', '</details>'].join('\n');
}

export function sortFindings(findings: StoredFinding[]): StoredFinding[] {
  return [...findings].sort(
    (a, b) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      a.path.localeCompare(b.path) ||
      a.startLine - b.startLine,
  );
}

function renderFinding(finding: StoredFinding, state: DashboardState, m: Messages, mention: string): string {
  const parts = [
    `#### ${m.severity[finding.severity]} · ${sanitizeModelText(finding.title)}`,
    `\`${finding.path}\` · ${m.lines(finding.startLine, finding.endLine)} · _${finding.category}_`,
    '',
    sanitizeModelText(finding.explanation),
  ];
  if (finding.sources && finding.sources.length > 0) {
    const tools = finding.sources.map((source) => `${codeSpan(source.tool)} ${codeSpan(source.rule)}`).join(', ');
    parts.push('', `<sub>${m.security.detectedBy}: ${tools}</sub>`);
  }
  if (finding.humanOnly && finding.chosenOption) {
    // A picked option shows where it was picked, checked, with how applying it went.
    parts.push('', renderHumanNote(finding, m, mention, 'conversation'));
  } else if (finding.status === 'applied' && finding.appliedSha) {
    parts.push('', m.appliedFinding(shortSha(finding.appliedSha)));
  } else if (finding.fix) {
    const diffs: string[] = [];
    if (finding.fix.original !== finding.fix.replacement) {
      diffs.push(fence(redactSecrets(fixDiff(finding.fix.original, finding.fix.replacement)), 'diff'));
    }
    for (const edit of finding.fix.edits ?? []) {
      const where = edit.find === '' ? m.fixNewFile(codeSpan(edit.path)) : codeSpan(edit.path);
      diffs.push(`${where}\n\n${fence(redactSecrets(fixDiff(edit.find, edit.replace)), 'diff')}`);
    }
    const body = [sanitizeModelText(finding.fix.description), ...diffs].filter((part) => part !== '').join('\n\n');
    parts.push('', details(m.showFix, body), '', actionLine(state, actionId({ kind: 'fix', findingId: finding.id }), m.actionApplyFix, m));
  } else if (finding.humanOnly) {
    parts.push('', renderHumanNote(finding, m, mention, 'conversation'));
  }
  return parts.join('\n');
}

function renderCiGroup(group: CiGroupState, state: DashboardState, m: Messages): string {
  const jobs = group.jobs.map((job) => `\`${job.replace(/`/g, "'")}\``).join(', ');
  const parts = [
    `#### ${m.ciCategory[group.category]} · ${sanitizeModelText(group.title)}`,
    jobs,
    '',
    `**${m.rootCause}:** ${sanitizeModelText(group.rootCause)}`,
  ];
  if (group.evidence.trim() !== '') {
    parts.push('', details(m.evidence, fence(redactSecrets(group.evidence), 'text')));
  }
  if (group.suggestedFix.trim() !== '') parts.push('', `**${m.suggestedFix}:** ${sanitizeModelText(group.suggestedFix)}`);
  const actions: string[] = [];
  if (group.release) {
    // Releasing the version is the fix: a rewritten pin would only hide that it is missing.
    const { owner, repo, from, tag } = group.release;
    actions.push(retryLine(state, actionId({ kind: 'ci-release', groupId: group.id }), m.actionRelease(`${owner}/${repo}`, from, tag), m));
  } else if (group.category === 'code' && group.edits.length > 0) {
    actions.push(actionLine(state, actionId({ kind: 'ci-fix', groupId: group.id }), m.actionApplyCiFix, m));
  } else if (group.category === 'code' && group.suggestedFix.trim() !== '') {
    actions.push(retryLine(state, actionId({ kind: 'ci-write', groupId: group.id }), m.actionWriteCiFix, m));
  }
  if (group.category !== 'code' && group.runIds.length > 0) {
    actions.push(actionLine(state, actionId({ kind: 'ci-rerun', groupId: group.id }), m.actionRerun, m));
  }
  if (actions.length > 0) parts.push('', ...actions);
  return parts.join('\n');
}

function renderCiSection(state: DashboardState, options: RenderOptions, m: Messages): string | null {
  const ci = state.ci;
  if (!ci || (ci.groups.length === 0 && !ci.error)) return null;
  const failures = ci.groups.reduce((total, group) => total + group.jobs.length, 0);
  const codeIssues = ci.groups.filter((group) => group.category === 'code').length;
  const body: string[] = [];
  if (options.headSha && ci.sha !== options.headSha) body.push(`> ${m.ciOutdated}`, '');
  if (ci.error) body.push(m.ciFailed(sanitizeModelText(ci.error)), '');
  body.push(ci.groups.map((group) => renderCiGroup(group, state, m)).join('\n\n---\n\n'));
  return details(`<b>${m.sections.ci}</b> · ${m.ciCount(failures, codeIssues)}`, body.join('\n').trim(), true);
}

function renderReviewSection(state: DashboardState, options: RenderOptions, m: Messages): string | null {
  const review = state.review;
  if (!review) return null;
  const open = review.findings.filter((finding) => finding.status === 'open');
  const headline = [m.verdict[review.verdict], m.findingsCount(open.length)];
  if (review.resolvedSinceLast > 0) headline.push(m.resolvedCount(review.resolvedSinceLast));

  const body: string[] = [];
  if (review.error) body.push(m.reviewFailed(sanitizeModelText(review.error)));
  if (review.note) body.push(sanitizeModelText(review.note));
  if (review.summary) body.push(sanitizeModelText(review.summary));
  const findings = sortFindings(review.findings);
  if (findings.length === 0 && !review.error) body.push(m.noFindings);
  else body.push(findings.map((finding) => renderFinding(finding, state, m, options.mention)).join('\n\n---\n\n'));

  const fixable = open.filter((finding) => finding.fix !== null);
  if (fixable.length >= 2) {
    body.push(actionLine(state, actionId({ kind: 'fix-all' }), m.actionApplyAll(fixable.length), m));
  }
  return details(`<b>${m.sections.review}</b> · ${headline.join(' · ')}`, body.join('\n\n'), true);
}

/** Inline code from tool output: no backticks or line breaks of its own. */
function codeSpan(text: string): string {
  return `\`${text.replace(/[`\r\n]/g, ' ').slice(0, 80)}\``;
}

function renderSecuritySection(state: DashboardState, m: Messages): string | null {
  const security = state.review?.security;
  if (!security) return null;
  // GitHub's own sources are simply off on most repositories: only show them when they answered.
  const listed = security.tools.filter((tool) => tool.status !== 'skipped' && !(tool.status === 'unavailable' && tool.id.startsWith('github-')));
  if (listed.length === 0) return null;
  const ran = security.tools.filter((tool) => tool.status === 'ok').length;
  const headline = m.security.headline({
    tools: ran,
    hits: security.hits,
    confirmed: security.confirmed,
    dependencies: security.advisories,
    packages: security.packages,
  });
  const rows = listed.map((tool) => {
    const results = tool.detail ? `${tool.results} · ${sanitizeModelText(tool.detail)}` : String(tool.results);
    return `| ${escapeTableCell(tool.name)} | ${m.security.toolStatus[tool.status]} | ${escapeTableCell(results)} |`;
  });
  const body = [[`| ${m.security.header.tool} | ${m.security.header.status} | ${m.security.header.results} |`, '|---|---|---|', ...rows].join('\n')];
  const notChecked = security.hits - security.shown;
  if (notChecked > 0) body.push(m.security.notChecked(notChecked));
  if (security.outside > 0) body.push(m.security.outside(security.outside));
  return details(`<b>${m.sections.security}</b> · ${headline}`, body.join('\n\n'));
}

function renderChecksSection(state: DashboardState, m: Messages): string | null {
  const checks = state.review?.checks ?? [];
  if (checks.length === 0) return null;
  const passed = checks.filter((check) => check.status === 'pass').length;
  const failed = checks.filter((check) => check.status === 'fail').length;
  const rows = checks.map(
    (check) =>
      `| ${escapeTableCell(check.name)} | ${m.checkStatus[check.status]} | ${escapeTableCell(sanitizeModelText(check.details))} |`,
  );
  const table = [`| ${m.checkHeader.name} | ${m.checkHeader.result} | ${m.checkHeader.details} |`, '|---|---|---|', ...rows].join('\n');
  return details(`<b>${m.sections.checks}</b> · ${m.checksCount(passed, failed)}`, table, failed > 0);
}

export function renderDashboardBody(state: DashboardState, options: RenderOptions): string {
  const m = messagesFor(options.language);
  const blocks: string[] = [DASHBOARD_MARKER, `### ${m.title}`];

  const status: string[] = [];
  if (state.stateReset) status.push(m.stateReset);
  if (state.paused) status.push(m.paused);
  if (state.reviewingSha) status.push(m.reviewing);
  if (state.configError) status.push(m.configError(sanitizeModelText(state.configError)));
  if (status.length > 0) blocks.push(status.join('\n\n'));

  for (const section of [renderCiSection(state, options, m), renderReviewSection(state, options, m), renderSecuritySection(state, m), renderChecksSection(state, m)]) {
    if (section) blocks.push(section);
  }
  if (!state.reviewingSha) blocks.push(checkbox(actionId({ kind: 'review' }), m.actionReviewAgain));
  blocks.push(details(`<b>${m.sections.tips}</b>`, m.tips(options.mention).map((tip) => `- ${tip}`).join('\n')));

  const footer: string[] = [];
  const usage = state.review?.usage;
  if (state.review && usage) {
    footer.push(
      m.footer({
        sha: shortSha(state.review.sha),
        route: routeLabel(usage, m),
        input: formatTokens(usage.inputTokens),
        cached: usage.cacheReadTokens > 0 ? formatTokens(usage.cacheReadTokens) : null,
        output: formatTokens(usage.outputTokens),
        costUsd: usage.costUsd,
      }),
    );
  }
  if (options.anchor) footer.push(m.anchored(options.anchor));
  if (footer.length > 0) blocks.push(`<sub>${footer.join('<br>')}</sub>`);
  return blocks.join('\n\n');
}
