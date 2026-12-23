/** Package managers the sandbox knows, by the lockfile that gives them away. */
export type Manager = 'npm' | 'bun' | 'pnpm';

export interface Step {
  binary: string;
  args: string[];
}

const LOCKFILES: Array<{ name: string; manager: Manager | null }> = [
  { name: 'bun.lock', manager: 'bun' },
  { name: 'pnpm-lock.yaml', manager: 'pnpm' },
  { name: 'package-lock.json', manager: 'npm' },
  { name: 'npm-shrinkwrap.json', manager: 'npm' },
  { name: 'yarn.lock', manager: null },
  { name: 'bun.lockb', manager: null },
];

/** Scripts worth running on a change, in this order, when the root package.json has them. */
const CHECK_SCRIPTS = ['typecheck', 'lint', 'test', 'build'];

/** Without the hooks and programs a repository can have its package manager run (scripts, pnpmfile, `git` in .npmrc). */
export const LOCK_COMMAND: Record<Manager, Step> = {
  npm: { binary: 'npm', args: ['install', '--package-lock-only', '--ignore-scripts', '--git=git', '--no-audit', '--no-fund'] },
  bun: { binary: 'bun', args: ['install', '--lockfile-only', '--ignore-scripts'] },
  pnpm: { binary: 'pnpm', args: ['install', '--lockfile-only', '--ignore-scripts', '--ignore-pnpmfile', '--no-frozen-lockfile'] },
};

export const INSTALL_COMMAND: Record<Manager, Step> = {
  npm: { binary: 'npm', args: ['ci', '--no-audit', '--no-fund'] },
  bun: { binary: 'bun', args: ['install', '--frozen-lockfile'] },
  pnpm: { binary: 'pnpm', args: ['install', '--frozen-lockfile'] },
};

export interface Lockfile {
  path: string;
  /** The folder it lives in: '' or ending in '/'. */
  directory: string;
  /** Null: a lockfile the sandbox cannot regenerate. */
  manager: Manager | null;
}

/** The folder of `path` and the ones above it, nearest first: '' or ending in '/'. */
export function foldersAbove(path: string): string[] {
  const parts = path.split('/').slice(0, -1);
  return Array.from({ length: parts.length + 1 }, (_, index) => {
    const kept = parts.slice(0, parts.length - index);
    return kept.length > 0 ? `${kept.join('/')}/` : '';
  });
}

/** The lockfile that covers a package.json: the nearest one, in its folder or above (workspaces share the root's). */
export function lockfileFor(manifest: string, exists: (path: string) => boolean): Lockfile | null {
  for (const directory of foldersAbove(manifest)) {
    for (const { name, manager } of LOCKFILES) if (exists(`${directory}${name}`)) return { path: `${directory}${name}`, directory, manager };
  }
  return null;
}

/** Whether `path` is a lockfile the sandbox may answer with for a change to these files. */
export function isLockfileOf(path: string, changed: string[]): boolean {
  const manifests = changed.filter((file) => /(^|\/)package\.json$/.test(file));
  return manifests.some((manifest) => foldersAbove(manifest).some((folder) => LOCKFILES.some(({ name, manager }) => manager && path === `${folder}${name}`)));
}

const REGISTRY = /^https:\/\/registry\.(?:npmjs\.org|yarnpkg\.com)\//;
const SOURCE = /(?:git\+)?(?:https?|ssh|git|file):\/\/[^\s"',}\])]+|\b(?:github|gitlab|bitbucket):[^\s"',}\])]+/g;

/**
 * Whether a regenerated lockfile installs something from a place its previous version did not: anything
 * but the public registry. Repository code cannot be trusted to have left the answer alone.
 */
export function hasNewSources(before: string, after: string): boolean {
  return after
    .split('\n')
    .filter((line) => !/^\s*"?(?:url|funding|deprecated)"?:/.test(line))
    .some((line) => [...line.matchAll(SOURCE)].some(([source]) => !REGISTRY.test(source) && !before.includes(source)));
}

const VERSION = /^\d+\.\d+\.\d+$/;

/**
 * The Bun version the repository pins (`packageManager`, `.bun-version`, or `bun-version:` in a workflow):
 * another one may write a lockfile format the repository's CI cannot read. Null when it pins none.
 */
export function pinnedBun(sources: { manifest: string | null; versionFile: string | null; workflows: string[] }): string | null {
  let packageManager = '';
  try {
    const parsed = JSON.parse(sources.manifest ?? '{}') as { packageManager?: unknown };
    if (typeof parsed.packageManager === 'string') packageManager = parsed.packageManager;
  } catch {
    // An unreadable manifest pins nothing.
  }
  const candidates = [
    /^bun@([^+]+)/.exec(packageManager)?.[1],
    sources.versionFile?.trim().replace(/^v/, ''),
    ...sources.workflows.map((text) => /bun-version:\s*["']?([\w.-]+)/.exec(text)?.[1]),
  ];
  return candidates.find((version) => version !== undefined && VERSION.test(version)) ?? null;
}

/** The scripts of a package.json the sandbox runs. */
export function checkScripts(manifest: string): string[] {
  try {
    const { scripts } = JSON.parse(manifest) as { scripts?: Record<string, unknown> };
    return CHECK_SCRIPTS.filter((name) => typeof scripts?.[name] === 'string' && !/no test specified/.test(String(scripts[name])));
  } catch {
    return [];
  }
}
