import { escapeTableCell, sanitizeModelText } from '@/core/text';
import type { Messages } from '@/i18n/messages';

const START = '<!-- lyzard:summary:start -->';
const END = '<!-- lyzard:summary:end -->';
const SECTION_PATTERN = /<!-- lyzard:summary:start -->[\s\S]*?<!-- lyzard:summary:end -->/;

export function renderSummarySection(
  summary: string,
  walkthrough: Array<{ path: string; change: string }>,
  m: Messages,
): string {
  const parts = [`### ${m.summaryHeading}`, '', sanitizeModelText(summary)];
  if (walkthrough.length > 0) {
    const rows = walkthrough.map((entry) => `| \`${entry.path}\` | ${escapeTableCell(sanitizeModelText(entry.change))} |`);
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
