import { parse } from 'yaml';

const REGISTRY = /^https:\/\/registry\.(?:npmjs\.org|yarnpkg\.com)\/[^\s\\]+$/;
/** A value that names a place to install from: a URL, or one of the package managers' shorthands. */
const SOURCE = /:\/\/|(?:^|@)(?:git|github|gitlab|bitbucket|gist|file|link|https?|ssh)(?:\+\w+)?:/i;

/** Fields that hold links nothing is installed from. In bun.lock those names can only be packages. */
function describes(path: string, key: string): boolean {
  if (path.endsWith('.json')) return key === 'deprecated' || key === 'funding' || key === 'url';
  return path.endsWith('.yaml') && key === 'deprecated';
}

/** Every source of a lockfile, decoded. bun.lock is JSON with trailing commas, which YAML reads too. */
function sourcesOf(path: string, text: string): Set<string> {
  const sources = new Set<string>();
  const walk = (value: unknown, key: string): void => {
    if (typeof value === 'string') {
      if (SOURCE.test(value) && !describes(path, key)) sources.add(value);
    } else if (Array.isArray(value)) value.forEach((item) => walk(item, key));
    else if (value && typeof value === 'object') {
      for (const [name, item] of Object.entries(value)) {
        // pnpm and Bun also put the source in the name of an entry.
        if (SOURCE.test(name)) sources.add(name);
        walk(item, name);
      }
    }
  };
  walk(path.endsWith('.json') ? JSON.parse(text) : parse(text), '');
  return sources;
}

/**
 * Whether a regenerated lockfile installs something from a place its previous version (null: there was none)
 * did not: anything but the public registry. True as well when it cannot be read.
 */
export function hasNewSources(path: string, before: string | null, after: string): boolean {
  try {
    const known = before === null ? new Set<string>() : sourcesOf(path, before);
    return [...sourcesOf(path, after)].some((source) => !REGISTRY.test(source) && !known.has(source));
  } catch {
    return true;
  }
}
