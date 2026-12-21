import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import picomatch from 'picomatch';
import { LineCounter, parseAllDocuments, visit } from 'yaml';
import { type ToolRunner, offlineEnv } from '@/security/process';
import { type SarifResult, levelSeverity, parseSarif, repositoryPath, sarifErrors, severityWord, tidyMessage } from '@/security/sarif';
import type { ScanHit, ScanSeverity } from '@/security/types';
import { type Workspace, writeWorkspaceFile } from '@/security/workspace';

export interface ToolContext {
  workspace: Workspace;
  run: ToolRunner;
  timeoutMs: number;
  /** Lyzard's Opengrep rule pack. */
  rulesDir: string;
  /** Whether the repository brought Opengrep rules of its own (in `workspace.rules`). */
  repoRules: boolean;
}

/** A scanner of the changed files. `targets` picks the files it looks at; none means it is skipped. */
export interface CodeScanner {
  id: string;
  name: string;
  targets: (files: string[]) => string[];
  scan: (context: ToolContext, targets: string[]) => Promise<{ hits: ScanHit[]; results: number; detail?: string }>;
}

const matcher = (globs: string[]) => picomatch(globs, { dot: true, nocase: true });

const CODE_FILES = matcher(['**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts,py,go,java,kt,kts,cs,php,rb}']);
const PYTHON_FILES = matcher(['**/*.py']);
export const WORKFLOW_FILES = matcher(['.github/workflows/*.{yml,yaml}', '**/action.{yml,yaml}']);
const PIPELINE_FILES = matcher([
  '.github/workflows/*.{yml,yaml}',
  '**/action.{yml,yaml}',
  '**/.gitlab-ci.yml',
  '**/azure-pipelines.yml',
  '**/.tekton/**/*.{yml,yaml}',
]);
const DOCKER_FILES = matcher(['**/Dockerfile', '**/Dockerfile.*', '**/*.dockerfile', '**/Containerfile', '**/Containerfile.*']);
const SHELL_FILES = matcher(['**/*.{sh,bash,ksh}']);
const INFRA_FILES = matcher([
  '**/*.{tf,tfvars,hcl,bicep,tofu}',
  '**/*.{tf,tofu}.json',
  '**/*.{yml,yaml}',
  '**/*.template.json',
  '**/*cloudformation*.json',
  '**/Dockerfile',
  '**/Dockerfile.*',
  '**/Containerfile',
]);
/**
 * Lockfiles are dependency data: their hashes and URLs make secret hits noisier, but a private registry
 * URL can carry a token (`https://user:token@…`). So they are scanned like any other file and their
 * secret hits are reported one step less severe.
 */
const LOCKFILES = matcher([
  '**/package-lock.json',
  '**/npm-shrinkwrap.json',
  '**/pnpm-lock.yaml',
  '**/yarn.lock',
  '**/bun.lock',
  '**/Cargo.lock',
  '**/poetry.lock',
  '**/uv.lock',
  '**/Pipfile.lock',
  '**/go.sum',
  '**/composer.lock',
  '**/Gemfile.lock',
]);

/** Severity of a possible secret found in `path`. */
export function secretSeverity(path: string): ScanSeverity {
  return LOCKFILES(path) ? 'medium' : 'high';
}

/**
 * A pull request must not be able to switch off the scan of its own changes. Its files are scanned
 * like any other, but each tool loads Lyzard's configuration (the tool's defaults) instead of one the
 * pull request adds, such as `.gitleaks.toml` or `.github/actionlint.yaml`, and is told not to honor
 * inline suppression comments. Trivy and ShellCheck have no such option: `disarmSuppressions` turns
 * their comments into plain ones in the copy the tools read.
 */
const TRUSTED_CONFIGS = {
  'gitleaks.toml': '[extend]\nuseDefault = true\n',
  'actionlint.yaml': '{}\n',
  'poutine.yml': '{}\n',
  'hadolint.yaml': '{}\n',
} as const;

async function trustedConfig(workspace: Workspace, name: keyof typeof TRUSTED_CONFIGS): Promise<string> {
  const path = join(workspace.home, name);
  await writeFile(path, TRUSTED_CONFIGS[name], { mode: 0o600 });
  return path;
}

/** Lowercases ASCII letters only, so that every index still matches the original string. */
const asciiLower = (text: string): string => text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/**
 * Neutralizes the inline suppressions no tool option can turn off, keeping every line's length so
 * that line and column numbers still match the pull request: `trivy:ignore` and `tfsec:ignore`
 * comments, and ShellCheck directives that disable checks (also inside workflow `run:` scripts):
 * every "shellcheck" before the last "disable=" of a line. Deliberately broad: rewriting a harmless
 * mention in the scan copy costs nothing. Forms only a YAML decoder reveals (escapes, folded lines)
 * are caught afterwards by `hiddenShellcheckDirectives`. Linear in the text's length: it reads
 * pull request content.
 */
export function disarmSuppressions(text: string): string {
  const lines = text.replace(/\b(trivy|tfsec):ignore/gi, '$1-ignore').split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const lower = asciiLower(line);
    const disable = lower.lastIndexOf('disable=');
    const first = lower.indexOf('shellcheck');
    if (disable < 0 || first < 0 || first >= disable) continue;
    lines[index] = line.slice(0, disable).replace(/shellcheck/gi, 'lyzard-off') + line.slice(disable);
  }
  return lines.join('\n');
}

/** Whether decoded text holds a ShellCheck directive that turns checks off. Linear. */
function disablesShellcheck(value: string): boolean {
  for (const line of value.split('\n')) {
    const lower = asciiLower(line);
    const at = lower.search(/shellcheck\s/);
    if (at >= 0 && lower.includes('disable=', at)) return true;
  }
  return false;
}

/** Terraform and OpenTofu files (and other HCL), and their JSON syntax. */
const TERRAFORM_HCL = /\.(tf|tofu|tfvars|hcl)$/i;
const TERRAFORM_JSON = /\.(tf|tofu)\.json$/i;
/** `source = "…"` and `"source": "…"`, escapes included; the alternatives cannot overlap, so matching is linear. */
const HCL_SOURCE = /(\bsource\s*=\s*)"((?:[^"\\\n]|\\.)*)"/g;
const JSON_SOURCE = /("source"\s*:\s*)"((?:[^"\\\n]|\\.)*)"/g;
/** Every `source =` assignment, to check what follows it. */
const HCL_ASSIGNMENT = /\bsource\s*(?:=(?!=)\s*|(?=\/\*))/g;
/**
 * The whole right-hand side of a checked assignment: one string literal, then only a comment, or a
 * comma and the next key of a one-line object (the value is still that one literal), up to the end of
 * the line or the block. No escapes, interpolation or directives inside, so what Lyzard reads is what
 * Trivy evaluates.
 */
const WHOLE_LITERAL = /"([^"\\\n$%]*)"[ \t]*(?:(?:,|#|\/\/)[^\n]*)?(?=\r?\n|\}|$)/y;
const isLocal = (value: string): boolean => /^\.{1,2}\//.test(value);

/**
 * Whether a module source in `path` is a local folder inside the repository. A path that climbs out
 * (`../../head/…`) could reach files Lyzard did not rewrite, so it does not count as local.
 */
function staysInside(path: string, value: string): boolean {
  if (!isLocal(value) || /[\\$%]/.test(value)) return false;
  const resolved = posix.normalize(posix.join(posix.dirname(path), value));
  return resolved !== '..' && !resolved.startsWith('../') && !resolved.startsWith('/');
}
/** Where remote module sources point in Trivy's copy: a local folder that does not exist. */
const NO_MODULE = './lyzard-remote-module';

export type IacCopy = { ok: true; text: string } | { ok: false; line: number };

const lineAt = (text: string, offset: number): number => text.slice(0, offset).split('\n').length;

/** Whether a decoded Terraform JSON value holds a `source` that is not a local folder of the repository. */
function remoteJsonSource(path: string, value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item) => remoteJsonSource(path, item));
  if (value === null || typeof value !== 'object') return false;
  return Object.entries(value).some(
    ([key, item]) => (key === 'source' && (typeof item !== 'string' || !staysInside(path, item))) || remoteJsonSource(path, item),
  );
}

/**
 * The copy of an infrastructure file Trivy reads. Trivy resolves the remote Terraform modules a file
 * names (the registry protocol reaches whatever host it names, a variable's default included) and no
 * option of `trivy config` turns that off. So every `source` string that is not a local path points at
 * a folder that does not exist, and the copy fails closed: a file is not given to Trivy at all when
 * any `source` afterwards is more than one plain string literal (a variable, a conditional, an
 * interpolation, an escape, an escaped JSON key) or names a folder outside the repository, which could
 * reach files Lyzard did not rewrite. Only line contents change, never line numbers.
 */
export function iacCopy(path: string, text: string): IacCopy {
  if (TERRAFORM_JSON.test(path)) {
    // JSON can spell a key with escapes ("sour\u0063e") and repeat it; neither is worth the risk.
    const escape = text.indexOf('\\u');
    if (escape >= 0) return { ok: false, line: lineAt(text, escape) };
    const copy = text.replace(JSON_SOURCE, (match: string, prefix: string, value: string) => (staysInside(path, value) ? match : `${prefix}"${NO_MODULE}"`));
    try {
      if (remoteJsonSource(path, JSON.parse(copy))) return { ok: false, line: 1 };
    } catch {
      return { ok: false, line: 1 };
    }
    return { ok: true, text: copy };
  }
  if (TERRAFORM_HCL.test(path)) {
    const copy = text.replace(HCL_SOURCE, (match: string, prefix: string, value: string) => (staysInside(path, value) ? match : `${prefix}"${NO_MODULE}"`));
    for (const assignment of copy.matchAll(HCL_ASSIGNMENT)) {
      WHOLE_LITERAL.lastIndex = assignment.index + assignment[0].length;
      const literal = WHOLE_LITERAL.exec(copy);
      if (!literal || !staysInside(path, literal[1]!)) return { ok: false, line: lineAt(copy, assignment.index) };
    }
    return { ok: true, text: copy };
  }
  return { ok: true, text };
}

/**
 * The copy of a changed file the tools read. Besides `disarmSuppressions`, a `.gitleaksignore` at the
 * root (which Gitleaks reads from the folder it scans, whatever `--gitleaks-ignore-path` says) has
 * every line commented out: still scanned for secrets, never applied.
 */
export function scanCopy(path: string, text: string): string {
  const disarmed = disarmSuppressions(text);
  return path === '.gitleaksignore' ? disarmed.replace(/^(?=.)/gm, '#') : disarmed;
}

/**
 * Line ranges of a workflow (the whole YAML string) where a ShellCheck directive that turns checks off
 * survives `disarmSuppressions` because YAML hides it from a plain text match (an escaped or folded
 * string). actionlint would honor it in the decoded `run:` script, so the review is told instead of
 * staying silent. The range covers the whole string, so a directive added in the middle of an existing
 * script still touches the change.
 */
export function hiddenShellcheckDirectives(text: string): Array<{ startLine: number; endLine: number }> {
  const ranges = new Map<string, { startLine: number; endLine: number }>();
  const lineCounter = new LineCounter();
  try {
    for (const document of parseAllDocuments(text, { uniqueKeys: false, lineCounter })) {
      if (!('contents' in document)) continue;
      visit(document, {
        Scalar(_key, node) {
          if (typeof node.value !== 'string' || !disablesShellcheck(node.value)) return undefined;
          // Every one is kept: the changed-lines filter decides which reach the review, so a cap could
          // let directives elsewhere in the file hide a new one.
          const start = node.range?.[0] ?? 0;
          const end = node.range?.[1] ?? start;
          const startLine = lineCounter.linePos(start).line;
          const endLine = Math.max(startLine, lineCounter.linePos(Math.max(start, end - 1)).line);
          ranges.set(`${startLine}:${endLine}`, { startLine, endLine });
          return undefined;
        },
      });
    }
  } catch {
    // Not YAML a tool can read either.
  }
  return [...ranges.values()].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
}

const absolute = (workspace: Workspace, path: string): string => join(workspace.head, ...path.split('/'));
const outFile = (workspace: Workspace, name: string): string => join(workspace.home, name);

async function readOutput(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return '';
  }
}

/** Throws when a tool failed without writing anything usable. */
function requireOutput(tool: string, text: string, stderr: string, code: number | null): string {
  if (text.trim() !== '') return text;
  throw new Error(`${tool} exited with ${code ?? 'a signal'}${stderr.trim() ? `: ${tidyMessage(stderr).slice(0, 200)}` : ''}`);
}

/** One step less severe, for results the tool itself is not confident about. */
function downgrade(severity: ScanSeverity): ScanSeverity {
  return ({ critical: 'high', high: 'medium', medium: 'low', low: 'info', info: 'info' } as const)[severity];
}

function capAt(severity: ScanSeverity, cap: ScanSeverity): ScanSeverity {
  const order: ScanSeverity[] = ['info', 'low', 'medium', 'high', 'critical'];
  return order.indexOf(severity) > order.indexOf(cap) ? cap : severity;
}

// ── Secrets ────────────────────────────────────────────────────────────────

const gitleaks: CodeScanner = {
  id: 'gitleaks',
  name: 'Gitleaks',
  targets: (files) => files,
  async scan(context, targets) {
    const { workspace } = context;
    const report = outFile(workspace, 'gitleaks.sarif');
    const output = await context.run({
      binary: 'gitleaks',
      args: [
        'dir', workspace.head, '--report-format', 'sarif', '--report-path', report, '--no-banner', '--redact=100', '--exit-code', '0',
        '--log-level', 'error', '--max-target-megabytes', '5',
        // A pull request must not be able to hide its own secret with a `gitleaks:allow` comment.
        '--ignore-gitleaks-allow', '--gitleaks-ignore-path', workspace.home, '--config', await trustedConfig(workspace, 'gitleaks.toml'),
      ],
      cwd: workspace.home,
      timeoutMs: context.timeoutMs,
      env: offlineEnv(workspace.home),
    });
    const text = requireOutput('gitleaks', await readOutput(report), output.stderr, output.code);
    const wanted = new Set(targets);
    const hits = parseSarif(text, {
      tool: 'gitleaks',
      kind: 'secret',
      root: workspace.head,
      severity: () => 'high',
      message: () => '',
    })
      .filter((hit) => wanted.has(hit.path))
      .map((hit) => ({ ...hit, severity: secretSeverity(hit.path), message: `Possible ${hit.rule} secret` }));
    return { hits, results: hits.length };
  },
};

interface TruffleHogLine {
  SourceMetadata?: { Data?: { Filesystem?: { file?: string; line?: number } } };
  DetectorName?: string;
  Verified?: boolean;
}

/** TruffleHog's JSON lines hold the raw secret; only the detector, file and line are read. */
export function parseTruffleHog(text: string, root: string): ScanHit[] {
  const hits: ScanHit[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let entry: TruffleHogLine;
    try {
      entry = JSON.parse(line) as TruffleHogLine;
    } catch {
      continue;
    }
    const location = entry.SourceMetadata?.Data?.Filesystem;
    const path = location?.file ? repositoryPath(location.file, root) : null;
    if (!path || !entry.DetectorName) continue;
    const lineNumber = Math.max(1, Math.trunc(location?.line ?? 1));
    hits.push({
      tool: 'trufflehog',
      rule: entry.DetectorName,
      kind: 'secret',
      severity: 'high',
      path,
      startLine: lineNumber,
      endLine: lineNumber,
      message: `Possible ${entry.DetectorName} credential (not verified against the provider)`,
      cwe: 'CWE-798',
      url: null,
    });
  }
  return hits;
}

const trufflehog: CodeScanner = {
  id: 'trufflehog',
  name: 'TruffleHog',
  targets: (files) => files,
  async scan(context, targets) {
    const { workspace } = context;
    // --no-verification: a found credential is never sent to its provider.
    const output = await context.run({
      binary: 'trufflehog',
      args: ['filesystem', workspace.head, '--json', '--no-verification', '--no-update', '--log-level=-1', '--no-ignore-tag'],
      cwd: workspace.home,
      timeoutMs: context.timeoutMs,
      env: offlineEnv(workspace.home),
    });
    if (output.code !== 0 && output.stdout.trim() === '') requireOutput('trufflehog', '', output.stderr, output.code);
    const wanted = new Set(targets);
    const hits = parseTruffleHog(output.stdout, workspace.head)
      .filter((hit) => wanted.has(hit.path))
      .map((hit) => ({ ...hit, severity: secretSeverity(hit.path) }));
    return { hits, results: hits.length };
  },
};

// ── Code ───────────────────────────────────────────────────────────────────

/** Opengrep prefixes rule ids with the config folder ("app.security-rules.lyzard.js.x"). */
export function opengrepRuleId(id: string): string {
  const own = id.lastIndexOf('lyzard.');
  return own >= 0 ? id.slice(own) : id;
}

/** Rules from the repository's `.lyzard/opengrep` are named `repo.<id>`, so they never pass for Lyzard's. */
export function repoRuleId(id: string): string {
  const marker = 'repo-rules.';
  const at = id.indexOf(marker);
  return `repo.${at >= 0 ? id.slice(at + marker.length) : id}`;
}

async function runOpengrep(
  context: ToolContext,
  config: string,
  targets: string[],
  name: string,
  ruleId: (id: string) => string,
): Promise<{ hits: ScanHit[]; errors: string[] }> {
  const { workspace } = context;
  const report = outFile(workspace, `${name}.sarif`);
  const output = await context.run({
    binary: 'opengrep',
    args: [
      'scan', '--config', config, '--sarif', '--output', report, '--quiet', '--timeout', '30', '--max-target-bytes', '2000000', '--jobs', '2',
      '--disable-nosem',
      ...targets.map((path) => absolute(workspace, path)),
    ],
    cwd: workspace.home,
    timeoutMs: context.timeoutMs,
    env: offlineEnv(workspace.home),
  });
  const text = requireOutput('opengrep', await readOutput(report), output.stderr, output.code);
  return {
    hits: parseSarif(text, { tool: 'opengrep', kind: 'code', root: workspace.head, ruleId }),
    errors: output.code === 0 ? [] : sarifErrors(text),
  };
}

const opengrep: CodeScanner = {
  id: 'opengrep',
  name: 'Opengrep',
  targets: (files) => files.filter((path) => CODE_FILES(path)),
  async scan(context, targets) {
    // Lyzard's rules and the repository's own run apart, so a broken rule file in the repository
    // cannot switch off the others.
    const own = await runOpengrep(context, context.rulesDir, targets, 'opengrep', opengrepRuleId);
    if (own.errors.length > 0 && own.hits.length === 0) throw new Error(own.errors[0]);
    const hits = [...own.hits];
    let detail: string | undefined;
    if (context.repoRules) {
      try {
        const repo = await runOpengrep(context, context.workspace.rules, targets, 'opengrep-repo', repoRuleId);
        hits.push(...repo.hits);
        if (repo.errors.length > 0) detail = `.lyzard/opengrep: ${repo.errors[0]}`;
      } catch (error) {
        detail = `.lyzard/opengrep: ${(error as Error).message}`;
      }
    }
    return { hits, results: hits.length, ...(detail ? { detail } : {}) };
  },
};

const bandit: CodeScanner = {
  id: 'bandit',
  name: 'Bandit',
  targets: (files) => files.filter((path) => PYTHON_FILES(path)),
  async scan(context, targets) {
    const { workspace } = context;
    const report = outFile(workspace, 'bandit.sarif');
    const output = await context.run({
      binary: 'bandit',
      args: ['-f', 'sarif', '-o', report, '-q', '--exit-zero', '--ignore-nosec', ...targets.map((path) => absolute(workspace, path))],
      cwd: workspace.home,
      timeoutMs: context.timeoutMs,
      env: offlineEnv(workspace.home),
    });
    const text = requireOutput('bandit', await readOutput(report), output.stderr, output.code);
    const hits = parseSarif(text, {
      tool: 'bandit',
      kind: 'code',
      root: workspace.head,
      severity: (result) => {
        const severity = severityWord(result.properties?.issue_severity);
        if (!severity) return null;
        return severityWord(result.properties?.issue_confidence) === 'low' ? downgrade(severity) : severity;
      },
    });
    return { hits, results: hits.length };
  },
};

// ── CI/CD pipelines ────────────────────────────────────────────────────────

const zizmor: CodeScanner = {
  id: 'zizmor',
  name: 'zizmor',
  targets: (files) => files.filter((path) => WORKFLOW_FILES(path)),
  async scan(context, targets) {
    const { workspace } = context;
    // --offline: no GitHub token is handed to it, and it makes no network calls.
    const output = await context.run({
      binary: 'zizmor',
      args: ['--format', 'sarif', '--offline', '--no-config', '--no-ignores', ...targets.map((path) => absolute(workspace, path))],
      cwd: workspace.home,
      timeoutMs: context.timeoutMs,
      env: offlineEnv(workspace.home),
    });
    const text = requireOutput('zizmor', output.stdout, output.stderr, output.code);
    const hits = parseSarif(text, {
      tool: 'zizmor',
      kind: 'workflow',
      root: workspace.head,
      ruleId: (id) => id.replace(/^zizmor\//, ''),
      severity: (result) => {
        const severity = severityWord(result.properties?.['zizmor/severity']);
        if (!severity) return null;
        return severityWord(result.properties?.['zizmor/confidence']) === 'low' ? downgrade(severity) : severity;
      },
    });
    return { hits, results: hits.length };
  },
};

interface ActionlintError {
  message?: string;
  filepath?: string;
  line?: number;
  kind?: string;
}

export function parseActionlint(text: string, root: string): ScanHit[] {
  let errors: ActionlintError[];
  try {
    errors = JSON.parse(text || '[]') as ActionlintError[];
  } catch {
    throw new Error('actionlint did not write valid JSON');
  }
  const hits: ScanHit[] = [];
  for (const error of errors) {
    if (!error.filepath || !error.message) continue;
    const path = repositoryPath(error.filepath, root);
    if (!path) continue;
    const message = error.message;
    const security = /untrusted|credential|secret|injection/i.test(message);
    const line = Math.max(1, Math.trunc(error.line ?? 1));
    // ShellCheck findings in `run:` scripts keep their own code and level (as the standalone ShellCheck
    // run does), so that two of them on one line are not merged into one.
    const shellcheck = error.kind === 'shellcheck' ? /\b(SC\d+):(error|warning|info|style)\b/.exec(message) : null;
    const shellcheckSeverity: ScanSeverity = shellcheck?.[2] === 'error' ? 'medium' : shellcheck?.[2] === 'warning' ? 'low' : 'info';
    hits.push({
      tool: 'actionlint',
      rule: shellcheck ? shellcheck[1]! : (error.kind ?? 'actionlint'),
      kind: 'workflow',
      severity: security ? 'high' : shellcheck ? shellcheckSeverity : error.kind === 'shellcheck' ? 'low' : 'medium',
      path,
      startLine: line,
      endLine: line,
      message: tidyMessage(message),
      cwe: security ? 'CWE-94' : null,
      url: null,
    });
  }
  return hits;
}

const actionlint: CodeScanner = {
  id: 'actionlint',
  name: 'actionlint',
  targets: (files) => files.filter((path) => path.startsWith('.github/workflows/') && /\.ya?ml$/i.test(path)),
  async scan(context, targets) {
    const { workspace } = context;
    const output = await context.run({
      binary: 'actionlint',
      args: ['-format', '{{json .}}', '-no-color', '-config-file', await trustedConfig(workspace, 'actionlint.yaml'), ...targets],
      cwd: workspace.head,
      timeoutMs: context.timeoutMs,
      env: offlineEnv(workspace.home),
    });
    // Exit 1 means "found problems"; anything above is a failure of the tool itself.
    if ((output.code ?? 2) > 1) requireOutput('actionlint', '', output.stderr, output.code);
    const hits = parseActionlint(output.stdout, workspace.head);
    for (const path of targets) {
      const text = await readOutput(absolute(workspace, path));
      for (const { startLine, endLine } of hiddenShellcheckDirectives(text)) {
        hits.push({
          tool: 'lyzard',
          rule: 'hidden-shellcheck-directive',
          kind: 'workflow',
          severity: 'medium',
          path,
          startLine,
          endLine,
          message:
            'A run: script turns ShellCheck checks off through an escaped or folded YAML string, so its shell code was not fully checked; read it by hand.',
          cwe: null,
          url: null,
        });
      }
    }
    return { hits, results: hits.length };
  },
};

const poutine: CodeScanner = {
  id: 'poutine',
  name: 'poutine',
  targets: (files) => files.filter((path) => PIPELINE_FILES(path)),
  async scan(context, targets) {
    const { workspace } = context;
    const output = await context.run({
      binary: 'poutine',
      args: ['analyze_local', workspace.head, '--format', 'sarif', '--quiet', '--disable-version-check', '--config', await trustedConfig(workspace, 'poutine.yml')],
      cwd: workspace.home,
      timeoutMs: context.timeoutMs,
      env: offlineEnv(workspace.home),
    });
    const text = requireOutput('poutine', output.stdout, output.stderr, output.code);
    const wanted = new Set(targets);
    const hits = parseSarif(text, {
      tool: 'poutine',
      kind: 'workflow',
      root: workspace.head,
      severity: (result) => {
        const severity = levelSeverity(result.level);
        if (!severity) return null;
        return result.properties?.['boost/confidence'] === 'low' ? downgrade(severity) : severity;
      },
    }).filter((hit) => wanted.has(hit.path));
    return { hits, results: hits.length };
  },
};

// ── Containers, shell scripts and infrastructure ───────────────────────────

const hadolint: CodeScanner = {
  id: 'hadolint',
  name: 'Hadolint',
  targets: (files) => files.filter((path) => DOCKER_FILES(path)),
  async scan(context, targets) {
    const { workspace } = context;
    const output = await context.run({
      binary: 'hadolint',
      args: [
        '-f', 'sarif', '--no-fail', '--disable-ignore-pragma', '--config', await trustedConfig(workspace, 'hadolint.yaml'),
        ...targets.map((path) => absolute(workspace, path)),
      ],
      cwd: workspace.home,
      timeoutMs: context.timeoutMs,
      env: offlineEnv(workspace.home),
    });
    const text = requireOutput('hadolint', output.stdout, output.stderr, output.code);
    const hits = parseSarif(text, {
      tool: 'hadolint',
      kind: 'container',
      root: workspace.head,
      // Mostly hardening and best practice: never above medium on its own.
      severity: (result: SarifResult) => capAt(levelSeverity(result.level) ?? 'low', 'medium'),
    }).map((hit) => ({ ...hit, url: hit.url ?? (hit.rule.startsWith('DL') ? `https://github.com/hadolint/hadolint/wiki/${hit.rule}` : null) }));
    return { hits, results: hits.length };
  },
};

interface ShellcheckComment {
  file?: string;
  line?: number;
  endLine?: number;
  level?: string;
  code?: number;
  message?: string;
}

export function parseShellcheck(text: string, root: string): ScanHit[] {
  let parsed: { comments?: ShellcheckComment[] };
  try {
    parsed = JSON.parse(text || '{"comments":[]}') as { comments?: ShellcheckComment[] };
  } catch {
    throw new Error('shellcheck did not write valid JSON');
  }
  const hits: ScanHit[] = [];
  for (const comment of parsed.comments ?? []) {
    if (!comment.file || !comment.message || comment.code === undefined) continue;
    const path = repositoryPath(comment.file, root);
    if (!path) continue;
    const start = Math.max(1, Math.trunc(comment.line ?? 1));
    hits.push({
      tool: 'shellcheck',
      rule: `SC${comment.code}`,
      kind: 'shell',
      severity: comment.level === 'error' ? 'medium' : 'low',
      path,
      startLine: start,
      endLine: Math.max(start, Math.trunc(comment.endLine ?? start)),
      message: tidyMessage(comment.message),
      cwe: null,
      url: `https://www.shellcheck.net/wiki/SC${comment.code}`,
    });
  }
  return hits;
}

const shellcheck: CodeScanner = {
  id: 'shellcheck',
  name: 'ShellCheck',
  targets: (files) => files.filter((path) => SHELL_FILES(path)),
  async scan(context, targets) {
    const { workspace } = context;
    const output = await context.run({
      binary: 'shellcheck',
      args: ['-f', 'json1', '-S', 'warning', '--norc', ...targets.map((path) => absolute(workspace, path))],
      cwd: workspace.home,
      timeoutMs: context.timeoutMs,
      env: offlineEnv(workspace.home),
    });
    if ((output.code ?? 2) > 1) requireOutput('shellcheck', '', output.stderr, output.code);
    const hits = parseShellcheck(output.stdout, workspace.head);
    return { hits, results: hits.length };
  },
};

/** Trivy's SARIF message repeats the artifact, type and severity; the sentence after "Message:" is the point. */
export function trivyMessage(text: string): string {
  return /Message: ([\s\S]*?)(?:\nLink: [\s\S]*)?$/.exec(text)?.[1] ?? text;
}

const trivy: CodeScanner = {
  id: 'trivy',
  name: 'Trivy (IaC)',
  targets: (files) => files.filter((path) => INFRA_FILES(path)),
  async scan(context, targets) {
    const { workspace } = context;
    const report = outFile(workspace, 'trivy.sarif');
    // Trivy reads its own copy of the infrastructure files, where no remote module source is left
    // (iacCopy): it looks such modules up from the worker, and no option stops it (`trivy config`
    // rejects --offline-scan; on `trivy fs` it does not stop the lookup either). It also runs behind a
    // dead proxy (offlineEnv), and the smoke test in CI fails if it connects to a module source again.
    const folder = join(workspace.root, 'iac');
    await mkdir(folder, { recursive: true });
    const skipped: ScanHit[] = [];
    for (const path of targets) {
      let text: string;
      try {
        text = await readFile(absolute(workspace, path), 'utf8');
      } catch {
        continue;
      }
      const copy = iacCopy(path, text);
      if (copy.ok) {
        await writeWorkspaceFile(folder, path, copy.text);
        continue;
      }
      skipped.push({
        tool: 'lyzard',
        rule: 'unchecked-module-source',
        kind: 'infrastructure',
        severity: 'medium',
        path,
        startLine: copy.line,
        endLine: copy.line,
        message:
          'A module source here is not a plain local path or string (a variable, an expression or an escape), so Lyzard could not keep the scanner from fetching it and left this file out of the infrastructure scan; check where the module comes from by hand.',
        cwe: 'CWE-918',
        url: null,
      });
    }
    // --skip-check-update: the checks embedded in the pinned binary.
    const output = await context.run({
      binary: 'trivy',
      args: [
        'config', '--format', 'sarif', '--output', report, '--quiet', '--exit-code', '0', '--skip-check-update', '--skip-version-check',
        '--disable-telemetry', '--config', '', '--ignorefile', '', '--cache-dir', join(workspace.home, 'trivy'), folder,
      ],
      cwd: workspace.home,
      timeoutMs: context.timeoutMs,
      env: offlineEnv(workspace.home),
    });
    const text = requireOutput('trivy', await readOutput(report), output.stderr, output.code);
    const wanted = new Set(targets);
    const hits = parseSarif(text, {
      tool: 'trivy',
      kind: 'infrastructure',
      root: folder,
      message: trivyMessage,
    }).filter((hit) => wanted.has(hit.path));
    const detail = skipped.length > 0 ? `${skipped.length} file(s) left out: module source not confirmed local` : undefined;
    return { hits: [...hits, ...skipped], results: hits.length + skipped.length, ...(detail ? { detail } : {}) };
  },
};

/** Every scanner of changed files, in the order the dashboard lists them. */
export const CODE_SCANNERS: CodeScanner[] = [opengrep, bandit, gitleaks, trufflehog, zizmor, actionlint, poutine, hadolint, shellcheck, trivy];
