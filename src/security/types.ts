/** Severity as security tools report it; mapped to Lyzard's severities only for direct findings. */
export type ScanSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export const SCAN_SEVERITY_RANK: Record<ScanSeverity, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

/** What a result is about; decides how it is shown and whether Claude can check it. */
export type ScanKind = 'code' | 'secret' | 'workflow' | 'infrastructure' | 'container' | 'shell';

/**
 * One result of a tool on a changed file. `message` comes from the tool and may quote repository
 * text, so it is untrusted data like the diff. Secret values never get here: parsers keep only the
 * detector, the file and the line.
 */
export interface ScanHit {
  tool: string;
  rule: string;
  kind: ScanKind;
  severity: ScanSeverity;
  path: string;
  startLine: number;
  endLine: number;
  message: string;
  cwe: string | null;
  url: string | null;
}

/** A dependency the pull request adds or moves to a version with known vulnerabilities. */
export interface DependencyAdvisory {
  tool: string;
  ecosystem: string;
  name: string;
  version: string;
  /** Advisory ids: the primary one (GHSA, PYSEC, RUSTSEC…) first, then aliases such as CVEs. */
  ids: string[];
  summary: string;
  severity: ScanSeverity;
  /** The lockfile or manifest that declares it. */
  manifest: string;
  /** Versions that fix it, when the advisory says. */
  fixed: string[];
  url: string | null;
  /** Line of the manifest that names the package, when it could be found. */
  line?: number | null;
}

/** A dependency the pull request adds whose published code looks malicious. */
export interface SuspiciousPackage {
  tool: string;
  ecosystem: 'npm' | 'pypi';
  name: string;
  version: string | null;
  manifest: string;
  /** The heuristics that fired, e.g. threat-network-exfiltration. */
  rules: string[];
  severity: ScanSeverity;
  line?: number | null;
}

export type ToolStatus = 'ok' | 'skipped' | 'unavailable' | 'failed' | 'timeout';

export interface ToolRun {
  id: string;
  name: string;
  status: ToolStatus;
  /** Results before the changed-lines filter. */
  results: number;
  durationMs: number;
  detail?: string;
}

export interface SecurityScan {
  /** Results on changed lines (or changed files), deduplicated, most severe first. */
  hits: ScanHit[];
  /** Results dropped because they sit on code the pull request did not change. */
  outside: number;
  advisories: DependencyAdvisory[];
  packages: SuspiciousPackage[];
  tools: ToolRun[];
}

/** What the dashboard keeps about the scan of a review. */
export interface SecuritySummary {
  tools: ToolRun[];
  /** Results on the changed code. */
  hits: number;
  /** Of those, shown to Claude with the code they point at. */
  shown: number;
  /** Findings Claude confirmed from scanner results. */
  confirmed: number;
  /** Dependencies (package and version) with advisories the pull request brings in. */
  advisories: number;
  packages: number;
  outside: number;
}
