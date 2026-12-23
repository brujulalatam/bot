import picomatch from 'picomatch';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

const SeveritySchema = z.enum(['critical', 'major', 'minor', 'nit']);
const TierSchema = z.enum(['fast', 'balanced', 'deep']);
/** `auto` lets the router pick from the size and risk of the change (see `@/routing/router`). */
const ModelChoiceSchema = z.enum(['auto', 'fast', 'balanced', 'deep']);
const EffortChoiceSchema = z.enum(['auto', 'low', 'medium', 'high', 'xhigh', 'max']);

export const RepoConfigSchema = z
  .object({
    /** Language of everything Lyzard writes on GitHub. */
    language: z.enum(['en', 'es']).default('en'),
    review: z
      .object({
        enabled: z.boolean().default(true),
        /** Review automatically when a PR opens or gets new commits. Off = only on `@lyzard review`. */
        auto: z.boolean().default(true),
        drafts: z.boolean().default(false),
        model: ModelChoiceSchema.default('auto'),
        effort: EffortChoiceSchema.default('auto'),
        min_severity: SeveritySchema.default('minor'),
        max_findings: z.number().int().min(1).max(30).default(15),
        inline_comments: z.boolean().default(true),
        inline_min_severity: SeveritySchema.default('major'),
        /** Severities that make the "Lyzard" check run fail (mark it required to block merges). */
        block_on: z.array(SeveritySchema).default(['critical']),
        ignore_paths: z.array(z.string()).default([]),
        ignore_authors: z.array(z.string()).default([]),
        /** Base branch globs to review. Empty = every branch. */
        branches: z.array(z.string()).default([]),
        skip_label: z.string().default('lyzard-skip'),
        /** Characters of diff + file contents sent to Claude per review (cost cap). */
        max_context_chars: z.number().int().min(20_000).max(3_000_000).default(400_000),
        /** After a push, send only the files changed since the last review; the others keep their findings. */
        incremental: z.boolean().default(true),
        /** Show large changed files as the changed code plus an outline of the rest, not whole. */
        excerpts: z.boolean().default(true),
      })
      .prefault({}),
    summary: z
      .object({
        /** Add a summary + walkthrough section to the PR description (the author's text is kept). */
        enabled: z.boolean().default(true),
      })
      .prefault({}),
    ci: z
      .object({
        enabled: z.boolean().default(true),
        model: ModelChoiceSchema.default('auto'),
        effort: EffortChoiceSchema.default('auto'),
        /** Push fixes for code-caused CI failures without waiting for a checkbox. */
        autofix: z.boolean().default(false),
        max_autofix_attempts: z.number().int().min(0).max(5).default(2),
      })
      .prefault({}),
    chat: z
      .object({
        enabled: z.boolean().default(true),
        model: ModelChoiceSchema.default('auto'),
        effort: EffortChoiceSchema.default('auto'),
        /** Who may talk to Lyzard. `write` = collaborators with write access (protects your API budget). */
        allow: z.enum(['write', 'anyone']).default('write'),
      })
      .prefault({}),
    project: z
      .object({
        model: ModelChoiceSchema.default('auto'),
        effort: EffortChoiceSchema.default('auto'),
        /** Characters of code a whole-project review reads (cost cap); the most important files first. */
        max_context_chars: z.number().int().min(50_000).max(3_000_000).default(1_200_000),
        /** Extra globs left out of whole-project reviews (review.ignore_paths applies too). */
        ignore_paths: z.array(z.string()).default([]),
      })
      .prefault({}),
    routing: z
      .object({
        /** Most capable (and expensive) tier Lyzard may use for this repository, escalations included. */
        max_tier: TierSchema.default('deep'),
        /** Extra globs treated as security-sensitive, which routes their changes to the deepest tier. */
        sensitive_paths: z.array(z.string()).default([]),
      })
      .prefault({}),
    graph: z
      .object({
        /**
         * Map the repository's code (definitions, imports, references) so reviews also see the code
         * outside the pull request that uses what it changes.
         */
        enabled: z.boolean().default(true),
        /** Most source files in the map; bigger repositories keep the shallowest paths. */
        max_files: z.number().int().min(50).max(20_000).default(3000),
      })
      .prefault({}),
    security: z
      .object({
        /**
         * Run security scanners (SAST, secrets, CI/CD, IaC, containers, dependencies) on the changed
         * files before each review. Their results reach Claude as leads to confirm; vulnerable or
         * suspicious new dependencies become findings of their own.
         */
        enabled: z.boolean().default(true),
        /** `changed_lines` keeps results on the lines the pull request touches; `changed_files`, anywhere in its files. */
        scope: z.enum(['changed_lines', 'changed_files']).default('changed_lines'),
        /** Tools to leave out, by id (see docs/security-scanners.md). */
        skip_tools: z.array(z.string()).default([]),
        /** Globs the scanners skip, on top of review.ignore_paths. */
        ignore_paths: z.array(z.string()).default([]),
        /** Look up the dependencies the pull request adds or updates in vulnerability databases. */
        dependencies: z.boolean().default(true),
        /** Inspect the npm and PyPI packages the pull request adds or updates for malicious code. */
        malicious_packages: z.boolean().default(true),
        /** Most packages inspected per review (each one is downloaded and analyzed). */
        max_package_checks: z.number().int().min(0).max(50).default(10),
        /** Also read GitHub's code scanning alerts and dependency review, where the repository has them. */
        github_alerts: z.boolean().default(true),
      })
      .prefault({}),
    merge: z
      .object({
        /**
         * Merge the pull request once Lyzard's review of its head commit holds nothing back and every
         * check passed. Only same-repository pull requests by collaborators with write access.
         */
        auto: z.boolean().default(false),
        method: z.enum(['merge', 'squash', 'rebase']).default('merge'),
        /** Delete the head branch after merging (never the default branch). */
        delete_branch: z.boolean().default(true),
        /**
         * Open finding severities that keep a pull request from being merged automatically. Every
         * severity by default: a pull request merges once the changes Lyzard asked for are made
         * (pushed, or applied with its checkboxes) and a review of the new head finds nothing open.
         */
        hold_on: z.array(SeveritySchema).default(['critical', 'major', 'minor', 'nit']),
        /** Pull requests with this label are never merged automatically. */
        hold_label: z.string().min(1).default('lyzard-hold'),
        /**
         * Merge the version pull request Lyzard opens here when a person with write access to this
         * repository asks for a release another repository needs. Off: Lyzard opens it, a person merges it.
         */
        releases: z.boolean().default(true),
      })
      .prefault({}),
    cleanup: z
      .object({
        /**
         * Delete the branch of every merged pull request, merged by Lyzard or by hand, plus a daily
         * sweep of branches merged earlier. Never the default branch, a protected branch, a branch
         * with commits after the merge, or one another open pull request comes from.
         */
        merged_branches: z.boolean().default(false),
      })
      .prefault({}),
    dashboard: z
      .object({
        /** Move the dashboard comment to the bottom after a new push when it got buried. */
        reposition: z.boolean().default(true),
      })
      .prefault({}),
    /** Natural-language checks evaluated on every review ("Checks & automations"). */
    checks: z
      .array(z.object({ name: z.string().min(1), instructions: z.string().min(1) }))
      .max(15)
      .default([]),
    /** Extra review guidelines, added to `.lyzard/rules/*.md`. */
    rules: z.string().default(''),
    /** Repository docs Claude reads as guidelines. */
    context_files: z
      .array(z.string())
      .default(['CLAUDE.md', 'AGENTS.md', '.github/copilot-instructions.md', 'CONTRIBUTING.md']),
  })
  .prefault({});

export type RepoConfig = z.infer<typeof RepoConfigSchema>;

/** Router preferences for one task section of the config. */
export function routePreferences(
  config: RepoConfig,
  task: 'review' | 'ci' | 'chat' | 'project',
): { tier: RepoConfig['review']['model']; effort: RepoConfig['review']['effort']; maxTier: RepoConfig['routing']['max_tier'] } {
  return { tier: config[task].model, effort: config[task].effort, maxTier: config.routing.max_tier };
}

export const CONFIG_PATHS = ['.lyzard.yml', '.lyzard.yaml', '.github/lyzard.yml', '.github/lyzard.yaml'];
export const RULES_DIR = '.lyzard/rules';
/** The repository's own Opengrep rules, run with Lyzard's by the security scan. */
export const OPENGREP_RULES_DIR = '.lyzard/opengrep';

/** Generated, vendored and lock files nobody wants reviewed. */
export const DEFAULT_IGNORED_PATHS = [
  '**/package-lock.json',
  '**/npm-shrinkwrap.json',
  '**/pnpm-lock.yaml',
  '**/yarn.lock',
  '**/bun.lock',
  '**/bun.lockb',
  '**/Cargo.lock',
  '**/poetry.lock',
  '**/uv.lock',
  '**/Pipfile.lock',
  '**/go.sum',
  '**/composer.lock',
  '**/Gemfile.lock',
  '**/*.min.js',
  '**/*.min.css',
  '**/*.map',
  '**/*.snap',
  '**/__snapshots__/**',
  '**/dist/**',
  '**/build/**',
  '**/vendor/**',
  '**/node_modules/**',
  '**/*.generated.*',
  '**/*.pb.go',
  '**/*.svg',
];

export function defaultRepoConfig(): RepoConfig {
  return RepoConfigSchema.parse({});
}

export interface ParsedRepoConfig {
  config: RepoConfig;
  error: string | null;
}

/** Parses `.lyzard.yml`; an invalid file falls back to defaults and reports why. */
export function parseRepoConfig(yamlText: string | null): ParsedRepoConfig {
  if (yamlText === null || yamlText.trim() === '') return { config: defaultRepoConfig(), error: null };
  let raw: unknown;
  try {
    raw = parseYaml(yamlText) ?? {};
  } catch (error) {
    return { config: defaultRepoConfig(), error: (error as Error).message.split('\n')[0] ?? 'YAML error' };
  }
  const parsed = RepoConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    return { config: defaultRepoConfig(), error: detail };
  }
  return { config: parsed.data, error: null };
}

export function createPathFilter(config: RepoConfig): (path: string) => boolean {
  const ignored = picomatch([...DEFAULT_IGNORED_PATHS, ...config.review.ignore_paths], { dot: true });
  return (path) => !ignored(path);
}

export function matchesBranch(config: RepoConfig, baseBranch: string): boolean {
  if (config.review.branches.length === 0) return true;
  return picomatch(config.review.branches)(baseBranch);
}
