import type { AppDeps, PrJobContext } from '@/app/deps';
import { dashboardContext, renderOptions } from '@/app/deps';
import type { CiFailure } from '@/ci/collect';
import { type DependencyRelease, type ReleasePlan, gitPins, planRelease, relockBun, tagVersion } from '@/ci/release';
import { sanitizeModelText } from '@/core/text';
import { actionId } from '@/dashboard/actions';
import type { ActionStatus } from '@/dashboard/state';
import { loadDashboard, saveDashboard } from '@/dashboard/store';
import { CommitError, type FileChange, type FileRemoval, commitChanges } from '@/github/commit';
import { getFileText, getLargeFileText, listDirectory, listPrFiles } from '@/github/files';
import { hasReadAccess, hasWriteAccess } from '@/github/permissions';
import { loadRepoConfig } from '@/github/repo-context';
import { type Octokit, type PrRef, type PullRequestInfo, type RepoRef, fetchPullRequest, isStatus, prKey } from '@/github/types';
import { type Messages, messagesFor } from '@/i18n/messages';
import { type ReleaseWatch, releaseJob } from '@/jobs/catalog';
import { personOctokit } from '@/jobs/change-pull';
import { READY_STATES, checksVerdict, mergeState } from '@/jobs/merge';

/** How often a release is looked at while Lyzard drives it, and for how long. */
export const RELEASE_POLL_MS = 60_000;
export const RELEASE_LIMIT_MS = 60 * 60_000;
/** The same once a person has to act in the other repository. */
export const RELEASE_HANDOFF_POLL_MS = 5 * 60_000;
export const RELEASE_HANDOFF_LIMIT_MS = 24 * 60 * 60_000;

const branchOf = (tag: string): string => `lyzard/release-${tag}`;
/** Only owner and repo: anything else spread into an Octokit call (a `url`, say) would change the request. */
const repoOf = ({ owner, repo }: RepoRef) => ({ owner, repo });

/** The commit a tag points at (annotated tags included); null when there is no such tag. */
async function tagCommit(octokit: Octokit, repo: RepoRef, tag: string): Promise<string | null> {
  try {
    const { data } = await octokit.rest.git.getRef({ ...repoOf(repo), ref: `tags/${tag}` });
    if (data.object.type !== 'tag') return data.object.sha;
    const { data: annotated } = await octokit.rest.git.getTag({ ...repoOf(repo), tag_sha: data.object.sha });
    return annotated.object.sha;
  } catch (error) {
    if (isStatus(error, 404)) return null;
    throw error;
  }
}

interface PlannedRelease {
  plan: ReleasePlan;
  defaultBranch: string;
  baseSha: string;
}

/** Reads the other repository at one commit of its default branch and works out the version change. */
async function planAt(octokit: Octokit, repo: RepoRef, name: string, tag: string, defaultBranch: string): Promise<PlannedRelease | null> {
  const { data: head } = await octokit.rest.git.getRef({ ...repo, ref: `heads/${defaultBranch}` });
  const baseSha = head.object.sha;
  const packageJson = await getFileText(octokit, repo, 'package.json', baseSha);
  if (packageJson === null) return null;
  const pending = await listDirectory(octokit, repo, '.changeset', baseSha);
  // Prerelease mode numbers versions in its own way.
  if (pending.includes('.changeset/pre.json')) return null;
  const changesets: Array<{ path: string; content: string }> = [];
  for (const path of pending.filter((file) => file.endsWith('.md') && !/\/readme\.md$/i.test(file))) {
    const content = await getFileText(octokit, repo, path, baseSha);
    if (content === null) return null;
    changesets.push({ path, content });
  }
  const plan = planRelease(name, tag, {
    packageJson,
    changelog: await getFileText(octokit, repo, 'CHANGELOG.md', baseSha),
    changesetConfig: pending.includes('.changeset/config.json') ? await getFileText(octokit, repo, '.changeset/config.json', baseSha) : null,
    changesets,
  });
  return plan ? { plan, defaultBranch, baseSha } : null;
}

/**
 * The release that would fix a CI failure: a package.json pins a dependency to a version tag that does not exist
 * yet in a repository of the same owner Lyzard is installed on, and that repository is one version bump away.
 */
export async function findDependencyRelease(
  context: PrJobContext,
  info: PullRequestInfo,
  failures: CiFailure[],
  manifests: string[],
): Promise<DependencyRelease | null> {
  const { octokit, pr, deps } = context;
  if (!info.sameRepo) return null;
  try {
    const log = failures.map((failure) => failure.log).join('\n');
    for (const path of [...new Set(['package.json', ...manifests])].slice(0, 5)) {
      const manifest = await getFileText(octokit, pr, path, info.headSha);
      for (const pin of manifest === null ? [] : gitPins(manifest)) {
        const { owner, repo, tag } = pin;
        const same = owner.toLowerCase() === pr.owner.toLowerCase();
        if (!same || repo.toLowerCase() === pr.repo.toLowerCase() || !log.includes(tag) || !(log.includes(repo) || log.includes(pin.name))) continue;
        const { data: target } = await octokit.rest.repos.get({ owner, repo });
        // A public pull request must not tell what a private repository holds.
        if (target.private && !(await octokit.rest.repos.get(repoOf(pr))).data.private) continue;
        // Nor may a pull request use Lyzard's access to look into a repository its author cannot read.
        if (target.private && !(await hasReadAccess(octokit, { owner, repo }, info.author))) continue;
        if ((await tagCommit(octokit, pin, tag)) !== null) continue;
        if (await planAt(octokit, { owner, repo }, pin.name, tag, target.default_branch)) return pin;
      }
    }
  } catch (error) {
    // Best effort: without it, the analysis still explains the failure. A 404 is a repository Lyzard cannot see.
    if (!isStatus(error, 403, 404)) deps.logger.warn({ err: error, pr: prKey(pr) }, 'could not look for the release a dependency needs');
  }
  return null;
}

async function setStatus(context: PrJobContext, info: PullRequestInfo, groupId: string, status: ActionStatus): Promise<void> {
  const { config } = await loadRepoConfig(context.octokit, context.pr, info.defaultBranch);
  const dashboard = dashboardContext(context);
  const handle = await loadDashboard(dashboard);
  // A newer analysis replaced the failure: there is nothing left to show it on.
  if (!handle.state.ci?.groups.some((group) => group.id === groupId)) return;
  handle.state.actions[actionId({ kind: 'ci-release', groupId })] = status;
  await saveDashboard(dashboard, handle, renderOptions(context, config, info.headSha));
}

async function openVersionPull(
  octokit: Octokit,
  actor: Octokit,
  release: DependencyRelease,
  planned: PlannedRelease,
  origin: PrRef,
  author: string,
  m: Messages,
): Promise<{ number: number; headSha: string }> {
  const repo = repoOf(release);
  const branch = branchOf(release.tag);
  const { plan, defaultBranch, baseSha } = planned;
  await actor.rest.git.createRef({ ...repo, ref: `refs/heads/${branch}`, sha: baseSha });
  try {
    const changes: Array<FileChange | FileRemoval> = [
      ...plan.writes.map(({ path, content }): FileChange => ({ path, transform: () => ({ ok: true, content }) })),
      ...plan.removes.map((path): FileRemoval => ({ path, remove: true })),
    ];
    const title = `Release ${release.tag}`;
    // A public repository must not learn the name of a private one.
    const [{ data: source }, { data: destination }] = await Promise.all([octokit.rest.repos.get(repoOf(origin)), octokit.rest.repos.get(repo)]);
    const hidden = source.private && !destination.private;
    const commit = await commitChanges(actor, repo, branch, changes, `${title}\n\nRequested by ${author}${hidden ? '' : ` in ${prKey(origin)}`}, written by Lyzard.`);
    const { data: pull } = await actor.rest.pulls.create({
      ...repo,
      head: branch,
      base: defaultBranch,
      title,
      body: m.release.pullBody({ name: sanitizeModelText(release.name), from: plan.from, tag: release.tag, origin: hidden ? m.release.privateOrigin : prKey(origin), author: sanitizeModelText(author) }),
    });
    return { number: pull.number, headSha: commit.sha };
  } catch (error) {
    await octokit.rest.git.deleteRef({ ...repo, ref: `heads/${branch}` }).catch(() => undefined);
    throw error;
  }
}

/** An open version pull request already on Lyzard's branch whose files are exactly the planned change, if any. */
async function adoptPull(octokit: Octokit, repo: RepoRef, branch: string, planned: PlannedRelease): Promise<{ number: number; headSha: string } | null> {
  const { data } = await octokit.rest.pulls.list({ ...repo, state: 'open', head: `${repo.owner}:${branch}`, base: planned.defaultBranch, per_page: 1 });
  const found = data[0];
  if (!found) return null;
  // Nothing besides the planned files: anything else in it would be merged with the access of the person who asked.
  const planPaths = new Set([...planned.plan.writes.map(({ path }) => path), ...planned.plan.removes]);
  const files = await listPrFiles(octokit, { ...repo, number: found.number });
  if (files.length !== planPaths.size || files.some((file) => !planPaths.has(file.path) || file.previousPath !== null)) return null;
  for (const { path, content } of planned.plan.writes) {
    if ((await getFileText(octokit, repo, path, found.head.sha)) !== content) return null;
  }
  for (const path of planned.plan.removes) {
    if ((await getFileText(octokit, repo, path, found.head.sha)) !== null) return null;
  }
  return { number: found.number, headSha: found.head.sha };
}

/** Starts the release a person asked for; returns what to answer them. `runRelease` takes it from there. */
export async function startRelease(context: PrJobContext, info: PullRequestInfo, groupId: string | undefined, author: string, m: Messages): Promise<string> {
  const { octokit, pr, deps, installationId } = context;
  if (installationId === undefined) throw new Error('a release needs the installation of its pull request');
  const { state } = await loadDashboard(dashboardContext(context));
  const groups = (state.ci?.groups ?? []).filter((group) => group.release && (groupId === undefined || group.id === groupId));
  const group = groups.length === 1 ? groups[0]! : null;
  if (!group?.release || state.ci?.sha !== info.headSha || !info.sameRepo) return m.release.gone;
  const { release } = group;
  const where = `${release.owner}/${release.repo}`;

  const stop = async (reason: string): Promise<string> => {
    await setStatus(context, info, group.id, { state: 'failed', message: reason, commitSha: null });
    return m.release.stopped(where, release.tag, reason);
  };
  if (state.actions[actionId({ kind: 'ci-release', groupId: group.id })]?.state === 'running') return m.release.alreadyRunning(where, release.tag);
  // Writing in this repository gives nobody a say in the other one.
  if (!(await hasWriteAccess(octokit, release, author))) return stop(m.release.reasons.noAccess);

  const started = Date.now();
  const watch = { groupId: group.id, release, author, polls: 0, deadline: started + RELEASE_LIMIT_MS, handedOff: false };
  if ((await tagCommit(octokit, release, release.tag)) !== null) {
    await setStatus(context, info, group.id, { state: 'running', message: '', commitSha: null });
    await deps.jobs.enqueue(releaseJob(installationId, pr, { ...watch, pull: null }, 0));
    return m.release.tagExists(where, release.tag);
  }
  const { data: target } = await octokit.rest.repos.get(repoOf(release));
  const planned = await planAt(octokit, repoOf(release), release.name, release.tag, target.default_branch);
  if (!planned) return stop(m.release.reasons.changed);

  let pull: { number: number; headSha: string } | null = null;
  try {
    const person = await personOctokit(context, author);
    if (person) {
      try {
        pull = await openVersionPull(octokit, person, release, planned, pr, author, m);
      } catch (error) {
        // An organization can refuse a person's token (SSO, a revoked access): Lyzard opens it itself.
        if (!(error instanceof CommitError) && !isStatus(error, 401, 403, 404)) throw error;
        deps.logger.warn({ err: error, author }, 'could not open the version pull request as the person; opening it as Lyzard');
      }
    }
    pull ??= await openVersionPull(octokit, octokit, release, planned, pr, author, m);
  } catch (error) {
    if (isStatus(error, 422)) {
      // A retry after a crash finds the pull request this job already opened: carry on with it.
      pull = await adoptPull(octokit, repoOf(release), branchOf(release.tag), planned).catch(() => null);
      if (!pull) return stop(m.release.reasons.branchExists(branchOf(release.tag)));
    } else if (error instanceof CommitError || isStatus(error, 403, 404)) {
      return stop(m.release.reasons.refused);
    } else {
      throw error;
    }
  }
  await deps.jobs.enqueue(releaseJob(installationId, pr, { ...watch, pull }, RELEASE_POLL_MS));
  await setStatus(context, info, group.id, { state: 'running', message: '', commitSha: null });
  return m.release.opened(where, release.tag, pull.number);
}

/** Why Lyzard leaves the merge to a person, `wait` to look again later, `mergedNow` when this look merged it, or `merged`. */
type MergeStep = 'wait' | 'merged' | 'mergedNow' | { handOff: string } | { stop: string };

async function mergeVersionPull(context: PrJobContext, watch: ReleaseWatch, m: Messages, pause: (ms: number) => Promise<void>): Promise<MergeStep> {
  const { octokit } = context;
  const { release, pull, author } = watch;
  if (!pull) return 'merged';
  const target: PrRef = { ...repoOf(release), number: pull.number };
  const info = await fetchPullRequest(octokit, target);
  if (info.state !== 'open') {
    const { data } = await octokit.rest.pulls.get({ ...repoOf(target), pull_number: target.number });
    return data.merged ? 'merged' : { stop: m.release.reasons.closed(pull.number) };
  }
  if (watch.handedOff) return 'wait';

  const reasons = m.release.reasons;
  const { config, error: configError } = await loadRepoConfig(octokit, target, info.defaultBranch);
  // An invalid file falls back to the defaults, which could undo a `merge.releases: false` in it.
  if (configError !== null) return { handOff: reasons.badConfig };
  if (!config.merge.releases) return { handOff: reasons.notAllowed };
  if (info.labels.includes(config.merge.hold_label) || info.draft) return { handOff: reasons.held };
  // Only the commit Lyzard wrote, into the branch it was written for.
  if (info.headSha !== pull.headSha || info.baseRef !== info.defaultBranch) return { handOff: reasons.moved };
  const checks = await checksVerdict(octokit, target, info.headSha);
  if (checks === 'pending') return 'wait';
  if (checks === 'failed') return { handOff: reasons.checksFailed };
  const ready = await mergeState(octokit, target, pause);
  if (!READY_STATES.has(ready)) return ['dirty', 'blocked', 'behind'].includes(ready) ? { handOff: reasons.notMergeable } : 'wait';
  // The access may be gone since the person asked.
  if (!(await hasWriteAccess(octokit, target, author))) return { handOff: reasons.noAccess };
  try {
    await octokit.rest.pulls.merge({ ...repoOf(target), pull_number: target.number, sha: pull.headSha, merge_method: config.merge.method });
  } catch (error) {
    if (isStatus(error, 409)) return 'wait';
    if (isStatus(error, 403, 405, 422)) return { handOff: reasons.notMergeable };
    throw error;
  }
  await octokit.rest.git.deleteRef({ ...repoOf(target), ref: `heads/${branchOf(release.tag)}` }).catch(() => undefined);
  return 'mergedNow';
}

/** The tag exists: brings bun.lock to it when that is all it needs, or runs the failed jobs again. */
async function resumeCi(context: PrJobContext, info: PullRequestInfo, watch: ReleaseWatch, commitSha: string, m: Messages): Promise<{ body: string; status: ActionStatus }> {
  const { octokit, pr } = context;
  const { release, author } = watch;
  const where = `${release.owner}/${release.repo}`;
  const lock = await getLargeFileText(octokit, pr, 'bun.lock', info.headSha);
  let note = '';
  if (lock !== null) {
    const packageJson = await getFileText(octokit, release, 'package.json', commitSha);
    const relocked = packageJson === null ? null : relockBun(lock, release, commitSha, packageJson);
    if (relocked === null) note = m.release.lockByHand;
    else if (relocked !== lock) {
      try {
        const change: FileChange = {
          path: 'bun.lock',
          transform: (content) => (content === lock ? { ok: true, content: relocked } : { ok: false, reason: 'the lockfile changed in the meantime' }),
        };
        const commit = await commitChanges(octokit, pr, info.headRef, [change], `Lock ${release.name} ${release.tag}\n\nRequested by ${author}, applied by Lyzard.`);
        return { body: m.release.locked(where, release.tag, commit.sha.slice(0, 7), commit.url), status: { state: 'done', message: '', commitSha: commit.sha } };
      } catch (error) {
        if (!(error instanceof CommitError)) throw error;
        note = m.release.lockByHand;
      }
    }
  }
  const { data } = await octokit.rest.actions.listWorkflowRunsForRepo({ ...repoOf(pr), head_sha: info.headSha, per_page: 50 });
  const failed = data.workflow_runs.filter((run) => run.status === 'completed' && ['failure', 'timed_out', 'startup_failure'].includes(run.conclusion ?? ''));
  if (failed.length === 0) return { body: [m.release.released(where, release.tag), note].filter(Boolean).join('\n\n'), status: { state: 'done', message: '', commitSha: null } };
  try {
    for (const run of failed) await octokit.rest.actions.reRunWorkflowFailedJobs({ ...repoOf(pr), run_id: run.id });
  } catch (error) {
    if (!isStatus(error, 403, 409, 422)) throw error;
    return { body: [m.release.released(where, release.tag), note].filter(Boolean).join('\n\n'), status: { state: 'failed', message: m.actionReasons.rerunRefused, commitSha: null } };
  }
  return { body: [m.release.rerun(where, release.tag), note].filter(Boolean).join('\n\n'), status: { state: 'done', message: '', commitSha: null } };
}

/** The job of a release died: frees its checkbox so it can be ticked again. */
export async function abandonRelease(context: PrJobContext, watch: ReleaseWatch): Promise<void> {
  const info = await fetchPullRequest(context.octokit, context.pr);
  const { config } = await loadRepoConfig(context.octokit, context.pr, info.defaultBranch);
  const message = messagesFor(config.language).release.reasons.crashed;
  await setStatus(context, info, watch.groupId, { state: 'failed', message, commitSha: null });
}

export interface ReleaseOptions {
  now?: number;
  /** Pause between polls of GitHub's mergeability. */
  wait?: (ms: number) => Promise<void>;
}

const defaultWait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One look at a release in progress: merges the version pull request once its checks pass, waits for the other
 * repository to publish the tag, then gets the CI of the pull request that needed it going again. Queues itself
 * until it ends; the queue keeps it across restarts. Lyzard never creates the tag: what goes in it (a build, say)
 * is up to that repository's own release workflow.
 */
export async function runRelease(context: PrJobContext, watch: ReleaseWatch, options: ReleaseOptions = {}): Promise<void> {
  const { octokit, pr, installationId } = context;
  const deps: AppDeps = context.deps;
  if (installationId === undefined) throw new Error('a release needs the installation of its pull request');
  const now = options.now ?? Date.now();
  const { release } = watch;
  const where = `${release.owner}/${release.repo}`;
  const log = deps.logger.child({ pr: prKey(pr), job: 'release', release: `${where}@${release.tag}` });
  const info = await fetchPullRequest(octokit, pr);
  if (info.state !== 'open') {
    log.info('the pull request that needed the release is closed; leaving it');
    return;
  }
  const { config } = await loadRepoConfig(octokit, pr, info.defaultBranch);
  const m = messagesFor(config.language);
  const say = async (body: string): Promise<void> => {
    await octokit.rest.issues.createComment({ ...repoOf(pr), issue_number: pr.number, body });
  };
  const fail = async (reason: string): Promise<void> => {
    await setStatus(context, info, watch.groupId, { state: 'failed', message: reason, commitSha: null });
    await say(m.release.stopped(where, release.tag, reason));
  };

  const commitSha = await tagCommit(octokit, release, release.tag);
  if (commitSha !== null) {
    const packageJson = await getFileText(octokit, release, 'package.json', commitSha);
    let tagged: unknown = null;
    try {
      tagged = (JSON.parse(packageJson ?? '') as { version?: unknown }).version;
    } catch {
      // not JSON: handled as a wrong tag below
    }
    if (tagged !== tagVersion(release.tag)) return fail(m.release.reasons.wrongTag);
    const { body, status } = await resumeCi(context, info, watch, commitSha, m);
    await setStatus(context, info, watch.groupId, status);
    await say(body);
    log.info({ polls: watch.polls, commit: status.commitSha }, 'release finished');
    return;
  }

  const step = await mergeVersionPull(context, watch, m, options.wait ?? defaultWait);
  if (typeof step === 'object' && 'stop' in step) return fail(step.stop);
  let next: ReleaseWatch = { ...watch, polls: watch.polls + 1 };
  if (typeof step === 'object') {
    log.info({ reason: step.handOff }, 'the version pull request is left to a person');
    await say(m.release.handedOff(where, release.tag, watch.pull!.number, step.handOff));
    next = { ...next, handedOff: true, deadline: now + RELEASE_HANDOFF_LIMIT_MS };
  } else if (step === 'mergedNow') {
    // Waiting for the tag gets its own time, however long the merge took.
    next = { ...next, deadline: now + RELEASE_LIMIT_MS };
  } else if (now >= watch.deadline) {
    return fail(step === 'merged' ? m.release.reasons.noTag : m.release.reasons.timeout);
  }
  await deps.jobs.enqueue(releaseJob(installationId, pr, next, next.handedOff ? RELEASE_HANDOFF_POLL_MS : RELEASE_POLL_MS));
}
