import { escapeTableCell, sanitizeModelText } from '@/core/text';
import type { Messages } from '@/i18n/messages';

const START = '<!-- lyzard:summary:start -->';
const END = '<!-- lyzard:summary:end -->';
const SECTION_PATTERN = /<!-- lyzard:summary:start -->[\s\S]*?<!-- lyzard:summary:end -->/;

/** A path as inline code, in a delimiter longer than any backtick run inside it, so it cannot close early. */
function codeSpan(text: string): string {
  const flat = text.replace(/[\r\n]+/g, ' ');
  const longest = Math.max(0, ...Array.from(flat.matchAll(/`+/g), (match) => match[0].length));
  const marker = '`'.repeat(longest + 1);
  const pad = flat.startsWith('`') || flat.endsWith('`') ? ' ' : '';
  return `${marker}${pad}${flat}${pad}${marker}`;
}

export function renderSummarySection(
  summary: string,
  walkthrough: Array<{ path: string; change: string }>,
  m: Messages,
): string {
  const parts = [`### ${m.summaryHeading}`, '', sanitizeModelText(summary)];
  if (walkthrough.length > 0) {
    const rows = walkthrough.map(
      (entry) => `| ${escapeTableCell(codeSpan(entry.path))} | ${escapeTableCell(sanitizeModelText(entry.change))} |`,
    );
    parts.push(
      '',
      `<details>`,
      `<summary>${m.walkthrough}</summary>`,
      '',
      `| ${m.fileColumn} | ${m.changeColumn} |`,
      '|---|---|',
      ...rows,
      '',
      '</details>',
    );
  }
  return parts.join('\n');
}

/** Adds or replaces Lyzard's section in a PR description without touching the author's text. */
export function upsertSummarySection(body: string, section: string): string {
  const block = `${START}\n${section}\n${END}`;
  if (SECTION_PATTERN.test(body)) return body.replace(SECTION_PATTERN, () => block);
  return body.trim() === '' ? block : `${body.trimEnd()}\n\n${block}`;
}
