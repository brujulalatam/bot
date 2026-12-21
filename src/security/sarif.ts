import type { ScanHit, ScanKind, ScanSeverity } from '@/security/types';

/** The parts of SARIF 2.1.0 the scanners fill in. */
interface SarifRule {
  id?: string;
  helpUri?: string;
  shortDescription?: { text?: string };
  defaultConfiguration?: { level?: string };
  properties?: Record<string, unknown>;
}

export interface SarifResult {
  ruleId?: string;
  ruleIndex?: number;
  level?: string;
  message?: { text?: string };
  locations?: Array<{
    physicalLocation?: {
      artifactLocation?: { uri?: string; uriBaseId?: string };
      region?: { startLine?: number; endLine?: number };
    };
  }>;
  properties?: Record<string, unknown>;
}

interface SarifLog {
  runs?: Array<{
    invocations?: Array<{ toolExecutionNotifications?: Array<{ level?: string; message?: { text?: string } }> }>;
    tool?: { driver?: { rules?: SarifRule[] } };
    originalUriBaseIds?: Record<string, { uri?: string }>;
    results?: SarifResult[];
  }>;
}

export interface SarifOptions {
  tool: string;
  kind: ScanKind;
  /** Absolute folder the tool scanned; paths are made relative to it. */
  root: string;
  /** Tool-specific severity, when the tool says more than the SARIF level does. */
  severity?: (result: SarifResult, rule: SarifRule | undefined) => ScanSeverity | null;
  /** Turns the tool's rule id into a stable one (e.g. drops a config-folder prefix). */
  ruleId?: (id: string) => string;
  /** Rewrites the message (e.g. drops a boilerplate prefix). */
  message?: (text: string) => string;
}

const MAX_MESSAGE = 400;

const slash = (path: string): string => path.replace(/\\/g, '/');

/**
 * A result's file as a repository path. Tools write absolute paths, `file://` URIs, or paths
 * relative to the scanned folder or to a base URI; anything outside the scanned folder is null.
 */
export function repositoryPath(uri: string, root: string, base?: string): string | null {
  let path = uri;
  if (base) path = `${base.replace(/\/?$/, '/')}${path}`;
  if (path.startsWith('file://')) path = path.slice('file://'.length);
  try {
    path = decodeURIComponent(path);
  } catch {
    // Keep the raw text when it is not valid percent-encoding.
  }
  path = slash(path);
  // file:///C:/x on Windows leaves "/C:/x".
  if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
  const top = slash(root).replace(/\/+$/, '');
  const isAbsolute = path.startsWith('/') || /^[A-Za-z]:\//.test(path);
  if (isAbsolute) {
    if (path.toLowerCase().startsWith(`${top.toLowerCase()}/`)) path = path.slice(top.length + 1);
    else return null;
  }
  path = path.replace(/^(\.\/)+/, '');
  if (path === '' || path.split('/').some((segment) => segment === '..')) return null;
  return path;
}

export function scoreSeverity(score: number): ScanSeverity {
  if (score >= 9) return 'critical';
  if (score >= 7) return 'high';
  if (score >= 4) return 'medium';
  if (score > 0) return 'low';
  return 'info';
}

export function levelSeverity(level: string | undefined): ScanSeverity | null {
  switch (level) {
    case 'error':
      return 'high';
    case 'warning':
      return 'medium';
    case 'note':
      return 'low';
    case 'none':
      return 'info';
    default:
      return null;
  }
}

const SEVERITY_WORDS: Record<string, ScanSeverity> = {
  critical: 'critical',
  high: 'high',
  error: 'high',
  medium: 'medium',
  moderate: 'medium',
  warning: 'medium',
  low: 'low',
  note: 'low',
  informational: 'info',
  info: 'info',
  style: 'info',
};

export function severityWord(word: unknown): ScanSeverity | null {
  return typeof word === 'string' ? (SEVERITY_WORDS[word.toLowerCase()] ?? null) : null;
}

/** "CWE-78" from tags such as "external/cwe/cwe-78" or "CWE-78: OS Command Injection". */
export function cweOf(values: unknown[]): string | null {
  for (const value of values.flat()) {
    if (typeof value !== 'string') continue;
    const match = /cwe[-/](\d+)/i.exec(value);
    if (match) return `CWE-${match[1]}`;
  }
  return null;
}

export function tidyMessage(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_MESSAGE ? `${flat.slice(0, MAX_MESSAGE - 1)}…` : flat;
}

/** Results of a SARIF log as scan hits. Malformed entries are skipped, never thrown on. */
export function parseSarif(text: string, options: SarifOptions): ScanHit[] {
  let log: SarifLog;
  try {
    log = JSON.parse(text) as SarifLog;
  } catch {
    throw new Error(`${options.tool} did not write valid SARIF`);
  }
  const hits: ScanHit[] = [];
  for (const run of log.runs ?? []) {
    const rules = run.tool?.driver?.rules ?? [];
    const byId = new Map(rules.filter((rule) => rule.id).map((rule) => [rule.id!, rule]));
    for (const result of run.results ?? []) {
      const rule = (result.ruleIndex !== undefined ? rules[result.ruleIndex] : undefined) ?? byId.get(result.ruleId ?? '');
      const rawId = result.ruleId ?? rule?.id;
      if (!rawId) continue;
      const location = result.locations?.[0]?.physicalLocation;
      const uri = location?.artifactLocation?.uri;
      if (!uri) continue;
      const baseId = location?.artifactLocation?.uriBaseId;
      const base = baseId ? run.originalUriBaseIds?.[baseId]?.uri : undefined;
      const path = repositoryPath(uri, options.root, base);
      if (!path) continue;
      const startLine = Math.max(1, Math.trunc(location?.region?.startLine ?? 1));
      const endLine = Math.max(startLine, Math.trunc(location?.region?.endLine ?? startLine));

      const securityScore = Number(rule?.properties?.['security-severity']);
      const severity =
        options.severity?.(result, rule) ??
        (Number.isFinite(securityScore) && securityScore > 0 ? scoreSeverity(securityScore) : null) ??
        levelSeverity(result.level) ??
        levelSeverity(rule?.defaultConfiguration?.level) ??
        'medium';
      const message = tidyMessage(options.message?.(result.message?.text ?? '') ?? result.message?.text ?? rule?.shortDescription?.text ?? '');
      const tags = [rule?.properties?.tags, result.properties?.tags, rule?.properties?.cwe, rule?.properties?.['cwe']];
      hits.push({
        tool: options.tool,
        rule: options.ruleId ? options.ruleId(rawId) : rawId,
        kind: options.kind,
        severity,
        path,
        startLine,
        endLine,
        message,
        cwe: cweOf(tags.filter((tag) => tag !== undefined) as unknown[]),
        url: typeof rule?.helpUri === 'string' ? rule.helpUri : null,
      });
    }
  }
  return hits;
}

/** Errors a tool reported about its own run (e.g. a rule file it could not load). */
export function sarifErrors(text: string): string[] {
  try {
    const log = JSON.parse(text) as SarifLog;
    return (log.runs ?? [])
      .flatMap((run) => run.invocations ?? [])
      .flatMap((invocation) => invocation.toolExecutionNotifications ?? [])
      .filter((notification) => notification.level === 'error')
      .map((notification) => tidyMessage(notification.message?.text ?? 'error'));
  } catch {
    return [];
  }
}
