import { parse as parseYaml } from 'yaml';

/**
 * Checks where a lockfile installs from. It goes by the fields each package manager installs by, and only
 * lets through what it recognizes as the public registry: any other value must have been there before.
 */
type Entry = Record<string, unknown>;

const REGISTRY = /^https:\/\/registry\.(?:npmjs\.org|yarnpkg\.com)\/[\w@%.~+/-]+$/;
/** A version or a range: without `:`, `/` or `@` it cannot name a URL, a repository or a path. */
const VERSIONS = /^[\w .*|<>=^~+-]*$/;
/** `npm:` aliases, which stay in the registry, and the members of a workspace. */
const REGISTRY_SPEC = /^(?:npm:(?:@[\w.~-]+\/)?[\w.~-]+@[\w .*|<>=^~+-]+|workspace:[\w .*^~/@-]*)$/;
/** `name@what`, as Bun and pnpm name their entries. */
const NAMED = /^(?:@[^/@\s]+\/)?[^/@\s]+@([^]+)$/;

class UnreadableLockfile extends Error {}

function object(value: unknown): Entry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UnreadableLockfile('expected an object');
  return value as Entry;
}

const optional = (value: unknown): Entry => (value === undefined || value === null ? {} : object(value));

/**
 * JSON as package managers write it, plus Bun's trailing commas. What they would not write (comments, repeated
 * keys, needless escapes) is refused: another parser could read it differently.
 */
function parseJson(text: string): Entry {
  const compact = text.replace(/"(?:\\.|[^"\\])*"|[ \t\r\n]+|,(?=[ \t\r\n]*[}\]])/g, (match) => (match.startsWith('"') ? match : ''));
  const parsed = object(JSON.parse(compact));
  if (JSON.stringify(parsed) !== compact) throw new UnreadableLockfile('not written by a package manager');
  return parsed;
}

const isPlain = (value: unknown): boolean => typeof value === 'string' && (VERSIONS.test(value) || REGISTRY_SPEC.test(value));

/** Whatever package-lock.json installs that is not plainly from the registry. */
function npmSources(lock: Entry): string[] {
  const found: string[] = [];
  const expect = (good: boolean, value: unknown): void => {
    if (!good) found.push(JSON.stringify(value));
  };
  const specs = (entry: Entry): void => {
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const [name, spec] of Object.entries(optional(entry[field]))) expect(isPlain(spec), [name, spec]);
    }
  };
  for (const [path, value] of Object.entries(optional(lock.packages))) {
    const entry = object(value);
    specs(entry);
    if (entry.link !== undefined) expect(false, [path, entry.link, entry.resolved]);
    else if (entry.resolved !== undefined) expect(typeof entry.resolved === 'string' && REGISTRY.test(entry.resolved), entry.resolved);
    if (entry.version !== undefined) expect(isPlain(entry.version), entry.version);
  }
  // The section older versions of npm read.
  const legacy = (entries: Entry): void => {
    for (const value of Object.values(entries)) {
      const entry = object(value);
      expect(isPlain(entry.version), entry.version);
      if (entry.resolved !== undefined) expect(typeof entry.resolved === 'string' && REGISTRY.test(entry.resolved), entry.resolved);
      legacy(optional(entry.dependencies));
    }
  };
  legacy(optional(lock.dependencies));
  return found;
}

function bunSources(lock: Entry): string[] {
  return Object.values(object(lock.packages)).flatMap((entry) => {
    if (!Array.isArray(entry)) throw new UnreadableLockfile('expected a list');
    const [id, registry] = entry as unknown[];
    const version = typeof id === 'string' ? NAMED.exec(id)?.[1] : undefined;
    if (version !== undefined && VERSIONS.test(version)) return registry === '' || (typeof registry === 'string' && REGISTRY.test(registry)) ? [] : [JSON.stringify([id, registry])];
    return [JSON.stringify(id)];
  });
}

function pnpmSources(lock: Entry): string[] {
  return Object.entries(optional(lock.packages)).flatMap(([id, value]) => {
    const resolution = object(object(value).resolution);
    const version = NAMED.exec(id)?.[1];
    const { integrity, tarball, ...rest } = resolution;
    const plain =
      version !== undefined &&
      VERSIONS.test(version) &&
      typeof integrity === 'string' &&
      (tarball === undefined || (typeof tarball === 'string' && REGISTRY.test(tarball))) &&
      Object.keys(rest).length === 0;
    return plain ? [] : [JSON.stringify([id, resolution])];
  });
}

function sourcesOf(path: string, text: string): string[] {
  if (path.endsWith('.json')) return npmSources(parseJson(text));
  if (path.endsWith('bun.lock')) return bunSources(parseJson(text));
  if (path.endsWith('pnpm-lock.yaml')) return pnpmSources(object(parseYaml(text)));
  throw new UnreadableLockfile(`unknown lockfile: ${path}`);
}

/**
 * Whether a regenerated lockfile installs something from a place its previous version (null: there was none)
 * did not, the public registry aside. True as well when either cannot be read.
 */
export function hasNewSources(path: string, before: string | null, after: string): boolean {
  try {
    const known = new Set(before === null ? [] : sourcesOf(path, before));
    return sourcesOf(path, after).some((source) => !known.has(source));
  } catch {
    return true;
  }
}
