const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

/** Well-known credential formats. Model output quoting one of them is redacted before anyone sees it. */
const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  // An unterminated block: the marker and the lines after it that can only belong to a key (base64,
  // maybe indented or quoted in a string with `\n`, `+` or `;`, PEM headers such as `Proc-Type:`,
  // blank lines). The first line with anything else ends it, so it cannot swallow code.
  /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:(?:[ \t"'`+,;A-Za-z0-9/=]|\\n)*(?=\r?\n|$)(?:\r?\n(?:[ \t]*(?:Comment|[A-Z][A-Za-z]*-[A-Z][A-Za-z]*):[^\r\n]*|(?:[ \t"'`+,;A-Za-z0-9/=]|\\n)*)(?=\r?\n|$))*)?/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bS[A-Z2-7]{55}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((result, pattern) => result.replace(pattern, '[redacted]'), text);
}

/**
 * Whether text holds something shaped like a credential. Code with one is never offered as a fix:
 * the comment would show it redacted while the commit would carry the real text, so what a
 * collaborator approves would differ from what lands.
 */
export function containsSecret(text: string): boolean {
  return redactSecrets(text) !== text;
}

/** Tags Lyzard uses to fence data in prompts. */
const PROMPT_TAGS =
  'task|file|doc|diff|diff_hunk|changed_files|omitted_files|pull_request|title|author|description|request|thread|comment|ci_failure|custom_checks|check|previous_findings|open_review_findings|repository|repository_tree|repository_rules|repository_docs|part|part_notes|candidate_findings|security_scan|findings|finding|related_code|usage|repository_map|previous_summary|previous_checks';
const PROMPT_TAG = new RegExp(`<(\\/?)(${PROMPT_TAGS})(?=[\\s>/])`, 'gi');
const DEFUSED_TAG = new RegExp(`‹(\\/?)(${PROMPT_TAGS})(?=[\\s>/])`, 'gi');

/**
 * Defuses Lyzard's own prompt tags inside untrusted data, so code or a PR description that contains
 * `</file>` cannot close the block it sits in and pose as instructions.
 */
export function defuseTags(text: string): string {
  return text.replace(PROMPT_TAG, '‹$1$2');
}

/**
 * Undoes `defuseTags` in code the model writes back (edits, suggested fixes): the model saw
 * `‹title>` where the file has `<title>`, and its edits must match the real file.
 */
export function restoreTags(text: string): string {
  return text.replace(DEFUSED_TAG, '<$1$2');
}

/**
 * Undoes `defuseTags` in what a finding says about a file, or returns null when the finding is about
 * the `‹` itself: `Promise<Thread>` reaches the model as `Promise‹Thread>`, which looks like a syntax
 * error that breaks the build. A file that does have that character keeps its findings as they are.
 */
export function restoreFinding<T extends { title: string; explanation: string }>(finding: T, source: string): T | null {
  if (source.includes('‹')) return finding;
  const title = restoreTags(finding.title);
  const explanation = restoreTags(finding.explanation);
  if (/‹|U\+2039|\\u2039/i.test(`${title}\n${explanation}`)) return null;
  return { ...finding, title, explanation };
}

/** A value placed inside a prompt tag attribute (`path="..."`): no quotes, brackets or line breaks. */
export function promptAttribute(text: string): string {
  return text.replace(/[&"<>\r\n]/g, (char) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[char] ?? ' ');
}

const ATTRIBUTE_ENTITIES: Record<string, string> = { amp: '&', quot: '"', lt: '<', gt: '>' };

/** Undoes `promptAttribute` on a value the model copied back, such as a path (`R&amp;D/a.md`). */
export function restoreAttribute(text: string): string {
  return text.replace(/&(amp|quot|lt|gt);/g, (_, name: string) => ATTRIBUTE_ENTITIES[name] ?? '');
}

/**
 * Cleans text written by the model before it is posted to GitHub: hidden HTML comments could forge
 * Lyzard's own markers, bare @mentions would notify people who never asked to be pinged, and quoted
 * credentials would leak.
 */
export function sanitizeModelText(text: string): string {
  return redactSecrets(text)
    .replace(/<!--/g, '&lt;!--')
    .replace(/-->/g, '--&gt;')
    .replace(/@(?=[A-Za-z0-9])/g, `@${ZERO_WIDTH_SPACE}`);
}

/** Wraps code in a fence longer than any backtick run inside it. */
export function fence(code: string, language = ''): string {
  const longestRun = Math.max(2, ...Array.from(code.matchAll(/`+/g), (match) => match[0].length));
  const marker = '`'.repeat(longestRun + 1);
  return `${marker}${language}\n${code.replace(/\n$/, '')}\n${marker}`;
}

export function truncate(text: string, max: number, marker = '\n… (truncated)'): string {
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - marker.length)) + marker;
}

/** Keeps the end of a long text (logs usually explain the failure at the bottom). */
export function tail(text: string, max: number): string {
  if (text.length <= max) return text;
  return `(… ${text.length - max} earlier characters omitted)\n` + text.slice(text.length - max);
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

export function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  return `${(count / 1000).toFixed(1)}k`;
}

export function numberLines(content: string, start = 1): string {
  const lines = content.split('\n');
  const width = String(start + lines.length - 1).length;
  return lines.map((line, index) => `${String(start + index).padStart(width)}| ${line}`).join('\n');
}

export function escapeTableCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
}
