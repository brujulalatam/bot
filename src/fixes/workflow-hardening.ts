import { isDeepStrictEqual } from 'node:util';
import { type Node, type Scalar, type YAMLMap, isMap, isScalar, isSeq, parse, parseDocument } from 'yaml';
import { isStatus, type Octokit } from '@/github/types';

/**
 * Hardening GitHub Actions workflows without the model. Report fixes never let the model touch CI
 * files: the fix branch lives in the repository, so its workflows run with the repository's secrets.
 * These three changes only take privileges away, are made by code, and are checked by parsing the
 * workflow before and after (`verifyHardening`): the result differs in nothing else.
 *
 * - `permissions: contents: read` at the top, when no permissions are declared and nothing in the
 *   workflow looks like it writes (pushes, releases, comments, cloud logins…).
 * - Every action used by tag pinned to the commit of that tag, resolved through the GitHub API, with
 *   the tag in a comment. Branches (`@main`, `@stable`) are left to a person: some actions read the ref.
 * - `persist-credentials: false` on every `actions/checkout` step that does not set it.
 */

const WORKFLOW_PATH = /^\.github\/workflows\/[^/]+\.ya?ml$/;
export const isWorkflowFile = (path: string): boolean => WORKFLOW_PATH.test(path);

export interface Hardening {
  permissions: boolean;
  pin: boolean;
  persistCredentials: boolean;
}

/** Which hardening a finding asks for, from its text (English or Spanish); null when it asks for none. */
export function hardeningFor(text: string): Hardening | null {
  const permissions = /\bpermissions?\b|\bpermisos\b|least[- ]privilege|m[ií]nimo privilegio/i.test(text);
  const pin =
    /\bSHAs?\b|\bpin(?:s|ned|ning)?\b|\bfij(?:ar|ad[ao]s?|en|ando)\b|\b(?:actions?|uses)\b[^.\n]{0,60}\b(?:tags?|etiquetas?)\b|\b(?:tags?|etiquetas?)\b[^.\n]{0,60}\bactions?\b/i.test(
      text,
    );
  const persistCredentials = /persist-credentials|persist(?:ed|ing|s)? (?:the )?(?:git )?credentials|credenciales persist/i.test(text);
  return permissions || pin || persistCredentials ? { permissions, pin, persistCredentials } : null;
}

/** The commit a tag of an action's repository points to, or null when the ref is not a tag. */
export type TagResolver = (owner: string, repo: string, tag: string) => Promise<string | null>;

const SHA = /^[0-9a-f]{40}$/;

export function githubTagResolver(octokit: Octokit): TagResolver {
  const cache = new Map<string, Promise<string | null>>();
  const resolve = async (owner: string, repo: string, tag: string): Promise<string | null> => {
    try {
      const { data } = await octokit.rest.git.getRef({ owner, repo, ref: `tags/${tag}` });
      let { type, sha } = data.object;
      // An annotated tag points to a tag object, which points to the commit (or to another tag).
      for (let depth = 0; type === 'tag' && depth < 4; depth += 1) {
        const { data: object } = await octokit.rest.git.getTag({ owner, repo, tag_sha: sha });
        ({ type, sha } = object.object);
      }
      return type === 'commit' && SHA.test(sha) ? sha : null;
    } catch (error) {
      if (isStatus(error, 404)) return null;
      throw error;
    }
  };
  return (owner, repo, tag) => {
    const key = `${owner}/${repo}@${tag}`.toLowerCase();
    if (!cache.has(key)) cache.set(key, resolve(owner, repo, tag));
    return cache.get(key)!;
  };
}

export type HardeningStep =
  | { kind: 'pinned'; actions: string[] }
  | { kind: 'permissions' }
  | { kind: 'persist-credentials'; count: number };

export type HardeningSkip =
  | { kind: 'not-a-tag'; action: string }
  /** Left because the workflow looks like it writes: removing the change's access would break it. */
  | { kind: 'writes'; change: 'permissions' | 'persist-credentials'; signal: string }
  | { kind: 'permissions-declared' }
  | { kind: 'checkout-set' }
  | { kind: 'unparsed' };

export interface HardeningResult {
  content: string;
  applied: HardeningStep[];
  skipped: HardeningSkip[];
}

/** `owner/repo[/path]@ref`: an action or reusable workflow from another repository. */
const USES = /^([A-Za-z0-9_-][A-Za-z0-9_.-]*)\/([A-Za-z0-9_.-]+)((?:\/[^@\s]*)?)@([^@\s]+)$/;

/** Actions and commands that need more than read access to the repository or log in somewhere. */
const WRITE_ACTIONS = [
  'actions/github-script', 'actions/create-release', 'actions/upload-release-asset', 'actions/deploy-pages', 'actions/labeler',
  'actions/stale', 'actions/attest', 'actions/first-interaction', 'peter-evans/', 'softprops/action-gh-release', 'ncipollo/release-action',
  'stefanzweifel/git-auto-commit-action', 'EndBug/add-and-commit', 'googleapis/release-please-action', 'google-github-actions/',
  'changesets/action', 'release-drafter/', 'peaceiris/actions-gh-pages', 'JamesIves/github-pages-deploy-action', 'github/codeql-action',
  'aws-actions/configure-aws-credentials', 'azure/login', 'docker/login-action', 'marocchino/sticky-pull-request-comment',
  'thollander/actions-comment-pull-request', 'dependabot/fetch-metadata', 'cycjimmy/semantic-release-action', 'pypa/gh-action-pypi-publish',
  'dorny/', 'reviewdog/', 'mikepenz/', 'EnricoMi/', 'super-linter/', 'github/super-linter', 'LouisBrunner/checks-action', 'actions/download-artifact',
  'actions/dependency-review-action', 'actions/delete-package-versions', 'actions/add-to-project', 'ad-m/github-push-action',
  'mathieudutour/github-tag-action', 'rickstaa/', 'lewagon/wait-on-check-action', 'docker/build-push-action', 'sigstore/',
  'slsa-framework/', 'tibdex/', 'JasonEtco/', 'actions-rs/',
];
const WRITE_TEXT =
  /\bgit\s+(?:push|fetch|pull|ls-remote|lfs|submodule)\b|\bgh\s+[a-z]|\b(?:npm|pnpm|yarn|cargo|gem)\s+publish\b|\bdocker\s+push\b|--push\b|\btwine\s+upload\b|\bsecrets\.GITHUB_TOKEN\b|\bgithub\.token\b|\bid-token\b|\b(?:semantic-release|release-it|goreleaser)\b|\blerna\s+(?:publish|version)\b|\bcargo\s+release\b|\bchangeset\s+publish\b/i;

function writeSignal(text: string, uses: string[]): string | null {
  const action = uses.find((value) => WRITE_ACTIONS.some((prefix) => value.toLowerCase().startsWith(prefix.toLowerCase())));
  if (action) return action.split('@')[0]!;
  return WRITE_TEXT.exec(text)?.[0] ?? null;
}

interface TextEdit {
  at: number;
  remove: number;
  insert: string;
}

const lineStart = (text: string, offset: number): number => text.lastIndexOf('\n', offset - 1) + 1;
const column = (text: string, offset: number): number => offset - lineStart(text, offset);
const lineEnd = (text: string, offset: number): number => {
  const end = text.indexOf('\n', offset);
  return end === -1 ? text.length : end;
};
const rangeOf = (node: unknown): [number, number, number] | null => {
  const range = (node as Node | null | undefined)?.range;
  return range ? [range[0], range[1], range[2]] : null;
};

interface Located {
  root: YAMLMap;
  jobs: YAMLMap[];
  /** Scalars holding `uses:` values, of jobs (reusable workflows) and of steps. */
  uses: Scalar[];
  checkouts: YAMLMap[];
}

function locate(text: string): Located | null {
  const doc = parseDocument(text);
  if (doc.errors.length > 0 || !isMap(doc.contents)) return null;
  const root = doc.contents;
  const jobsNode = root.get('jobs', true);
  if (!isMap(jobsNode)) return null;
  const jobs: YAMLMap[] = [];
  const uses: Scalar[] = [];
  const checkouts: YAMLMap[] = [];
  for (const pair of jobsNode.items) {
    if (!isMap(pair.value)) continue;
    const job = pair.value;
    jobs.push(job);
    const jobUses = job.get('uses', true);
    if (isScalar(jobUses) && typeof jobUses.value === 'string') uses.push(jobUses);
    const steps = job.get('steps', true);
    if (!isSeq(steps)) continue;
    for (const step of steps.items) {
      if (!isMap(step)) continue;
      const stepUses = step.get('uses', true);
      if (!isScalar(stepUses) || typeof stepUses.value !== 'string') continue;
      uses.push(stepUses);
      if (/^actions\/checkout@/i.test(stepUses.value)) checkouts.push(step);
    }
  }
  return { root, jobs, uses, checkouts };
}

/**
 * Applies the hardening a finding asks for to a workflow's text. The text changes only where it has
 * to (the rest keeps its formatting), and a result that `verifyHardening` does not accept is dropped.
 */
export async function hardenWorkflow(text: string, wanted: Hardening, resolveTag: TagResolver): Promise<HardeningResult> {
  const located = locate(text);
  if (!located) return { content: text, applied: [], skipped: [{ kind: 'unparsed' }] };
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const edits: TextEdit[] = [];
  const applied: HardeningStep[] = [];
  const skipped: HardeningSkip[] = [];
  const pins = new Set<string>();

  if (wanted.pin) {
    const pinned: string[] = [];
    for (const node of located.uses) {
      const value = String(node.value);
      const match = USES.exec(value);
      const range = rangeOf(node);
      if (!match || !range || SHA.test(match[4]!)) continue;
      const [, owner, repo, path, ref] = match as unknown as [string, string, string, string, string];
      const sha = await resolveTag(owner, repo, ref);
      if (!sha) {
        skipped.push({ kind: 'not-a-tag', action: value });
        continue;
      }
      const [start, end] = range;
      const quote = text[start] === '"' || text[start] === "'" ? text[start]! : '';
      // Keep the tag next to the commit, unless the line already has a comment.
      const comment = text.slice(end, lineEnd(text, end)).trim() === '' ? ` # ${ref}` : '';
      edits.push({ at: start, remove: end - start, insert: `${quote}${owner}/${repo}${path}@${sha}${quote}${comment}` });
      pinned.push(value);
      pins.add(`${owner}/${repo}${path}@${sha}`);
    }
    if (pinned.length > 0) applied.push({ kind: 'pinned', actions: [...new Set(pinned)] });
  }

  const writes = wanted.persistCredentials ? writeSignal(text, located.uses.map((node) => String(node.value))) : null;
  if (writes) skipped.push({ kind: 'writes', change: 'persist-credentials', signal: writes });
  if (wanted.persistCredentials && !writes) {
    let count = 0;
    for (const step of located.checkouts) {
      const withNode = step.get('with', true);
      const first = rangeOf(step.items[0]?.key);
      if (!first) continue;
      if (withNode === undefined) {
        const last = step.items.at(-1)!;
        const lastRange = rangeOf(last.value) ?? rangeOf(last.key);
        if (!lastRange) continue;
        let end = lastRange[1];
        while (end > 0 && /\s/.test(text[end - 1]!)) end -= 1;
        const indent = ' '.repeat(column(text, first[0]));
        // Insert before the line's "\r\n", not between its "\r" and "\n".
        let at = lineEnd(text, end);
        if (text[at - 1] === '\r') at -= 1;
        edits.push({ at, remove: 0, insert: `${eol}${indent}with:${eol}${indent}  persist-credentials: false` });
        count += 1;
      } else if (isMap(withNode) && !withNode.flow && withNode.items.length > 0) {
        if (withNode.has('persist-credentials')) {
          skipped.push({ kind: 'checkout-set' });
          continue;
        }
        const key = rangeOf(withNode.items[0]!.key);
        if (!key) continue;
        edits.push({ at: lineStart(text, key[0]), remove: 0, insert: `${' '.repeat(column(text, key[0]))}persist-credentials: false${eol}` });
        count += 1;
      } else {
        skipped.push({ kind: 'unparsed' });
      }
    }
    if (count > 0) applied.push({ kind: 'persist-credentials', count });
  }

  if (wanted.permissions) {
    const reusable = located.jobs.find((job) => job.has('uses'));
    const signal = writeSignal(text, located.uses.map((node) => String(node.value))) ?? (reusable ? String(reusable.get('uses')) : null);
    const jobsKey = located.root.items.find((pair) => isScalar(pair.key) && pair.key.value === 'jobs')?.key;
    const jobsRange = rangeOf(jobsKey);
    if (located.root.has('permissions') || located.jobs.some((job) => job.has('permissions'))) {
      skipped.push({ kind: 'permissions-declared' });
    } else if (signal) {
      skipped.push({ kind: 'writes', change: 'permissions', signal });
    } else if (!jobsRange || column(text, jobsRange[0]) !== 0) {
      skipped.push({ kind: 'unparsed' });
    } else {
      edits.push({ at: lineStart(text, jobsRange[0]), remove: 0, insert: `permissions:${eol}  contents: read${eol}${eol}` });
      applied.push({ kind: 'permissions' });
    }
  }

  let content = text;
  for (const edit of [...edits].sort((a, b) => b.at - a.at)) {
    content = content.slice(0, edit.at) + edit.insert + content.slice(edit.at + edit.remove);
  }
  if (content !== text && !verifyHardening(text, content, pins)) return { content: text, applied: [], skipped: [...skipped, { kind: 'unparsed' }] };
  return { content, applied, skipped };
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const isObject = (value: unknown): value is Record<string, Json> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** `before`'s value when `after` is the same action pinned to one of the `allowed` commits; otherwise `after`. */
function unpin(before: Json | undefined, after: Json | undefined, allowed?: ReadonlySet<string>): Json | undefined {
  if (typeof before !== 'string' || typeof after !== 'string' || before === after) return after;
  const pinned = /^(.+)@([0-9a-f]{40})$/.exec(after);
  const original = /^(.+)@(?![0-9a-f]{40}$)([^@]+)$/.exec(before);
  if (allowed && !allowed.has(after)) return after;
  return pinned && original && pinned[1] === original[1] ? before : after;
}

/**
 * Whether `after` is `before` with only the three hardening changes: a top-level
 * `permissions: {contents: read}` where there was none, `uses` values pinned to a commit of the same
 * action, and `persist-credentials: false` on checkout steps that did not set it. It undoes exactly
 * those on the parsed `after` and requires the rest to be identical, so no other change gets through.
 */
export function verifyHardening(before: string, after: string, allowedPins?: ReadonlySet<string>): boolean {
  let was: Json;
  let now: Json;
  try {
    was = parse(before) as Json;
    now = parse(after) as Json;
  } catch {
    return false;
  }
  if (!isObject(was) || !isObject(now)) return false;
  const undone = structuredClone(now) as Record<string, Json>;
  if (!('permissions' in was) && 'permissions' in undone) {
    if (!isDeepStrictEqual(undone.permissions, { contents: 'read' })) return false;
    delete undone.permissions;
  }
  const jobsBefore = was.jobs;
  const jobsAfter = undone.jobs;
  if (isObject(jobsBefore) && isObject(jobsAfter)) {
    for (const [id, job] of Object.entries(jobsAfter)) {
      const jobBefore = jobsBefore[id];
      if (!isObject(job) || !isObject(jobBefore)) continue;
      if ('uses' in job) job.uses = unpin(jobBefore.uses, job.uses, allowedPins) ?? null;
      const steps = job.steps;
      const stepsBefore = jobBefore.steps;
      if (!Array.isArray(steps) || !Array.isArray(stepsBefore) || steps.length !== stepsBefore.length) continue;
      steps.forEach((step, index) => {
        const stepBefore = stepsBefore[index];
        if (!isObject(step) || !isObject(stepBefore)) return;
        if ('uses' in step) step.uses = unpin(stepBefore.uses, step.uses, allowedPins) ?? null;
        const withAfter = step.with;
        const withBefore = stepBefore.with;
        const checkout = typeof step.uses === 'string' && /^actions\/checkout@/i.test(step.uses);
        if (!checkout || !isObject(withAfter) || withAfter['persist-credentials'] !== false) return;
        if (isObject(withBefore) && 'persist-credentials' in withBefore) return;
        delete withAfter['persist-credentials'];
        if (Object.keys(withAfter).length === 0 && !('with' in stepBefore)) delete step.with;
      });
    }
  }
  return isDeepStrictEqual(was, undone);
}

/** A unified diff of two texts (`git apply` reads it), or null when they are too big to compare. */
export function unifiedDiff(path: string, before: string, after: string, context = 2): string | null {
  // Without a final newline or with CRLF, `git apply` needs exact markers and carriage returns: show no diff.
  if (!before.endsWith('\n') || !after.endsWith('\n') || before.includes('\r') || after.includes('\r')) return null;
  const a = before.replace(/\n$/, '').split('\n');
  const b = after.replace(/\n$/, '').split('\n');
  if (a.length * b.length > 4_000_000) return null;
  // Longest common subsequence of lines, from the end, so the walk below goes forward.
  const width = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i * width + j] = a[i] === b[j] ? lcs[(i + 1) * width + j + 1]! + 1 : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    }
  }
  const ops: Array<{ type: ' ' | '-' | '+'; line: string; i: number; j: number }> = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) ops.push({ type: ' ', line: a[i]!, i: i++, j: j++ });
    // Removed lines before added ones, as diff tools write them.
    else if (i < a.length && (j >= b.length || lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!)) ops.push({ type: '-', line: a[i]!, i: i++, j });
    else ops.push({ type: '+', line: b[j]!, i, j: j++ });
  }
  const changed = ops.flatMap((op, index) => (op.type === ' ' ? [] : [index]));
  if (changed.length === 0) return null;
  const hunks: Array<[number, number]> = [];
  for (const index of changed) {
    const start = Math.max(0, index - context);
    const end = Math.min(ops.length - 1, index + context);
    const last = hunks.at(-1);
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else hunks.push([start, end]);
  }
  const lines = [`--- a/${path}`, `+++ b/${path}`];
  for (const [start, end] of hunks) {
    const slice = ops.slice(start, end + 1);
    const oldCount = slice.filter((op) => op.type !== '+').length;
    const newCount = slice.filter((op) => op.type !== '-').length;
    lines.push(`@@ -${slice[0]!.i + 1},${oldCount} +${slice[0]!.j + 1},${newCount} @@`);
    for (const op of slice) lines.push(`${op.type}${op.line.replace(/\r$/, '')}`);
  }
  return lines.join('\n');
}

/** A Markdown code block that holds `text` whatever backticks it contains. */
export function codeBlock(text: string, language = ''): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${language}\n${text}\n${fence}`;
}
