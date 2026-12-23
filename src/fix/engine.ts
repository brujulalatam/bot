import { z } from 'zod';
import { EditSchema, editablePath, restoreEdit, validateEdits } from '@/ci/engine';
import { defuseTags, numberLines, promptAttribute, redactSecrets, truncate } from '@/core/text';
import { type SearchReplaceEdit, applySearchReplace } from '@/diff/edits';
import type { FixOption, FixOutcome, FixProblem, PreparedChange } from '@/fix/store';
import { unifiedDiff } from '@/fixes/workflow-hardening';
import type { ContextDoc } from '@/github/repo-context';
import { LANGUAGE_NAMES, type Language, SEVERITY_RANK } from '@/i18n/messages';
import type { LlmClient, ModelChoice, Usage } from '@/llm/client';
import { FIX_OPTIONS_SYSTEM_PROMPT, FIX_SYSTEM_PROMPT } from '@/llm/prompts';
import { renderTree } from '@/project/collect';
import { type ProjectFinding, docsSection } from '@/project/engine';

const OptionSchema = z.object({
  title: z.string().describe('A short imperative: what this option does.'),
  detail: z.string().describe('One or two sentences: what it changes and what it costs or risks.'),
});

export const FixOutputSchema = z.object({
  fixes: z.array(
    z.object({
      finding_id: z.string(),
      status: z.enum(['fixed', 'human', 'not_a_problem']),
      edits: z.array(EditSchema).describe('The changes, in order; empty unless status is fixed.'),
      covered_by: z
        .string()
        .nullable()
        .describe('Only for a fixed finding without edits: the id of an earlier finding in this answer whose edits fix it too.'),
      note: z.string().describe('One or two sentences: what the fix changes, or why it is left to a person or is not a problem.'),
      options: z
        .array(OptionSchema)
        .describe('Only with status human: two or three different ways to resolve it, for a person to pick one; empty otherwise.'),
    }),
  ),
});

/** Options for findings left to a person without asking for a fix: those in files CI or the build run. */
export const FixOptionsOutputSchema = z.object({
  findings: z.array(z.object({ finding_id: z.string(), options: z.array(OptionSchema) })),
});

export type FixOptionsOutput = z.infer<typeof FixOptionsOutputSchema>;

export type FixOutput = z.infer<typeof FixOutputSchema>;

/** Characters of finding files one request carries; the files they depend on fill the rest. */
export const PART_FINDING_CHARS = 160_000;
/** Characters of files one request carries in all. */
export const PART_CHARS = 240_000;
/** Findings one request fixes at most: the answer has to fit the output budget. */
export const PART_MAX_FINDINGS = 10;
/** Characters of the repository tree shown: enough to place new files next to their neighbours. */
const TREE_CHARS = 40_000;
const MAX_EDITS_PER_FINDING = 15;
const MAX_EDIT_CHARS_PER_FINDING = 30_000;
/** What the backend keeps of an option and of a prepared change's diff. */
const OPTION_TITLE_CHARS = 200;
const OPTION_DETAIL_CHARS = 800;
const CHANGE_DIFF_CHARS = 20_000;


/** An outcome decided by the worker; `note` is filled in by the job. */
export interface PlannedOutcome {
  findingId: string;
  status: FixOutcome['status'];
  note: string;
  problem?: FixProblem;
  /** Markdown Lyzard wrote itself (not the model), shown after the note as it is: a diff to apply by hand. */
  detail?: string;
  /** Only with `human`: ways to resolve it, for a person to pick one. */
  options?: FixOption[];
  /** Only with `human`: a change to files CI or the build run, for a person to read and apply. */
  change?: PreparedChange;
}

/** At most three options with a title, each within what the backend keeps. */
export function normalizeOptions(raw: ReadonlyArray<{ title: string; detail: string }> | undefined): FixOption[] {
  const options: FixOption[] = [];
  for (const item of raw ?? []) {
    const title = truncate(item.title.replace(/\s+/g, ' ').trim(), OPTION_TITLE_CHARS);
    if (!title) continue;
    options.push({ title, detail: truncate(item.detail.replace(/\s+/g, ' ').trim(), OPTION_DETAIL_CHARS) });
    if (options.length === 3) break;
  }
  return options;
}

const lf = (text: string): string => {
  const unix = text.replace(/\r\n/g, '\n');
  return unix.endsWith('\n') ? unix : `${unix}\n`;
};

/**
 * The diff a person reads before applying a change: every file it touches, in path order, new files
 * against /dev/null. Line endings and a missing final newline are not shown. Null when a file is too
 * big to compare. The apply job builds it again from the edits and commits only when it matches.
 */
export function changeDiff(before: Map<string, string>, after: Map<string, string>): string | null {
  const parts: string[] = [];
  for (const path of [...after.keys()].sort()) {
    const next = lf(after.get(path)!);
    if (!before.has(path)) {
      const lines = next.replace(/\n$/, '').split('\n');
      parts.push([`--- /dev/null`, `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)].join('\n'));
      continue;
    }
    const previous = lf(before.get(path)!);
    if (previous === next) continue;
    const diff = unifiedDiff(path, previous, next, 3);
    if (diff === null) return null;
    parts.push(diff);
  }
  return parts.length > 0 ? parts.join('\n') : null;
}

/**
 * Characters a diff cannot show as they are: carriage returns, other control characters but tab and
 * newline, and invisible or bidirectional format characters. A change a person approves by reading it
 * may not write them, or what they read would not be what is committed.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/u;

/**
 * By Unicode category, not a list: control, format, private-use, unassigned, separators but the space,
 * default-ignorable (variation selectors, tag characters, Hangul fillers), and the blank braille pattern.
 */
function hasHiddenCharacters(text: string): boolean {
  return HIDDEN.test(text.replace(/[\t\n]/g, ''));
}

/**
 * The edits applied to `before` (the files they touch, at the branch head), checked like any fix: paths
 * inside the repository, nothing shaped like a credential, every edit applying in order, and nothing
 * the diff a person reads would hide (`hasHiddenCharacters`). Null if not.
 */
export function applyEdits(edits: SearchReplaceEdit[], before: Map<string, string>): Map<string, string> | null {
  if (edits.some((edit) => edit.path.includes('\n') || [edit.path, edit.find, edit.replace].some(hasHiddenCharacters))) return null;
  if (!validateEdits(edits, before, safeRepoPath)) return null;
  const after = new Map(before);
  for (const edit of edits) {
    const applied = applySearchReplace(after.get(edit.path) ?? null, edit.find, edit.replace);
    if (!applied.ok) return null;
    after.set(edit.path, applied.content);
  }
  return after;
}

/**
 * A change the model wrote to files CI or the build run on their own, kept for a person to read and
 * apply instead of committed: only edits of files the request showed (or new files), that apply, and
 * whose diff fits and quotes nothing redactSecrets would hide. Null otherwise.
 */
export function prepareChange(
  edits: SearchReplaceEdit[],
  files: Map<string, string>,
  existing: Set<string>,
  shown: Set<string>,
  working: Map<string, string> = files,
): PreparedChange | null {
  // `files` holds the branch head (what the apply job reads); `working` also has the edits of earlier
  // fixes of this run, which are not on the branch: a file they create cannot be created again.
  const created = new Set<string>();
  for (const edit of edits) {
    if (edit.find === '') {
      if (existing.has(edit.path) || files.has(edit.path) || working.has(edit.path) || created.has(edit.path)) return null;
      created.add(edit.path);
    } else if (!shown.has(edit.path) && !created.has(edit.path)) return null;
  }
  // Against the branch head, like the apply job: a change that needs an earlier fix of the run does not apply.
  const before = new Map([...files].filter(([path]) => edits.some((edit) => edit.path === path)));
  const after = applyEdits(edits, before);
  const diff = after ? changeDiff(before, after) : null;
  if (!diff || diff.length > CHANGE_DIFF_CHARS || redactSecrets(diff) !== diff) return null;
  return { diff, edits: edits.map(({ path, find, replace }) => ({ path, find, replace })) };
}

export interface FixPart {
  findings: ProjectFinding[];
  /** Files the request shows, finding files first. */
  paths: string[];
}

/** Most severe first, then by file and line, so the findings that matter most get fixed first. */
export function orderFindings(findings: ProjectFinding[]): ProjectFinding[] {
  return [...findings].sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.path.localeCompare(b.path) || a.startLine - b.startLine,
  );
}

/**
 * Splits the findings into requests. Findings of one file stay together; each request also carries
 * the files its findings' files depend on and are used by (tests first), within the budget.
 */
export function planParts(
  findings: ProjectFinding[],
  sizeOf: (path: string) => number,
  related: (path: string) => string[],
): { parts: FixPart[]; tooLarge: ProjectFinding[] } {
  const byPath = new Map<string, ProjectFinding[]>();
  for (const finding of orderFindings(findings)) byPath.set(finding.path, [...(byPath.get(finding.path) ?? []), finding]);
  const parts: FixPart[] = [];
  const tooLarge: ProjectFinding[] = [];
  let current: FixPart | null = null;
  let currentChars = 0;
  for (const [path, group] of byPath) {
    const size = sizeOf(path);
    if (size > PART_FINDING_CHARS) {
      tooLarge.push(...group);
      continue;
    }
    for (let start = 0; start < group.length; start += PART_MAX_FINDINGS) {
      const slice = group.slice(start, start + PART_MAX_FINDINGS);
      const fits = current && currentChars + (current.paths.includes(path) ? 0 : size) <= PART_FINDING_CHARS && current.findings.length + slice.length <= PART_MAX_FINDINGS;
      if (!fits) {
        current = { findings: [], paths: [] };
        currentChars = 0;
        parts.push(current);
      }
      current!.findings.push(...slice);
      if (!current!.paths.includes(path)) {
        current!.paths.push(path);
        currentChars += size;
      }
    }
  }
  for (const part of parts) {
    let chars = part.paths.reduce((total, path) => total + sizeOf(path), 0);
    const candidates = part.paths.flatMap(related).sort((a, b) => Number(isTest(b)) - Number(isTest(a)));
    for (const path of candidates) {
      if (part.paths.includes(path)) continue;
      const size = sizeOf(path);
      if (size <= 0 || chars + size > PART_CHARS) continue;
      part.paths.push(path);
      chars += size;
    }
  }
  return { parts, tooLarge };
}

const isTest = (path: string): boolean => /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[a-z]+$/i.test(path);

export interface FixPartInput {
  repository: string;
  branch: string;
  headSha: string;
  reviewedSha: string | null;
  findings: ProjectFinding[];
  /** The files shown, at their current state (after the edits of earlier parts). */
  files: Map<string, string>;
  tree: string[];
  rules: ContextDoc[];
  docs: ContextDoc[];
  language: Language;
  /** The option a person picked for the one finding of this request. */
  chosen?: { findingId: string; title: string; detail: string } | null;
}

function findingBlock(finding: ProjectFinding, chosen?: FixPartInput['chosen']): string {
  const lines = finding.endLine > finding.startLine ? `${finding.startLine}-${finding.endLine}` : String(finding.startLine);
  const pick = chosen && chosen.findingId === finding.id ? `<chosen_option>\n<title>${defuseTags(chosen.title)}</title>\n${defuseTags(chosen.detail)}\n</chosen_option>` : '';
  return [
    `<finding id="${promptAttribute(finding.id)}" severity="${finding.severity}" category="${finding.category}" path="${promptAttribute(finding.path)}" lines="${lines}">`,
    `<title>${defuseTags(finding.title)}</title>`,
    defuseTags(finding.explanation),
    `Recommendation: ${defuseTags(finding.recommendation)}`,
    pick,
    '</finding>',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

/** Rules, docs and the tree lead (the same for every request of one fix, so the cache serves them). */
export function buildFixPrompt(input: FixPartInput): { context: string; prompt: string } {
  const tree = renderTree(input.tree.map(promptAttribute));
  const context = [
    docsSection('repository_rules', input.rules),
    docsSection('repository_docs', input.docs),
    `<repository name="${promptAttribute(input.repository)}" branch="${promptAttribute(input.branch)}" commit="${promptAttribute(input.headSha)}" />`,
    `<repository_tree>\n${tree.length > TREE_CHARS ? `${tree.slice(0, TREE_CHARS)}\n…` : tree}\n</repository_tree>`,
  ]
    .filter((section) => section !== '')
    .join('\n\n');
  const files = [...input.files]
    .map(([path, content]) => `<file path="${promptAttribute(path)}">\n${defuseTags(numberLines(content.replace(/\r\n/g, '\n')))}\n</file>`)
    .join('\n');
  const reviewed = input.reviewedSha && input.reviewedSha !== input.headSha ? ` The audit read commit ${input.reviewedSha.slice(0, 12)}; the branch has moved since.` : '';
  const chosen = input.chosen ? ' A person picked how to resolve the finding with <chosen_option>: carry that option out.' : '';
  const prompt = [
    `<task>\nFix these ${input.findings.length} finding(s) of the audit.${reviewed}${chosen} Answer for every finding, in the order given.\nWrite all human-readable text in ${LANGUAGE_NAMES[input.language]}.\n</task>`,
    `<findings>\n${input.findings.map((finding) => findingBlock(finding, input.chosen)).join('\n')}\n</findings>`,
    files,
  ].join('\n\n');
  return { context, prompt };
}

/** A path inside the repository: relative, without `..` or empty segments, backslashes or the .git folder. */
export function safeRepoPath(path: string): boolean {
  return path !== '' && !path.startsWith('/') && !path.includes('\\') && !path.split('/').some((part) => part === '..' || part === '' || part === '.') && !/^\.git(\/|$)/i.test(path);
}

/**
 * Files CI or the build runs or reads on their own: workflows and other CI configuration, build files
 * of every ecosystem, git hooks and submodules, package manager settings, manifests that run code or
 * pin what is installed, and lockfiles. The fix branch lives in the repository, so its checks run with
 * the repository's secrets: changes to these are left to a person. package.json is checked field by
 * field instead (`changesPackageBehaviour`), so dependency version bumps still go through.
 */
const CI_DIRS = ['.github', '.circleci', '.husky', '.buildkite', '.devcontainer', '.gitlab', '.yarn', '.cargo', '.mvn', 'gradle/wrapper', '.config/dotnet-tools.json'];
const CI_FILES = [
  // CI and task runners
  'action.yml', 'action.yaml', '.gitlab-ci.yml', '.gitlab-ci.yaml', 'jenkinsfile', 'azure-pipelines.yml', 'azure-pipelines.yaml',
  'bitbucket-pipelines.yml', '.travis.yml', 'appveyor.yml', '.drone.yml', 'cloudbuild.yaml', 'cloudbuild.yml', 'buildspec.yml',
  '.pre-commit-config.yaml', 'lefthook.yml', 'lefthook.yaml', 'makefile', 'gnumakefile', 'justfile', 'taskfile.yml', 'taskfile.yaml',
  'rakefile', 'earthfile', 'tiltfile', 'skaffold.yaml', 'turbo.json', 'nx.json', 'lerna.json',
  // git
  '.gitmodules', '.gitattributes', '.envrc',
  // package managers
  '.npmrc', '.yarnrc', '.yarnrc.yml', '.pnpmfile.cjs', '.pnpmfile.js', 'pnpm-workspace.yaml', 'bunfig.toml', '.pypirc', 'pip.conf',
  'nuget.config', '.bazelrc', 'workspace', 'workspace.bazel', 'module.bazel',
  // manifests that run code or decide what is installed
  'setup.py', 'setup.cfg', 'pyproject.toml', 'conftest.py', 'tox.ini', 'noxfile.py', 'requirements.txt', 'pipfile',
  'build.rs', 'cargo.toml', 'go.mod', 'gemfile', 'pom.xml', 'mvnw', 'mvnw.cmd', 'gradlew', 'gradlew.bat',
  'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradle.properties', 'build.sbt', 'composer.json',
  'mix.exs', 'rebar.config', 'directory.build.props', 'directory.build.targets', 'global.json',
  // lockfiles
  'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'cargo.lock', 'poetry.lock',
  'uv.lock', 'pipfile.lock', 'go.sum', 'composer.lock', 'gemfile.lock', 'flake.lock', 'mix.lock', 'packages.lock.json',
];

/**
 * The paths a report fix may write once the checks in `normalizeFixPart` passed: the default rule
 * (`editablePath`), plus a `package.json` in a directory that rule accepts, which only gets that far
 * with dependency versions changed (`changesPackageBehaviour`); every other CI or build file went to a person.
 */
export function fixablePath(path: string): boolean {
  if (editablePath(path)) return true;
  const parts = path.split('/');
  if (parts.at(-1)?.toLowerCase() !== 'package.json') return false;
  return editablePath([...parts.slice(0, -1), 'package.data'].join('/'));
}

export function isCiPath(path: string): boolean {
  const lower = path.toLowerCase();
  const name = lower.slice(lower.lastIndexOf('/') + 1);
  if (CI_DIRS.some((dir) => lower === dir || lower.startsWith(`${dir}/`) || lower.includes(`/${dir}/`) || lower.endsWith(`/${dir}`))) return true;
  if (CI_FILES.includes(name)) return true;
  return /^(dockerfile|containerfile)(\..*)?$|\.dockerfile$|^(docker-)?compose(\..*)?\.ya?ml$|^requirements[^/]*\.(txt|in)$|\.(csproj|fsproj|vbproj|props|targets|gemspec|nimble|cabal)$/.test(name);
}

const DEPENDENCY_MAPS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

const VERSION = String.raw`v?(?:\d+|[xX*])(?:\.(?:\d+|[xX*])){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?`;
const COMPARATOR = new RegExp(`^(?:\\^|~|>=|<=|>|<|=)?${VERSION}$`);
const DIST_TAG = /^[a-z][a-z0-9-]{0,39}$/i;

/**
 * A registry version, range or dist tag (`^1.2.3`, `>=2 <3`, `1.x`, `1.0.0 - 2.0.0`, `latest`), by a
 * strict grammar: nothing npm would read as a git, file, link, tarball, URL, alias or workspace spec.
 */
export function isVersionSpec(value: unknown): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return false;
  // npm reads a spec ending in /[.](?:tgz|tar.gz|tar)$/i (any character between tar and gz) as a tarball
  // file: refuse .tgz and .tar anywhere, which is stricter.
  if (/[.](?:tgz|tar)/i.test(value)) return false;
  if (DIST_TAG.test(value)) return true;
  return value.split('||').every((set) => {
    const tokens = set.trim().split(/\s+/);
    if (tokens.length === 3 && tokens[1] === '-') return COMPARATOR.test(tokens[0]!) && COMPARATOR.test(tokens[2]!);
    return tokens.length > 0 && tokens.every((token) => COMPARATOR.test(token));
  });
}

/**
 * Whether the edits change package.json in any way other than registry versions of dependencies it
 * already lists: scripts, overrides, resolutions, workspaces, the package manager, new dependencies or
 * specs that are not registry versions. Also true when the file stops parsing.
 */
function changesPackageBehaviour(edits: SearchReplaceEdit[], files: Map<string, string>): boolean {
  const paths = new Set(edits.filter((edit) => /(^|\/)package\.json$/i.test(edit.path)).map((edit) => edit.path));
  for (const path of paths) {
    let content = files.get(path) ?? null;
    if (content === null) return true;
    const before = parseObject(content);
    for (const edit of edits.filter((item) => item.path === path)) {
      const applied = applySearchReplace(content, edit.find, edit.replace);
      if (!applied.ok) return false;
      content = applied.content;
    }
    const after = parseObject(content);
    if (!before || !after) return true;
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of keys) {
      if (!DEPENDENCY_MAPS.includes(key)) {
        if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) return true;
        continue;
      }
      const was = (before[key] ?? {}) as Record<string, unknown>;
      const now = (after[key] ?? {}) as Record<string, unknown>;
      if (typeof was !== 'object' || typeof now !== 'object' || Array.isArray(was) || Array.isArray(now)) return true;
      for (const [name, spec] of Object.entries(now)) {
        if (was[name] === spec) continue;
        if (!Object.hasOwn(was, name) || !isVersionSpec(spec)) return true;
      }
    }
  }
  return false;
}

const DOCKER_FILE = /^(dockerfile|containerfile)(\..*)?$|\.dockerfile$|^(docker-)?compose(\..*)?\.ya?ml$/i;
/** package.json maps from a package name to the version that is installed. */
const VERSION_MAPS = [...DEPENDENCY_MAPS, 'overrides', 'resolutions'];

/**
 * Whether a person must read these edits before Lyzard pushes them, even to a branch of their own. Opening
 * a pull request already runs the repository's CI, with its secrets, on what the edits say; a review comes
 * later. So only changes that add nothing for CI to run go out at once: ordinary files, container files, and
 * a package.json whose dependencies, overrides or resolutions are removed or set to registry versions.
 * Workflows, scripts, new packages, hand-written lockfiles and every other build file are read first.
 */
export function needsReading(edits: SearchReplaceEdit[], files: Map<string, string>): boolean {
  const after = applyEdits(edits, files);
  if (!after) return true;
  return [...new Set(edits.map((edit) => edit.path))].some((path) => {
    if (editablePath(path)) return false;
    const name = path.slice(path.lastIndexOf('/') + 1);
    if (DOCKER_FILE.test(name)) return /(^|\/)\.[^/]+\//.test(path);
    return name !== 'package.json' || !onlyVersions(files.get(path) ?? '', after.get(path) ?? '');
  });
}

function onlyVersions(before: string, after: string): boolean {
  const was = parseObject(before);
  const now = parseObject(after);
  if (!was || !now) return false;
  return [...new Set([...Object.keys(was), ...Object.keys(now)])].every((key) => {
    if (JSON.stringify(was[key]) === JSON.stringify(now[key])) return true;
    if (!VERSION_MAPS.includes(key)) return false;
    const old = (was[key] ?? {}) as Record<string, unknown>;
    const current = now[key] ?? {};
    if (typeof current !== 'object' || Array.isArray(current)) return false;
    return Object.entries(current).every(([name, spec]) => {
      if (JSON.stringify(old[name]) === JSON.stringify(spec)) return true;
      // A package the project did not have can bring an install script of its own.
      return isVersionSpec(spec) && (Object.hasOwn(old, name) || !DEPENDENCY_MAPS.includes(key));
    });
  });
}

function parseObject(content: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(content);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface PartResult {
  outcomes: PlannedOutcome[];
  /** Edits of each fixed finding, in the order they apply. */
  changes: Array<{ finding: ProjectFinding; edits: SearchReplaceEdit[] }>;
  /** The files after this part's edits (every file the repository has, as far as the fix knows). */
  working: Map<string, string>;
}

/**
 * Keeps each finding's edits only if they apply, in order, to the code the earlier fixes left, touch
 * only files the request showed (or create a file that does not exist), stay out of `.github/` and
 * add nothing shaped like a credential. A finding whose edits fail gets no change at all.
 */
export function normalizeFixPart(
  output: FixOutput,
  findings: ProjectFinding[],
  shown: Set<string>,
  existing: Set<string>,
  working: Map<string, string>,
  /** The shown files at the branch head, which prepared changes are built against. */
  head: Map<string, string> = working,
): PartResult {
  const files = new Map(working);
  const answers = new Map<string, FixOutput['fixes'][number]>();
  for (const answer of output.fixes) if (!answers.has(answer.finding_id)) answers.set(answer.finding_id, answer);
  const outcomes: PlannedOutcome[] = [];
  const changes: PartResult['changes'] = [];
  const fixedWithEdits = new Set<string>();

  for (const finding of findings) {
    const answer = answers.get(finding.id);
    const fail = (problem: FixProblem, status: FixOutcome['status'] = 'failed') => outcomes.push({ findingId: finding.id, status, note: '', problem });
    if (!answer) {
      fail('no-answer');
      continue;
    }
    if (answer.status === 'human') {
      const options = normalizeOptions(answer.options);
      outcomes.push({ findingId: finding.id, status: 'human', note: answer.note.trim(), ...(options.length > 0 ? { options } : {}) });
      continue;
    }
    if (answer.status === 'not_a_problem') {
      outcomes.push({ findingId: finding.id, status: 'not-a-problem', note: answer.note.trim() });
      continue;
    }
    const edits = answer.edits.map(restoreEdit);
    if (edits.length === 0) {
      if (answer.covered_by && fixedWithEdits.has(answer.covered_by)) outcomes.push({ findingId: finding.id, status: 'fixed', note: answer.note.trim() });
      else fail('no-edits');
      continue;
    }
    const size = edits.reduce((total, edit) => total + edit.find.length + edit.replace.length, 0);
    if (edits.length > MAX_EDITS_PER_FINDING || size > MAX_EDIT_CHARS_PER_FINDING) {
      fail('too-large');
      continue;
    }
    if (!edits.every((edit) => safeRepoPath(edit.path))) {
      fail('outside-repository');
      continue;
    }
    if (edits.some((edit) => isCiPath(edit.path)) || changesPackageBehaviour(edits, files)) {
      // Never committed from the model: kept for a person to read and apply.
      const change = prepareChange(edits, head, existing, shown, files);
      if (change) outcomes.push({ findingId: finding.id, status: 'human', note: '', problem: 'prepared-change', change });
      else fail('ci-files', 'human');
      continue;
    }
    // A new file never replaces one that exists (the worker may not have been able to read it).
    if (edits.some((edit) => edit.find === '' && (existing.has(edit.path) || files.has(edit.path)))) {
      fail('existing-file');
      continue;
    }
    if (edits.some((edit) => edit.find !== '' && !shown.has(edit.path) && !(files.has(edit.path) && !existing.has(edit.path)))) {
      fail('unseen-file');
      continue;
    }
    const before = new Map([...files].filter(([path]) => edits.some((edit) => edit.path === path)));
    if (!validateEdits(edits, before, fixablePath)) {
      fail('did-not-apply');
      continue;
    }
    // The same function the commit applies them with, so what was validated is what gets committed.
    for (const edit of edits) {
      const applied = applySearchReplace(files.get(edit.path) ?? null, edit.find, edit.replace);
      if (applied.ok) files.set(edit.path, applied.content);
    }
    fixedWithEdits.add(finding.id);
    changes.push({ finding, edits });
    outcomes.push({ findingId: finding.id, status: 'fixed', note: answer.note.trim() });
  }
  return { outcomes, changes, working: files };
}

/**
 * Options for findings left to a person without a fix (in files CI or the build run on their own):
 * the model only proposes ways to resolve them, and writes nothing.
 */
export async function runOptionsPart(llm: LlmClient, input: FixPartInput, choice: ModelChoice): Promise<{ options: Map<string, FixOption[]>; usage: Usage }> {
  const { context, prompt } = buildFixPrompt(input);
  const { data, usage } = await llm.structured({
    label: 'fix-options',
    model: choice.model,
    schema: FixOptionsOutputSchema,
    system: FIX_OPTIONS_SYSTEM_PROMPT,
    context,
    prompt: prompt.replace(/^<task>\n[^\n]*/, `<task>\nPropose ways to resolve these ${input.findings.length} finding(s); do not change any file.`),
    effort: choice.effort,
  });
  const wanted = new Set(input.findings.map((finding) => finding.id));
  const options = new Map<string, FixOption[]>();
  for (const item of data.findings) {
    if (!wanted.has(item.finding_id) || options.has(item.finding_id)) continue;
    const normalized = normalizeOptions(item.options);
    if (normalized.length > 0) options.set(item.finding_id, normalized);
  }
  return { options, usage };
}

export interface FixPartRun extends PartResult {
  usage: Usage;
  /** Fixed findings whose edits were dropped: the router retries on a stronger model when there are any. */
  invalid: number;
}

export async function runFixPart(
  llm: LlmClient,
  input: FixPartInput,
  existing: Set<string>,
  working: Map<string, string>,
  choice: ModelChoice,
  head: Map<string, string> = working,
): Promise<FixPartRun> {
  const { data, usage } = await llm.structured({
    label: 'fix',
    model: choice.model,
    schema: FixOutputSchema,
    system: FIX_SYSTEM_PROMPT,
    ...buildFixPrompt(input),
    effort: choice.effort,
  });
  const result = normalizeFixPart(data, input.findings, new Set(input.files.keys()), existing, working, head);
  const invalid = result.outcomes.filter((outcome) => outcome.problem === 'did-not-apply' || outcome.problem === 'no-answer').length;
  return { ...result, usage, invalid };
}
