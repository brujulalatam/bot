import { createHash } from 'node:crypto';
import type { StoredFinding } from '@/dashboard/state';
import { type Messages, SEVERITY_RANK, type Severity, atLeast } from '@/i18n/messages';
import { type DependencyAdvisory, SCAN_SEVERITY_RANK, type ScanSeverity, type SecurityScan, type SuspiciousPackage } from '@/security/types';

const FINDING_SEVERITY: Record<ScanSeverity, Severity> = { critical: 'critical', high: 'major', medium: 'minor', low: 'nit', info: 'nit' };
const MAX_ADVISORIES_LISTED = 8;
/**
 * Most findings the scan adds to a review. A new lockfile can bring dozens of vulnerable packages;
 * the most severe ones are listed and the dashboard counts the rest, so the comment stays under
 * GitHub's size limit.
 */
const MAX_SCANNER_FINDINGS = 10;

/** Stable across pushes: the same dependency keeps its finding id while it stays in the pull request. */
function dependencyId(kind: string, manifest: string, name: string, version: string): string {
  return createHash('sha1').update(`${kind}\n${manifest}\n${name.toLowerCase()}\n${version}`).digest('hex').slice(0, 8);
}

function maxSeverity(severities: ScanSeverity[]): ScanSeverity {
  return severities.reduce<ScanSeverity>((top, severity) => (SCAN_SEVERITY_RANK[severity] > SCAN_SEVERITY_RANK[top] ? severity : top), 'info');
}

/** Markdown-safe inline text from an advisory database (no links, tags or table breaks of its own). */
function plain(text: string): string {
  return text.replace(/[<>[\]`|]/g, ' ').replace(/\s+/g, ' ').trim();
}

function advisoryLine(advisory: DependencyAdvisory, m: Messages): string {
  const [primary, ...aliases] = advisory.ids;
  const id = advisory.url ? `[${plain(primary ?? '')}](${advisory.url})` : `\`${plain(primary ?? '')}\``;
  const cve = aliases.find((alias) => alias.startsWith('CVE-'));
  const parts = [`${id}${cve ? ` (${plain(cve)})` : ''}`, advisory.severity];
  if (advisory.summary) parts.push(plain(advisory.summary));
  if (advisory.fixed.length > 0) parts.push(m.security.fixedIn(advisory.fixed.map(plain).join(', ')));
  return `- ${parts.join(' · ')}`;
}

function base(path: string, line: number | null | undefined): Pick<StoredFinding, 'path' | 'startLine' | 'endLine' | 'fix' | 'inDiff' | 'inlineCommentId' | 'status' | 'appliedSha' | 'scanner'> {
  const at = line ?? 1;
  return { path, startLine: at, endLine: at, fix: null, inDiff: false, inlineCommentId: null, status: 'open', appliedSha: null, scanner: true };
}

/**
 * Findings the scan reports without Claude: one per dependency with known advisories, one per
 * package that looks malicious. Below `minSeverity` they are left out, like Claude's findings.
 */
export function scannerFindings(scan: SecurityScan, m: Messages, minSeverity: Severity): StoredFinding[] {
  const findings: StoredFinding[] = [];
  const reportedMalicious = new Set<string>();

  const byPackage = new Map<string, DependencyAdvisory[]>();
  for (const advisory of scan.advisories) {
    const key = `${advisory.manifest}\n${advisory.name.toLowerCase()}\n${advisory.version}`;
    if (!byPackage.has(key)) byPackage.set(key, []);
    byPackage.get(key)!.push(advisory);
  }
  for (const advisories of byPackage.values()) {
    const first = advisories[0]!;
    const malicious = advisories.some((advisory) => advisory.ids.some((id) => id.startsWith('MAL-')));
    const severity = malicious ? 'critical' : FINDING_SEVERITY[maxSeverity(advisories.map((advisory) => advisory.severity))];
    if (!atLeast(severity, minSeverity)) continue;
    const listed = advisories.slice(0, MAX_ADVISORIES_LISTED).map((advisory) => advisoryLine(advisory, m));
    if (advisories.length > MAX_ADVISORIES_LISTED) listed.push(`- … +${advisories.length - MAX_ADVISORIES_LISTED}`);
    if (malicious) reportedMalicious.add(`${first.name.toLowerCase()}\n${first.version}`);
    findings.push({
      id: dependencyId(malicious ? 'malicious' : 'vulnerable', first.manifest, first.name, first.version),
      ...base(first.manifest, first.line),
      severity,
      category: 'security',
      title: malicious
        ? m.security.maliciousTitle(plain(first.name), plain(first.version))
        : m.security.vulnerableTitle(plain(first.name), plain(first.version), advisories.length),
      explanation: [malicious ? m.security.knownMalicious : m.security.vulnerableIntro, '', ...listed, ...(malicious ? [] : ['', m.security.upgradeHint])].join('\n'),
      sources: [...new Set(advisories.map((advisory) => advisory.tool))].map((tool) => ({ tool, rule: 'advisory' })),
    });
  }

  for (const pkg of scan.packages) {
    if (reportedMalicious.has(`${pkg.name.toLowerCase()}\n${pkg.version ?? ''}`)) continue;
    const severity = FINDING_SEVERITY[pkg.severity];
    if (!atLeast(severity, minSeverity)) continue;
    findings.push(suspiciousFinding(pkg, severity, m));
  }
  return findings.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]).slice(0, MAX_SCANNER_FINDINGS);
}

function suspiciousFinding(pkg: SuspiciousPackage, severity: Severity, m: Messages): StoredFinding {
  const version = pkg.version ?? '?';
  const rules = pkg.rules.length > 0 ? pkg.rules.slice(0, 8).map((rule) => `\`${plain(rule)}\``).join(', ') : 'risk score';
  return {
    id: dependencyId('suspicious', pkg.manifest, pkg.name, version),
    ...base(pkg.manifest, pkg.line),
    severity,
    category: 'security',
    title: m.security.maliciousTitle(plain(pkg.name), plain(version)),
    explanation: [m.security.suspiciousIntro(rules), '', m.security.suspiciousHint].join('\n'),
    sources: [{ tool: pkg.tool, rule: pkg.rules[0] ?? 'risk-score' }],
  };
}
