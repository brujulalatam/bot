import { Octokit as OctokitClient } from 'octokit';
import type { PrJobContext } from '@/app/deps';
import type { RepoConfig } from '@/config/repo-config';
import { fence, redactSecrets, sanitizeModelText, truncate } from '@/core/text';
import { applyEdits, changeDiff } from '@/fix/engine';
import type { PreparedChange } from '@/fix/store';
import { hasNewSources } from '@/fixes/lock-sources';
import { CommitError, type FileChange, commitChanges } from '@/github/commit';
import { getFileText, getLargeFileText } from '@/github/files';
import { type Octokit, type PullRequestInfo, isStatus } from '@/github/types';
import type { Messages } from '@/i18n/messages';
import { changeDigest } from '@/review/human-note';
import { INSTALL_CHECK } from '@/sandbox/protocol';
import type { SandboxReport } from '@/sandbox/client';

/** Prefix of the branches these pull requests come from. */
const BRANCH_PREFIX = 'lyzard/change-';
const OUTPUT_CHARS = 1_500;

/** GitHub acting as one person, with the token they gave the App when they signed in to the dashboard. */
export interface PeopleAccess {
  /** Null when this person never signed in or took the access back. */
  tokenOf(userId: number): Promise<string | null>;
}

export interface ChangeRequest {
  change: PreparedChange;
  /** The person the pull request is for: they asked for the change. */
  author: string;
  title: string;
  /** What the change is and why, in Markdown that is already safe to post. */
  summary: string;
}

export interface ChangePull {
  number: number;
  url: string;
  /** Whether GitHub shows the person as its author; false when Lyzard had to open it itself. */
  asAuthor: boolean;
}

/** The branch moved since the change was written: its edits no longer give the diff it was shown with. */
export class StaleChangeError extends Error {}

/** GitHub acting as this person; null when they gave no access. */
export async function personOctokit(context: PrJobContext, login: string): Promise<Octokit | null> {
  const { deps, octokit } = context;
  if (!deps.people) return null;
  try {
    // By numeric id: a login can be renamed and taken by someone else.
    const { data: user } = await octokit.rest.users.getByUsername({ username: login });
    const token = await deps.people.tokenOf(Number(user.id));
    if (!token) return null;
    return deps.octokitWith ? deps.octokitWith(token) : new OctokitClient({ auth: token });
  } catch (error) {
    deps.logger.warn({ err: error, author: login }, 'could not get the access of a person; opening the pull request as Lyzard');
    return null;
  }
}

async function trySandbox(context: PrJobContext, sha: string, files: Map<string, string>): Promise<SandboxReport | null> {
  const { deps, octokit, pr } = context;
  if (!deps.sandbox) return null;
  try {
    const { data } = await octokit.rest.repos.downloadTarballArchive({ owner: pr.owner, repo: pr.repo, ref: sha });
    const report = await deps.sandbox.run(
      Buffer.from(data as ArrayBuffer),
      [...files].map(([path, content]) => ({ path, content })),
    );
    for (const lock of report?.lockfiles ?? []) {
      if (!hasNewSources(lock.path, await getLargeFileText(octokit, pr, lock.path, sha), lock.content)) continue;
      deps.logger.warn({ path: lock.path }, 'the sandbox answered a lockfile with new sources; leaving it out');
      return { ...report!, lockfiles: [], lockProblem: 'failed', lockDetail: '' };
    }
    return report;
  } catch (error) {
    deps.logger.warn({ err: error }, 'could not run a change in the sandbox');
    return null;
  }
}

/** What the sandbox found, for the body of the pull request. */
export function sandboxSection(report: SandboxReport | null, changesManifest: boolean, m: Messages): string {
  const text = m.changePull;
  const lines = [`### ${text.sandboxHeading}`, ''];
  if (!report) return [...lines, text.notRun].join('\n');
  if (report.lockfiles.length > 0) lines.push(text.lockUpdated(report.lockfiles.map((file) => `\`${file.path}\``).join(', ')), '');
  else if (changesManifest && report.lockProblem) lines.push(text.lockProblem[report.lockProblem], '');

  const failed = report.checks.filter((check) => !check.ok);
  if (failed.some((check) => check.name === INSTALL_CHECK)) lines.push(text.installFailed, '');
  else if (report.checks.length > 0) {
    lines.push(...report.checks.map((check) => `- ${check.ok ? '✅' : '❌'} \`${check.name.replace(/[^\w:-]/g, '')}\` (${check.seconds} s)`), '');
    if (failed.length > 0) lines.push(text.checksFailed, '');
  } else lines.push(text.noChecks, '');
  if (!report.complete) lines.push(text.incomplete, '');
  const outputs = failed.map((check) => ({ name: check.name.replace(/[^\w:-]/g, ''), output: check.output }));
  if (changesManifest && report.lockProblem === 'failed' && report.lockDetail) outputs.unshift({ name: 'lockfile', output: report.lockDetail });
  for (const { name, output } of outputs) {
    lines.push(`<details><summary>${text.outputOf(name)}</summary>`, '', fence(sanitizeModelText(output.slice(-OUTPUT_CHARS))), '', '</details>', '');
  }
  return lines.join('\n').trimEnd();
}

/**
 * Puts a change in a pull request of its own against the branch of the one it was asked for in: runs it in
 * the sandbox first (which also regenerates the lockfiles), then commits and opens it as the person who
 * asked, or as Lyzard without their access. It is held from auto-merge: a person merges it.
 */
export async function openChangePull(context: PrJobContext, info: PullRequestInfo, config: RepoConfig, m: Messages, request: ChangeRequest): Promise<ChangePull> {
  const { octokit, pr, deps } = context;
  const repo = { owner: pr.owner, repo: pr.repo };
  const { change } = request;

  const before = new Map<string, string>();
  for (const path of new Set(change.edits.map((edit) => edit.path))) {
    const content = await getFileText(octokit, pr, path, info.headSha);
    if (content !== null) before.set(path, content);
  }
  const after = applyEdits(change.edits, before);
  if (!after || changeDiff(before, after) !== change.diff) throw new StaleChangeError('the change no longer applies');

  const report = await trySandbox(context, info.headSha, after);
  const files = new Map([...after, ...(report?.lockfiles ?? []).map((file) => [file.path, file.content] as const)]);
  const changes: FileChange[] = [...files].map(([path, content]) => ({ path, transform: () => ({ ok: true, content }) }));

  const title = truncate(redactSecrets(request.title).replace(/\s+/g, ' ').trim(), 100, '…');
  const changesManifest = [...after.keys()].some((path) => /(^|\/)package\.json$/.test(path));
  const branch = `${BRANCH_PREFIX}${changeDigest(change)}-${Date.now().toString(36)}`;

  const open = async (actor: Octokit, asAuthor: boolean): Promise<ChangePull> => {
    await actor.rest.git.createRef({ ...repo, ref: `refs/heads/${branch}`, sha: info.headSha });
    try {
      await commitChanges(actor, repo, branch, changes, `${title}\n\nRequested by ${request.author} in #${pr.number}, written by Lyzard.`);
      const body = [
        request.summary,
        m.changePull.target(pr.number, info.headRef),
        sandboxSection(report, changesManifest, m),
        `<sub>${m.changePull.footer(sanitizeModelText(request.author), asAuthor)}</sub>`,
      ].join('\n\n');
      const { data: pull } = await actor.rest.pulls.create({ ...repo, head: branch, base: info.headRef, title: sanitizeModelText(title), body });
      return { number: pull.number, url: pull.html_url, asAuthor };
    } catch (error) {
      await octokit.rest.git.deleteRef({ ...repo, ref: `heads/${branch}` }).catch(() => undefined);
      throw error;
    }
  };

  const person = await personOctokit(context, request.author);
  let pull: ChangePull | null = null;
  if (person) {
    try {
      pull = await open(person, true);
    } catch (error) {
      // An organization can refuse a person's token (SSO, a revoked access): the change still goes out.
      if (!(error instanceof CommitError) && !isStatus(error, 401, 403, 404, 422)) throw error;
      deps.logger.warn({ err: error, author: request.author }, 'could not open a pull request as the person; opening it as Lyzard');
    }
  }
  pull ??= await open(octokit, false);

  const { number } = pull;
  try {
    await octokit.rest.issues.addLabels({ ...repo, issue_number: number, labels: [config.merge.hold_label] });
  } catch (error) {
    deps.logger.warn({ err: error, pull: number }, 'could not add the hold label');
    if (config.merge.auto) {
      await octokit.rest.pulls.update({ ...repo, pull_number: number, state: 'closed' });
      throw new CommitError(m.changePull.notHeld(number));
    }
  }
  if (!pull.asAuthor) await octokit.rest.issues.addAssignees({ ...repo, issue_number: number, assignees: [request.author] }).catch(() => undefined);
  deps.logger.info({ pull: number, asAuthor: pull.asAuthor, sandbox: report !== null, checks: report?.checks.map((check) => [check.name, check.ok]) }, 'change pull request opened');
  return pull;
}
