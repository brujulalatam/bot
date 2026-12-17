import picomatch from 'picomatch';
import { DEFAULT_IGNORED_PATHS, type RepoConfig } from '@/config/repo-config';
import { createSensitivityCheck, isCodePath } from '@/routing/signals';

/** A file in the repository tree (blobs only). */
export interface TreeEntry {
  path: string;
  sha: string;
  size: number;
}

export interface ProjectFile {
  path: string;
  content: string;
}

export interface ProjectSelection {
  /** Every reviewable file after the ignore rules, sorted by path (shown to Claude as the tree). */
  candidates: TreeEntry[];
  /** Files to read, most important first, within the character budget. */
  selected: TreeEntry[];
  /** Characters of all candidates, to report coverage. */
  candidateChars: number;
}

/** Build output, caches, media and archives: never worth reading in a project review. */
const PROJECT_IGNORED_PATHS = [
  '**/.git/**',
  '**/target/**',
  '**/out/**',
  '**/coverage/**',
  '**/.next/**',
  '**/.nuxt/**',
  '**/.svelte-kit/**',
  '**/.astro/**',
  '**/.turbo/**',
  '**/.cache/**',
  '**/__pycache__/**',
  '**/.venv/**',
  '**/venv/**',
  '**/Pods/**',
  '**/*.lock',
  '**/*.min.*',
  '**/*.{png,jpg,jpeg,gif,webp,avif,ico,bmp,tif,tiff,psd,ai,sketch,fig,xcf,pdf}',
  '**/*.{zip,gz,tgz,bz2,xz,7z,rar,jar,war,class,whl,egg,nupkg}',
  '**/*.{woff,woff2,ttf,otf,eot}',
  '**/*.{mp3,mp4,wav,ogg,flac,webm,mov,avi,mkv}',
  '**/*.{wasm,exe,dll,so,dylib,bin,dat,db,sqlite,sqlite3,pdb,o,a,lib}',
  '**/*.{glb,gltf,fbx,obj,blend,unitypackage,uasset,umap}',
];

/**
 * Files that hold credentials rather than code. They are never sent to the model, so a whole
 * project review cannot copy a key into a report; example files stay, they document configuration.
 */
const SECRET_FILE_PATHS = [
  '**/.env',
  '**/.env.*',
  '**/*.env',
  '**/*.{pem,key,crt,cer,der,p8,p12,pfx,jks,keystore,ppk,asc,gpg,kdbx,tfstate,tfvars}',
  '**/id_{rsa,dsa,ecdsa,ed25519}*',
  '**/{credentials,service-account,serviceaccount,secrets,secret}*.{json,yml,yaml,toml}',
  '**/.{npmrc,pypirc,netrc,git-credentials,htpasswd,pgpass}',
  '**/.aws/**',
  '**/.ssh/**',
];
const SECRET_FILE_EXCEPTIONS = ['**/*.{example,sample,template,dist}', '**/*.{example,sample,template}.*'];

/** Files larger than this are almost always generated or data. */
export const MAX_PROJECT_FILE_BYTES = 150_000;

const MANIFESTS = new Set([
  'package.json',
  'cargo.toml',
  'pyproject.toml',
  'go.mod',
  'gemfile',
  'composer.json',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'dockerfile',
  'compose.yaml',
  'compose.yml',
  'docker-compose.yml',
  'docker-compose.yaml',
  'tsconfig.json',
  'makefile',
  'requirements.txt',
]);

const ENTRY_POINTS = /^(main|index|app|server|lib|mod|program|cli|init|__init__|__main__)\.[a-z0-9]+$/;
const TEST_PATH = /(^|\/)(test|tests|__tests__|spec|specs|e2e|testdata)\/|[._-](test|spec)\.[^/]+$/i;
const LOW_VALUE_DIRS = /(^|\/)(examples?|samples?|fixtures?|demo|docs?|assets?|static|public|scripts?\/legacy)\//i;

/** Higher is read first. */
export function filePriority(path: string, isSensitive: (path: string) => boolean): number {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const depth = path.split('/').length - 1;
  let score = isCodePath(path) ? 100 : 20;
  if (MANIFESTS.has(name)) score += 60;
  if (depth === 0 && /^readme(\.[a-z]+)?$/.test(name)) score += 70;
  if (ENTRY_POINTS.test(name)) score += 15;
  if (isSensitive(path)) score += 50;
  if (TEST_PATH.test(path)) score -= 40;
  if (LOW_VALUE_DIRS.test(path)) score -= 30;
  return score - depth * 3;
}

/**
 * Picks what a whole-project review reads: drops generated, vendored and binary files, then takes
 * the most important files (manifests, entry points, sensitive code, then the rest of the code,
 * then tests and docs) until the character budget is spent.
 */
/** Paths a project review never reads: generated, vendored, ignored by the configuration, or secrets. */
export function projectIgnore(config: RepoConfig): (path: string) => boolean {
  const ignored = picomatch(
    [...DEFAULT_IGNORED_PATHS, ...PROJECT_IGNORED_PATHS, ...config.review.ignore_paths, ...config.project.ignore_paths],
    { dot: true, nocase: true },
  );
  const secretFile = picomatch(SECRET_FILE_PATHS, { dot: true, nocase: true, ignore: SECRET_FILE_EXCEPTIONS });
  return (path) => ignored(path) || secretFile(path);
}

/** Most points the code graph adds to the most central file (a manifest or README still leads). */
const GRAPH_BONUS = 40;

export function selectProjectFiles(
  entries: TreeEntry[],
  config: RepoConfig,
  maxChars: number,
  /** PageRank of each source file in the code graph: files the rest of the code relies on go first. */
  rank?: Map<string, number>,
): ProjectSelection {
  const skip = projectIgnore(config);
  const isSensitive = createSensitivityCheck(config.routing.sensitive_paths);
  const candidates = entries
    .filter((entry) => entry.size > 0 && entry.size <= MAX_PROJECT_FILE_BYTES && !skip(entry.path))
    .sort((a, b) => a.path.localeCompare(b.path));

  const topRank = rank ? Math.max(0, ...rank.values()) : 0;
  const score = (path: string): number =>
    filePriority(path, isSensitive) + (topRank > 0 ? GRAPH_BONUS * Math.sqrt((rank!.get(path) ?? 0) / topRank) : 0);
  const ranked = [...candidates].sort((a, b) => score(b.path) - score(a.path) || a.path.localeCompare(b.path));
  const selected: TreeEntry[] = [];
  let used = 0;
  for (const entry of ranked) {
    if (used + entry.size > maxChars) continue;
    selected.push(entry);
    used += entry.size;
  }
  return { candidates, selected, candidateChars: candidates.reduce((total, entry) => total + entry.size, 0) };
}

/**
 * Splits files into parts of at most `maxChars`. With `groupOf` (code graph communities) files that
 * depend on each other share a part; otherwise each directory stays together where possible.
 */
export function chunkFiles(files: ProjectFile[], maxChars: number, groupOf?: (path: string) => number): ProjectFile[][] {
  const parts: ProjectFile[][] = [];
  let current: ProjectFile[] = [];
  let size = 0;
  const group = (path: string): number => groupOf?.(path) ?? Number.MAX_SAFE_INTEGER;
  for (const file of [...files].sort((a, b) => group(a.path) - group(b.path) || a.path.localeCompare(b.path))) {
    if (current.length > 0 && size + file.content.length > maxChars) {
      parts.push(current);
      current = [];
      size = 0;
    }
    current.push(file);
    size += file.content.length;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

/** The repository tree as Claude sees it: one path per line, capped. */
export function renderTree(paths: string[], max = 2000): string {
  const shown = paths.slice(0, max).join('\n');
  return paths.length > max ? `${shown}\n… and ${paths.length - max} more files` : shown;
}
