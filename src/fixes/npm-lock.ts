import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isVersionSpec } from '@/fix/engine';
import type { FileChange } from '@/github/commit';
import { type ToolRunner, runTool, scannerEnv } from '@/security/process';

/** The only registry Lyzard resolves from: a lockfile pointing elsewhere is left to a person. */
export const NPM_REGISTRY = 'https://registry.npmjs.org/';
const DEPENDENCY_MAPS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;
/** Package manager settings npm would act on beyond plain registry versions. */
const UNSUPPORTED_KEYS = ['workspaces', 'overrides', 'resolutions', 'bundleDependencies', 'bundledDependencies'];
/** Lockfiles of other package managers, which Lyzard cannot regenerate. */
const OTHER_LOCKFILES = ['npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb'];
const TIMEOUT_MS = 120_000;
/** A package name, scoped or not (old packages may have capitals). */
const PACKAGE_NAME = /^(?:@[a-z0-9][\w.~-]*\/)?[a-z0-9][\w.~-]*$/i;
/** Where npm installs registry packages: node_modules/<name>, nested any number of times, nothing else. */
const NAME = '(?:@[a-z0-9][\\w.~-]*/)?[a-z0-9][\\w.~-]*';
const INSTALL_PATH = new RegExp(`^node_modules/${NAME}(?:/node_modules/${NAME})*$`, 'i');
export const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i;

export class LockfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LockfileError';
  }
}

const directoryOf = (path: string): string => (path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '');
export const isManifest = (path: string): boolean => path === 'package.json' || path.endsWith('/package.json');
export const lockfileOf = (manifestPath: string): string => `${directoryOf(manifestPath)}package-lock.json`;

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The dependency maps of a manifest, to tell a version change from any other edit. */
function dependencySpecs(manifest: Record<string, unknown>): string {
  return JSON.stringify(DEPENDENCY_MAPS.map((key) => manifest[key] ?? null));
}

/** Whether `after` changes a dependency spec of `before` (a version bump needs a new lockfile). */
export function changesDependencies(before: string | null, after: string): boolean {
  const was = before === null ? null : parseObject(before);
  const now = parseObject(after);
  if (!now) return false;
  return was === null || dependencySpecs(was) !== dependencySpecs(now);
}

/**
 * A dependency spec a published package may declare that npm still resolves from the registry: a
 * version range (long ranges are checked part by part) or an `npm:` alias of one. URLs, git, paths and
 * tarballs are refused, so npm never fetches from anywhere else.
 */
export function registrySpec(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 512) return false;
  let range = value;
  if (value.startsWith('npm:')) {
    const at = value.indexOf('@', 5);
    const name = at === -1 ? value.slice(4) : value.slice(4, at);
    if (!PACKAGE_NAME.test(name)) return false;
    range = at === -1 ? '' : value.slice(at + 1);
  }
  // npm reads `>= 1.2.3` like `>=1.2.3`.
  return range.split('||').every((part) => isVersionSpec(part.trim().replace(/([<>]=?|=|~|\^)\s+/g, '$1') || '*'));
}

/** Why an entry of a lockfile's `packages` could make npm read anything but the public registry. */
function entryBlocker(path: string, entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return `package-lock.json has an invalid entry ${path || 'for the root'}`;
  const fields = entry as Record<string, unknown>;
  if (fields.link === true) return `package-lock.json links ${path || 'the root'}`;
  if (path !== '') {
    if (!INSTALL_PATH.test(path) || path.split('/').includes('..')) return `package-lock.json has a package outside node_modules (${path})`;
    if (typeof fields.version !== 'string' || !EXACT_VERSION.test(fields.version)) return `package-lock.json has a version that is not a registry version (${path})`;
    // Bundled packages come inside their parent's tarball; every other one must come from the registry.
    const bundled = fields.inBundle === true;
    if (!bundled && typeof fields.resolved !== 'string') return `package-lock.json does not say where ${path} comes from`;
  }
  if (fields.resolved !== undefined && (typeof fields.resolved !== 'string' || !fields.resolved.startsWith(NPM_REGISTRY))) {
    return `package-lock.json resolves ${path} outside ${NPM_REGISTRY}`;
  }
  for (const key of DEPENDENCY_MAPS) {
    const map = fields[key];
    if (map === undefined) continue;
    if (map === null || typeof map !== 'object' || Array.isArray(map)) return `package-lock.json has an invalid "${key}" (${path || 'root'})`;
    const bad = Object.entries(map).find(([name, spec]) => !PACKAGE_NAME.test(name) || !registrySpec(spec));
    if (bad) return `package-lock.json has a dependency that is not a registry version (${bad[0]} in ${path || 'the root'})`;
  }
  return null;
}

/**
 * Why Lyzard cannot regenerate this lockfile, or null when it can: only an npm lockfile (v2 or v3)
 * whose packages all sit under node_modules at exact versions from the public registry, with every
 * dependency they declare a registry range, for a manifest without workspaces, overrides or
 * dependencies from URLs, git or files. So npm only reads registry metadata and runs nothing.
 */
export function lockfileBlocker(manifest: string, lock: string): string | null {
  const parsedManifest = parseObject(manifest);
  if (!parsedManifest) return 'package.json does not parse';
  const unsupported = UNSUPPORTED_KEYS.find((key) => key in parsedManifest);
  if (unsupported) return `package.json uses "${unsupported}"`;
  for (const key of DEPENDENCY_MAPS) {
    const map = parsedManifest[key];
    if (map === undefined) continue;
    if (map === null || typeof map !== 'object' || Array.isArray(map)) return `"${key}" is not an object`;
    const bad = Object.entries(map).find(([name, spec]) => !PACKAGE_NAME.test(name) || !registrySpec(spec));
    if (bad) return `"${bad[0]}" is not a registry version`;
  }
  const parsedLock = parseObject(lock);
  if (!parsedLock) return 'package-lock.json does not parse';
  const version = parsedLock.lockfileVersion;
  const packages = parsedLock.packages;
  if ((version !== 2 && version !== 3) || packages === null || typeof packages !== 'object') return 'package-lock.json is not version 2 or 3';
  for (const [path, entry] of Object.entries(packages as Record<string, unknown>)) {
    const blocker = entryBlocker(path, entry);
    if (blocker) return blocker;
  }
  return null;
}

/**
 * The lockfile npm writes for `manifest`, starting from `lock`: `npm install --package-lock-only
 * --ignore-scripts` in a temporary folder holding only those two files, against the public registry
 * and with no user config, so nothing of the repository or the worker runs or leaks. Call
 * `lockfileBlocker` first.
 */
export async function regenerateNpmLock(manifest: string, lock: string, run: ToolRunner = runTool): Promise<string> {
  const blocker = lockfileBlocker(manifest, lock);
  if (blocker) throw new LockfileError(blocker);
  const home = await mkdtemp(join(tmpdir(), 'lyzard-lock-'));
  try {
    const project = join(home, 'project');
    await mkdir(project);
    await writeFile(join(project, 'package.json'), manifest);
    await writeFile(join(project, 'package-lock.json'), lock);
    // Empty user and global configs (npm refuses one file for both): no registry, token or script settings.
    const userConfig = join(home, 'user.npmrc');
    const globalConfig = join(home, 'global.npmrc');
    await writeFile(userConfig, '');
    await writeFile(globalConfig, '');
    const output = await run({
      binary: 'npm',
      args: ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', `--registry=${NPM_REGISTRY}`],
      cwd: project,
      timeoutMs: TIMEOUT_MS,
      maxOutputBytes: 1024 * 1024,
      env: scannerEnv(home, {
        npm_config_userconfig: userConfig,
        npm_config_globalconfig: globalConfig,
        npm_config_cache: join(home, '.npm'),
        npm_config_registry: NPM_REGISTRY,
        npm_config_ignore_scripts: 'true',
        npm_config_update_notifier: 'false',
      }),
    });
    if (output.code !== 0) throw new LockfileError(`npm exited with ${output.code}: ${output.stderr.trim().split('\n').slice(-3).join(' ')}`);
    const updated = await readFile(join(project, 'package-lock.json'), 'utf8');
    const blockerAfter = lockfileBlocker(manifest, updated);
    if (blockerAfter) throw new LockfileError(blockerAfter);
    return updated;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

type LockFor = { kind: 'none' } | { kind: 'same' } | { kind: 'change'; change: FileChange } | { kind: 'problem'; problem: string };

/** The package-lock.json next to `manifestPath` regenerated for `manifest` (its new text). */
async function lockFor(
  manifestPath: string,
  manifest: string,
  contentAt: (path: string) => Promise<string | null>,
  regenerate: (manifest: string, lock: string) => Promise<string>,
): Promise<LockFor> {
  const directory = directoryOf(manifestPath);
  for (const other of OTHER_LOCKFILES) {
    if ((await contentAt(`${directory}${other}`)) !== null) return { kind: 'problem', problem: `${directory}${other} is not an npm lockfile` };
  }
  const lockPath = lockfileOf(manifestPath);
  const lock = await contentAt(lockPath);
  if (lock === null) return { kind: 'none' };
  const blocker = lockfileBlocker(manifest, lock);
  if (blocker) return { kind: 'problem', problem: blocker };
  try {
    const updated = await regenerate(manifest, lock);
    return updated === lock ? { kind: 'same' } : { kind: 'change', change: { path: lockPath, transform: () => ({ ok: true, content: updated }) } };
  } catch (error) {
    return { kind: 'problem', problem: error instanceof LockfileError ? error.message : 'npm could not update the lockfile' };
  }
}

export interface LockfileUpdate {
  /** The lockfile changes to commit with the manifests' (each sets the whole file). */
  changes: FileChange[];
  /** Why a manifest change cannot go out with a matching lockfile, when it cannot. */
  problem: string | null;
}

/**
 * The lockfiles a set of changes needs: for each package.json whose dependency specs change, the
 * package-lock.json next to it regenerated from the new manifest. A manifest next to another package
 * manager's lockfile, or a lockfile Lyzard cannot regenerate, is a problem: the version change would
 * break installs, so it does not go out alone.
 */
export async function lockfileUpdates(
  changes: FileChange[],
  contentAt: (path: string) => Promise<string | null>,
  regenerate: (manifest: string, lock: string) => Promise<string> = regenerateNpmLock,
): Promise<LockfileUpdate> {
  const updates: FileChange[] = [];
  for (const change of changes.filter((item) => isManifest(item.path))) {
    const before = await contentAt(change.path);
    const applied = change.transform(before);
    if (!applied.ok || !changesDependencies(before, applied.content)) continue;
    const lock = await lockFor(change.path, applied.content, contentAt, regenerate);
    if (lock.kind === 'problem') return { changes: [], problem: lock.problem };
    if (lock.kind === 'change') updates.push(lock.change);
  }
  return { changes: updates, problem: null };
}

export interface LockfileSync extends LockfileUpdate {
  /** Manifests that have a package-lock.json next to them. */
  checked: number;
}

/**
 * Brings the package-lock.json next to each manifest in line with the manifest as it is (`update
 * lockfile` on a pull request whose dependency change left the lockfile behind).
 */
export async function syncLockfiles(
  manifests: string[],
  contentAt: (path: string) => Promise<string | null>,
  regenerate: (manifest: string, lock: string) => Promise<string> = regenerateNpmLock,
): Promise<LockfileSync> {
  const changes: FileChange[] = [];
  let checked = 0;
  for (const path of manifests.filter(isManifest)) {
    const manifest = await contentAt(path);
    if (manifest === null) continue;
    const lock = await lockFor(path, manifest, contentAt, regenerate);
    if (lock.kind === 'none') continue;
    checked += 1;
    if (lock.kind === 'problem') return { changes: [], problem: lock.problem, checked };
    if (lock.kind === 'change') changes.push(lock.change);
  }
  return { changes, problem: null, checked };
}
