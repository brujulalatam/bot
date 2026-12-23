import type { RepoRef } from '@/github/types';

/** A dependency installed from a git tag of a repository, as a package.json pins it. */
export interface GitPin extends RepoRef {
  /** The dependency's name, e.g. "@acme/web". */
  name: string;
  /** The specifier without its `#ref`. */
  url: string;
  tag: string;
}

/**
 * A version to release in another repository so that a pinned tag exists. Kept in the dashboard comment, which
 * everyone who sees the pull request can decode: it holds only what the package.json there already says.
 */
export type DependencyRelease = GitPin;

export interface ReleaseFiles {
  packageJson: string;
  changelog: string | null;
  /** `.changeset/config.json`; null when the repository does not use changesets. */
  changesetConfig: string | null;
  /** The pending changesets (`.changeset/*.md`, without its README). */
  changesets: Array<{ path: string; content: string }>;
}

export interface ReleasePlan {
  from: string;
  writes: Array<{ path: string; content: string }>;
  removes: string[];
}

type Bump = 'major' | 'minor' | 'patch';
const BUMPS: readonly Bump[] = ['major', 'minor', 'patch'];
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const GITHUB_URL =
  /^(?:github:|git\+ssh:\/\/git@github\.com[/:]|ssh:\/\/git@github\.com\/|git@github\.com:|(?:git\+)?https:\/\/github\.com\/|git:\/\/github\.com\/)?([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+?)(?:\.git)?$/;

/** The version of a `v1.2.3` or `1.2.3` tag; null for anything else (a branch, a commit, a prerelease). */
export function tagVersion(tag: string): string | null {
  const version = tag.replace(/^v/, '');
  return VERSION.test(version) ? version : null;
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The dependencies a package.json installs from a version tag of a GitHub repository. */
export function gitPins(packageJson: string): GitPin[] {
  const manifest = parseObject(packageJson);
  if (!manifest) return [];
  const pins = new Map<string, GitPin>();
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const section = manifest[field];
    if (section === null || typeof section !== 'object') continue;
    for (const [name, spec] of Object.entries(section)) {
      if (typeof spec !== 'string') continue;
      const hash = spec.indexOf('#');
      if (hash === -1) continue;
      const url = spec.slice(0, hash);
      const tag = spec.slice(hash + 1);
      const match = GITHUB_URL.exec(url);
      if (!match || tagVersion(tag) === null) continue;
      pins.set(name, { name, url, tag, owner: match[1]!, repo: match[2]! });
    }
  }
  return [...pins.values()];
}

function increase(version: string, bump: Bump): string {
  const [major, minor, patch] = version.split('.').map(Number) as [number, number, number];
  if (bump === 'major') return `${major + 1}.0.0`;
  return bump === 'minor' ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;
}

/** What a changeset says: the bump of the only package it names, and its text. Null when it is anything else. */
function parseChangeset(content: string, name: string): { bump: Bump; text: string } | null {
  const match = /^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/.exec(content.replace(/\r\n/g, '\n').trim());
  const lines = (match?.[1] ?? '').split('\n').filter((line) => line.trim() !== '');
  if (!match || lines.length !== 1) return null;
  const entry = /^\s*(["']?)([^"']+?)\1\s*:\s*(["']?)(major|minor|patch)\3\s*$/.exec(lines[0]!);
  return entry && entry[2] === name ? { bump: entry[4] as Bump, text: (match[2] ?? '').trim() } : null;
}

function changelogWith(current: string | null, name: string, version: string, changes: Array<{ bump: Bump; text: string }>): string {
  const sections = BUMPS.flatMap((bump) => {
    const entries = changes.filter((change) => change.bump === bump && change.text !== '');
    if (entries.length === 0) return [];
    const items = entries.map(({ text }) => `- ${text.split('\n').map((line, index) => (index === 0 || line === '' ? line : `  ${line}`)).join('\n')}`);
    return [`### ${bump[0]!.toUpperCase()}${bump.slice(1)} Changes\n\n${items.join('\n')}`];
  });
  const release = [`## ${version}`, ...sections].join('\n\n');
  const previous = (current ?? '').replace(/\r\n/g, '\n').trim();
  const title = /^# [^\n]*/.exec(previous)?.[0] ?? `# ${name}`;
  const rest = previous.startsWith(title) ? previous.slice(title.length).trim() : previous;
  return `${[title, release, rest].filter((part) => part !== '').join('\n\n')}\n`;
}

/**
 * The change that gives a repository's package the version of a missing tag, or null when it is not a plain
 * version bump: another package, a monorepo, a prerelease, a version already there, or one that the pending
 * changesets do not lead to. Computed by code from the default branch: no model writes any of it.
 */
export function planRelease(name: string, tag: string, files: ReleaseFiles): ReleasePlan | null {
  const manifest = parseObject(files.packageJson);
  const wanted = tagVersion(tag);
  const from = manifest?.version;
  if (!manifest || !wanted || manifest.name !== name || manifest.workspaces !== undefined) return null;
  if (typeof from !== 'string' || !VERSION.test(from)) return null;

  const changes: Array<{ bump: Bump; text: string }> = [];
  if (files.changesetConfig === null) {
    if (!BUMPS.some((bump) => increase(from, bump) === wanted)) return null;
  } else {
    for (const { content } of files.changesets) {
      const change = parseChangeset(content, name);
      if (!change) return null;
      changes.push(change);
    }
    const bump = BUMPS.find((candidate) => changes.some((change) => change.bump === candidate));
    if (!bump || increase(from, bump) !== wanted) return null;
  }

  // Only the version's own characters change; anything but that one difference means the text was ambiguous.
  const packageJson = files.packageJson.replace(/("version"\s*:\s*")[^"]*(")/, (_all, before: string, after: string) => `${before}${wanted}${after}`);
  if (JSON.stringify(parseObject(packageJson)) !== JSON.stringify({ ...manifest, version: wanted })) return null;

  const writes = [{ path: 'package.json', content: packageJson }];
  if (files.changesetConfig !== null && parseObject(files.changesetConfig)?.changelog !== false) {
    writes.push({ path: 'CHANGELOG.md', content: changelogWith(files.changelog, name, wanted, changes) });
  }
  return { from, writes, removes: files.changesets.map((changeset) => changeset.path) };
}

/** The parts of a package.json that Bun copies into the lockfile entry of a git dependency. */
const LOCKED_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies', 'bin'] as const;

const sorted = (value: unknown): string =>
  JSON.stringify(value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)) : value);

/**
 * Points a bun.lock at the commit of a git dependency's new tag. Null when that is not all that changes (the
 * package has other dependencies now, or the lockfile is not laid out as expected): then Bun has to resolve it.
 */
export function relockBun(lock: string, pin: GitPin, commitSha: string, packageJson: string): string | null {
  const manifest = parseObject(packageJson);
  if (!manifest) return null;
  const key = JSON.stringify(pin.name);
  const spec = `${key}: "${pin.url}#`;
  const entry = `${key}: [`;
  let specs = 0;
  let entries = 0;
  const lines = lock.split('\n').map((line) => {
    const text = line.trim();
    const indent = line.slice(0, line.length - line.trimStart().length);
    if (text.startsWith(spec) && /^[^"\s]+",?$/.test(text.slice(spec.length))) {
      specs += 1;
      return `${indent}${spec}${pin.tag}"${text.endsWith(',') ? ',' : ''}`;
    }
    if (!text.startsWith(entry)) return line;
    entries += 1;
    let locked: unknown;
    try {
      locked = JSON.parse(text.slice(key.length + 2).replace(/,$/, ''));
    } catch {
      return null;
    }
    if (!Array.isArray(locked) || locked.length !== 3) return null;
    const [id, metadata, resolved] = locked as [unknown, unknown, unknown];
    if (typeof id !== 'string' || typeof resolved !== 'string' || !/^[0-9a-f]{7,40}$/.test(resolved)) return null;
    if (id !== `${pin.name}@${pin.url}#${resolved}` || metadata === null || typeof metadata !== 'object') return null;
    const known = metadata as Record<string, unknown>;
    if (Object.keys(known).some((field) => !(LOCKED_FIELDS as readonly string[]).includes(field))) return null;
    if (LOCKED_FIELDS.some((field) => sorted(known[field] ?? {}) !== sorted(manifest[field] ?? {}))) return null;
    return line.replaceAll(resolved, commitSha.slice(0, resolved.length));
  });
  if (specs === 0 || entries !== 1 || lines.includes(null)) return null;
  return lines.join('\n');
}
