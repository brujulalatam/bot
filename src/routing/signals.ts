import picomatch from 'picomatch';
import { countChangedLines, parsePatch } from '@/diff/patch';
import type { SourceFile } from '@/review/context';

/** Words in a path that point at code where a wrong change is expensive. */
const SENSITIVE_WORDS = new Set([
  'auth',
  'authn',
  'authz',
  'oauth',
  'authentication',
  'authorization',
  'login',
  'logout',
  'session',
  'sessions',
  'token',
  'tokens',
  'jwt',
  'crypto',
  'cryptography',
  'encrypt',
  'decrypt',
  'encryption',
  'cipher',
  'secret',
  'secrets',
  'password',
  'passwords',
  'credential',
  'credentials',
  'permission',
  'permissions',
  'acl',
  'rbac',
  'csrf',
  'sanitize',
  'security',
  'payment',
  'payments',
  'billing',
  'checkout',
  'wallet',
  'wallets',
  'signature',
  'migration',
  'migrations',
]);

const SENSITIVE_GLOBS = [
  '.github/workflows/**',
  '**/Dockerfile*',
  '**/*.sql',
  '**/*.tf',
  '**/*.sol',
  '**/contracts/**',
  '**/nginx*.conf',
  '**/.env*',
];

const NON_CODE_GLOBS = [
  '**/*.{md,mdx,markdown,txt,rst,adoc}',
  '**/*.{png,jpg,jpeg,gif,webp,ico,bmp,svg,pdf,csv}',
  '**/{LICENSE,LICENCE,NOTICE,AUTHORS,CODEOWNERS}{,.*}',
  '**/CHANGELOG*',
  '**/.gitignore',
  '**/.gitattributes',
  '**/.editorconfig',
];

const isNonCode = picomatch(NON_CODE_GLOBS, { dot: true, nocase: true });

/** True for code and configuration; false for docs, images, licenses and similar files. */
export function isCodePath(path: string): boolean {
  return !isNonCode(path);
}
const inSensitiveArea = picomatch(SENSITIVE_GLOBS, { dot: true, nocase: true });

function pathWords(path: string): string[] {
  return path
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Matches security-sensitive paths; `extraGlobs` come from `routing.sensitive_paths`. */
export function createSensitivityCheck(extraGlobs: string[] = []): (path: string) => boolean {
  const extra = extraGlobs.length > 0 ? picomatch(extraGlobs, { dot: true }) : () => false;
  return (path) => inSensitiveArea(path) || extra(path) || pathWords(path).some((word) => SENSITIVE_WORDS.has(word));
}

export interface DiffStats {
  files: number;
  codeFiles: number;
  changedLines: number;
  sensitiveFiles: number;
  /** Characters of diff and file contents. */
  chars: number;
}

export function diffStats(files: SourceFile[], isSensitive: (path: string) => boolean): DiffStats {
  let changedLines = 0;
  let chars = 0;
  for (const file of files) {
    changedLines += file.patch ? countChangedLines(parsePatch(file.patch)) : 0;
    chars += (file.patch?.length ?? 0) + (file.content?.length ?? 0);
  }
  return {
    files: files.length,
    codeFiles: files.filter((file) => !isNonCode(file.path)).length,
    changedLines,
    sensitiveFiles: files.filter((file) => isSensitive(file.path)).length,
    chars,
  };
}

/** Word boundaries that understand accented letters (`\b` in JavaScript does not). */
const wordStart = String.raw`(?<![\p{L}\p{N}_])`;
const wordEnd = String.raw`(?![\p{L}\p{N}_])`;
const anyOf = (words: string): RegExp => new RegExp(`${wordStart}(?:${words})${wordEnd}`, 'iu');

const QUESTION_START = new RegExp(
  `^(?:why|what|how|where|when|which|who|is|are|does|do|can|could|should|would|will|qué|que|por qué|porque|cómo|como|dónde|donde|cuándo|cuando|cuál|cual|quién|quien|es|está|esta|hay|puede|podés|podrías|debería|sirve)${wordEnd}`,
  'iu',
);

const CHANGE_REQUEST = anyOf(
  [
    'fix|change|rename|refactor|add|remove|delete|replace|update|implement|move|extract|apply|rewrite|convert|use|make|split|inline|revert|bump',
    String.raw`arregl\p{L}*|cambi\p{L}*|renombr\p{L}*|refactoriz\p{L}*|agreg\p{L}*|añad\p{L}*|sac[aá]\p{L}*|borr\p{L}*|elimin\p{L}*`,
    String.raw`reemplaz\p{L}*|actualiz\p{L}*|implement\p{L}*|mov[eé]\p{L}*|extra[eé]\p{L}*|aplic\p{L}*|reescrib\p{L}*|convert\p{L}*`,
    String.raw`us[aá]|hac[eé]|pon[eé]|separ\p{L}*|correg\p{L}*`,
  ].join('|'),
);

/**
 * Whether a chat message asks for a code change rather than an explanation. Only steers the model
 * choice: Claude still decides whether to propose edits.
 */
export function looksLikeChangeRequest(text: string): boolean {
  const request = text.trim().replace(/^¿/, '');
  const firstWords = request.split(/\s+/).slice(0, 12).join(' ');
  if (!CHANGE_REQUEST.test(firstWords)) return false;
  return !(QUESTION_START.test(request) && request.includes('?'));
}
