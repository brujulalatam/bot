import { isAlias, isPair, isScalar, parseDocument, visit } from 'yaml';
import { EXACT_VERSION, NPM_REGISTRY, registrySpec } from '@/fixes/npm-lock';

/**
 * Checks where a lockfile installs from. It goes by the fields each package manager installs by, and only
 * lets through what it recognizes as a package of the public registry under its own name: anything else
 * must have been there before, for the same package. A field or a spelling it does not know is refused.
 */
type Entry = Record<string, unknown>;

/** `name@what`, as Bun and pnpm name their entries. */
const NAMED = /^((?:@[^/@\s]+\/)?[^/@\s]+)@([^]+)$/;
const SPECS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const BUN_FIELDS = ['lockfileVersion', 'configVersion', 'workspaces', 'trustedDependencies', 'patchedDependencies', 'overrides', 'catalog', 'catalogs', 'packages'];
const PNPM_FIELDS = ['lockfileVersion', 'settings', 'catalogs', 'overrides', 'packageExtensionsChecksum', 'ignoredOptionalDependencies', 'patchedDependencies', 'importers', 'packages', 'snapshots'];
const SNAPSHOT_FIELDS = ['dependencies', 'optionalDependencies', 'transitivePeerDependencies', 'optional'];

class UnreadableLockfile extends Error {}

function object(value: unknown): Entry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UnreadableLockfile('expected an object');
  return value as Entry;
}

const optional = (value: unknown): Entry => (value === undefined ? {} : object(value));

function onlyFields(value: Entry, known: string[]): void {
  const other = Object.keys(value).find((key) => !known.includes(key));
  if (other !== undefined) throw new UnreadableLockfile(`unknown field: ${other}`);
}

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

/** YAML without the features pnpm never writes, which another parser could read differently. */
function parsePlainYaml(text: string): Entry {
  if (/^(?:%|---|\.\.\.)|[\u0085\u2028\u2029\ufeff]|\r(?!\n)/m.test(text)) throw new UnreadableLockfile('not written by pnpm');
  const document = parseDocument(text);
  let plain = document.errors.length === 0 && document.warnings.length === 0;
  visit(document, (_key, node) => {
    if (isPair(node)) {
      if (!isScalar(node.key) || node.key.value === '<<') plain = false;
    } else if (isAlias(node) || (node && typeof node === 'object' && (('anchor' in node && node.anchor) || ('tag' in node && String(node.tag ?? '').startsWith('!'))))) {
      plain = false;
    }
    return plain ? undefined : visit.BREAK;
  });
  // The tag of `!!str x` is the one the parser gives any text, so explicit ones are looked for as written.
  if (!plain || /(?:^|[\s[{,])!/m.test(text.replace(/'(?:[^']|'')*'|"(?:\\.|[^"\\])*"/g, '""').replace(/^( *)deprecated: .*$/gm, ''))) {
    throw new UnreadableLockfile('not written by pnpm');
  }
  return object(document.toJS());
}

/** Whether `url` is where the registry keeps this version of this package. */
const isTarballOf = (url: unknown, name: string, version: string): boolean =>
  url === `${NPM_REGISTRY}${name}/-/${name.slice(name.lastIndexOf('/') + 1)}-${version.split('+')[0]}.tgz`;

/** The dependencies of `entry` asked from anywhere but the registry. */
const otherSpecs = (at: string, entry: Entry, fields = SPECS): string[] =>
  fields.flatMap((field) =>
    Object.entries(optional(entry[field]))
      .filter(([, spec]) => !registrySpec(spec))
      .map(([name, spec]) => JSON.stringify([at, field, name, spec])),
  );

function npmSources(lock: Entry): string[] {
  if (![1, 2, 3].includes(lock.lockfileVersion as number)) throw new UnreadableLockfile('unknown version');
  const found: string[] = [];
  const check = (at: string, name: string, entry: Entry): void => {
    const { version, resolved, link } = entry;
    const plain =
      link === undefined &&
      (entry.name === undefined || entry.name === name) &&
      typeof version === 'string' &&
      EXACT_VERSION.test(version) &&
      // A bundled package comes inside the tarball of another one.
      (isTarballOf(resolved, name, version) || (resolved === undefined && (entry.inBundle === true || entry.bundled === true)));
    if (!plain) found.push(JSON.stringify([at, entry.name, version, resolved, link]));
  };
  for (const [path, value] of Object.entries(lock.lockfileVersion === 1 ? optional(lock.packages) : object(lock.packages))) {
    const entry = object(value);
    found.push(...otherSpecs(path, entry));
    // The root is the repository itself. A path outside node_modules is one of its folders.
    if (path !== '') check(path, /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/@]+)$/.exec(path)?.[1] ?? '', entry);
  }
  // The section older versions of npm read.
  const legacy = (parent: string, entries: Entry): void => {
    for (const [name, value] of Object.entries(entries)) {
      const entry = object(value);
      const at = `${parent}>${name}`;
      check(at, name, entry);
      legacy(at, optional(entry.dependencies));
    }
  };
  legacy('', optional(lock.dependencies));
  return found;
}

function bunSources(lock: Entry): string[] {
  onlyFields(lock, BUN_FIELDS);
  // Both decide what code runs on install, or change it.
  const found = ['trustedDependencies', 'patchedDependencies'].filter((field) => lock[field] !== undefined).map((field) => JSON.stringify([field, lock[field]]));
  for (const [path, workspace] of Object.entries(optional(lock.workspaces))) found.push(...otherSpecs(`workspace ${path}`, object(workspace)));
  for (const [key, entry] of Object.entries(object(lock.packages))) {
    if (!Array.isArray(entry)) throw new UnreadableLockfile('expected a list');
    const [id, registry, info] = entry as unknown[];
    const [, name = '', version = ''] = (typeof id === 'string' && NAMED.exec(id)) || [];
    const plain =
      EXACT_VERSION.test(version) &&
      // The key is the name, after the packages it is nested in.
      /(?:^|\/)((?:@[^/]+\/)?[^/@]+)$/.exec(key)?.[1] === name &&
      (registry === '' || isTarballOf(registry, name, version));
    if (plain) found.push(...otherSpecs(key, optional(info)));
    else found.push(JSON.stringify([key, id, registry]));
  }
  return found;
}

function pnpmSources(lock: Entry): string[] {
  onlyFields(lock, PNPM_FIELDS);
  if (lock.lockfileVersion !== '9.0') throw new UnreadableLockfile('unknown version');
  const found = lock.patchedDependencies === undefined ? [] : [JSON.stringify(['patchedDependencies', lock.patchedDependencies])];
  const packages = optional(lock.packages);
  const snapshots = optional(lock.snapshots);
  for (const [id, value] of Object.entries(packages)) {
    const entry = object(value);
    const [, name = '', version = ''] = NAMED.exec(id) ?? [];
    const { integrity, tarball, ...rest } = object(entry.resolution);
    const plain =
      EXACT_VERSION.test(version) &&
      entry.name === undefined &&
      entry.version === undefined &&
      typeof integrity === 'string' &&
      (tarball === undefined || isTarballOf(tarball, name, version)) &&
      Object.keys(rest).length === 0;
    if (!plain) found.push(JSON.stringify([id, entry.name, entry.version, entry.resolution]));
  }
  /** What `name` resolves to: `1.0.0(peers)`, a package above; anything else (an alias, a link) is a source. */
  const reference = (at: string, name: string, version: unknown): void => {
    const id = `${name}@${String(version)}`;
    if (typeof version !== 'string' || !Object.hasOwn(snapshots, id)) found.push(JSON.stringify([at, name, withoutPeers(String(version))]));
  };
  for (const [id, value] of Object.entries(snapshots)) {
    const snapshot = object(value);
    onlyFields(snapshot, SNAPSHOT_FIELDS);
    if (!Object.hasOwn(packages, withoutPeers(id))) throw new UnreadableLockfile(`no package for ${id}`);
    for (const field of ['dependencies', 'optionalDependencies']) {
      for (const [name, version] of Object.entries(optional(snapshot[field]))) reference(withoutPeers(id), name, version);
    }
  }
  for (const [path, value] of Object.entries(object(lock.importers))) {
    const importer = object(value);
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const [name, dependency] of Object.entries(optional(importer[field]))) reference(`importer ${path}`, name, object(dependency).version);
    }
  }
  return found;
}

/** `a@1.0.0(b@2.0.0)` without the peers it was resolved with. */
const withoutPeers = (id: string): string => (id.endsWith(')') ? id.slice(0, id.indexOf('(')) : id);

function sourcesOf(path: string, text: string): string[] {
  if (path.endsWith('.json')) return npmSources(parseJson(text));
  if (path.endsWith('bun.lock')) return bunSources(parseJson(text));
  if (path.endsWith('pnpm-lock.yaml')) return pnpmSources(parsePlainYaml(text));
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
