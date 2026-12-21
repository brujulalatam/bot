import { basename, join } from 'node:path';
import picomatch from 'picomatch';
import { type ToolRunner, scannerEnv } from '@/security/process';
import { repositoryPath, scoreSeverity, severityWord, tidyMessage } from '@/security/sarif';
import { type DependencyAdvisory, SCAN_SEVERITY_RANK, type ScanSeverity, type SuspiciousPackage } from '@/security/types';

/** Lockfiles and manifests OSV-Scanner reads. */
export const DEPENDENCY_FILES = picomatch(
  [
    '**/package-lock.json',
    '**/npm-shrinkwrap.json',
    '**/pnpm-lock.yaml',
    '**/yarn.lock',
    '**/bun.lock',
    '**/Cargo.lock',
    '**/composer.lock',
    '**/Gemfile.lock',
    '**/go.mod',
    '**/gradle.lockfile',
    '**/packages.lock.json',
    '**/Pipfile.lock',
    '**/poetry.lock',
    '**/pdm.lock',
    '**/uv.lock',
    '**/requirements*.txt',
    '**/pubspec.lock',
    '**/mix.lock',
    '**/pom.xml',
  ],
  { dot: true },
);

/** Files where a pull request declares its direct dependencies. */
const DIRECT_MANIFESTS = picomatch(['**/package.json', '**/requirements*.txt', '**/pyproject.toml', '**/Pipfile', '**/setup.py', '**/setup.cfg'], {
  dot: true,
});

export interface OsvPackage {
  manifest: string;
  ecosystem: string;
  name: string;
  version: string;
  advisories: DependencyAdvisory[];
}

interface OsvVulnerability {
  id?: string;
  aliases?: string[];
  summary?: string;
  details?: string;
  database_specific?: { severity?: string };
  affected?: Array<{ package?: { name?: string }; ranges?: Array<{ type?: string; events?: Array<{ fixed?: string }> }> }>;
}

interface OsvOutput {
  results?: Array<{
    source?: { path?: string };
    packages?: Array<{
      package?: { name?: string; version?: string; ecosystem?: string };
      vulnerabilities?: OsvVulnerability[];
      groups?: Array<{ ids?: string[]; aliases?: string[]; max_severity?: string }>;
    }>;
  }>;
}

/** Known-malicious package reports in OSV (from the OpenSSF malicious packages feed). */
const isMalwareId = (id: string): boolean => id.startsWith('MAL-');

function fixedVersions(vulnerabilities: OsvVulnerability[], name: string): string[] {
  const fixed = new Set<string>();
  for (const vulnerability of vulnerabilities) {
    for (const affected of vulnerability.affected ?? []) {
      if (affected.package?.name && affected.package.name.toLowerCase() !== name.toLowerCase()) continue;
      // GIT ranges name commits, not versions anyone can install.
      for (const range of affected.ranges ?? []) {
        if (range.type === 'GIT') continue;
        for (const event of range.events ?? []) if (event.fixed) fixed.add(event.fixed);
      }
    }
  }
  return [...fixed].slice(0, 5);
}

/** OSV-Scanner's JSON (`--format json --all-packages`) as packages with their advisories. */
export function parseOsv(text: string, root: string): OsvPackage[] {
  let output: OsvOutput;
  try {
    output = JSON.parse(text) as OsvOutput;
  } catch {
    throw new Error('osv-scanner did not write valid JSON');
  }
  const packages: OsvPackage[] = [];
  for (const result of output.results ?? []) {
    const manifest = result.source?.path ? repositoryPath(result.source.path, root) : null;
    if (!manifest) continue;
    for (const entry of result.packages ?? []) {
      const name = entry.package?.name;
      const version = entry.package?.version ?? '';
      const ecosystem = entry.package?.ecosystem ?? '';
      if (!name) continue;
      const vulnerabilities = entry.vulnerabilities ?? [];
      const advisories: DependencyAdvisory[] = [];
      for (const group of entry.groups ?? []) {
        const primary = group.ids ?? [];
        if (primary.length === 0) continue;
        const members = vulnerabilities.filter((vulnerability) => vulnerability.id && (primary.includes(vulnerability.id) || group.aliases?.includes(vulnerability.id)));
        const aliases = (group.aliases ?? []).filter((alias) => !primary.includes(alias)).sort((a, b) => Number(b.startsWith('CVE-')) - Number(a.startsWith('CVE-')));
        const ids = [...primary, ...aliases];
        const score = Number(group.max_severity);
        const word = members.map((member) => severityWord(member.database_specific?.severity)).find((severity) => severity !== null) ?? null;
        const severity: ScanSeverity = ids.some(isMalwareId)
          ? 'critical'
          : Number.isFinite(score) && score > 0
            ? scoreSeverity(score)
            : (word ?? 'medium');
        const summary = members.map((member) => member.summary ?? '').find((text) => text.trim() !== '') ?? members[0]?.details ?? '';
        advisories.push({
          tool: 'osv-scanner',
          ecosystem,
          name,
          version,
          ids,
          summary: tidyMessage(summary).slice(0, 200),
          severity,
          manifest,
          fixed: fixedVersions(members, name),
          url: `https://osv.dev/vulnerability/${encodeURIComponent(primary[0]!)}`,
        });
      }
      packages.push({ manifest, ecosystem, name, version, advisories });
    }
  }
  return packages;
}

const packageKey = (manifest: string, ecosystem: string, name: string): string => `${manifest}\n${ecosystem.toLowerCase()}\n${name.toLowerCase()}`;

/**
 * Advisories the pull request brings in: present at the head commit and not at the base for the
 * same manifest and package. Moving a package to another version that is still affected by the
 * same advisory is not new.
 */
export function newAdvisories(head: OsvPackage[], base: OsvPackage[]): DependencyAdvisory[] {
  const before = new Set<string>();
  for (const pkg of base) {
    for (const advisory of pkg.advisories) before.add(`${packageKey(pkg.manifest, pkg.ecosystem, pkg.name)}\n${advisory.ids[0]}`);
  }
  return head.flatMap((pkg) =>
    pkg.advisories.filter((advisory) => !before.has(`${packageKey(pkg.manifest, pkg.ecosystem, pkg.name)}\n${advisory.ids[0]}`)),
  );
}

/** OSV-Scanner's lockfile argument: files named like requirements-dev.txt need their type spelled out. */
export function lockfileArgument(path: string): string {
  const name = basename(path);
  return /^requirements.*\.txt$/i.test(name) && name.toLowerCase() !== 'requirements.txt' ? `requirements.txt:${path}` : path;
}

/** Runs OSV-Scanner on manifests written under `folder`; an empty list when there are none. */
export async function scanManifests(run: ToolRunner, folder: string, manifests: string[], home: string, timeoutMs: number): Promise<OsvPackage[]> {
  if (manifests.length === 0) return [];
  const args = ['scan', 'source', '--format', 'json', '--all-packages', '--no-resolve'];
  for (const manifest of manifests) args.push('-L', lockfileArgument(join(folder, ...manifest.split('/'))));
  const output = await run({ binary: 'osv-scanner', args, cwd: home, timeoutMs, env: scannerEnv(home) });
  // 0: no vulnerabilities, 1: vulnerabilities found, 128: no packages found. Others are errors.
  if (output.code === 128) return [];
  if (output.code !== 0 && output.code !== 1) {
    throw new Error(`osv-scanner exited with ${output.code ?? 'a signal'}${output.stderr.trim() ? `: ${tidyMessage(output.stderr).slice(0, 200)}` : ''}`);
  }
  return parseOsv(output.stdout, folder);
}

// ── Malicious packages (GuardDog) ──────────────────────────────────────────

const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const PYPI_NAME = /^[a-z0-9][a-z0-9._-]*$/i;
const VERSION = /^[a-z0-9][a-z0-9.+_-]*$/i;

export interface PackageCandidate {
  ecosystem: 'npm' | 'pypi';
  name: string;
  version: string;
  manifest: string;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * npm and PyPI packages the pull request adds or moves to another version, the ones worth
 * inspecting first leading: dependencies named in a changed manifest (direct ones), then updates of
 * packages that were already there, then the rest. Names that could be read as options are dropped.
 */
export function packageCandidates(head: OsvPackage[], base: OsvPackage[], addedManifestLines: string[], limit: number): PackageCandidate[] {
  const before = new Map<string, Set<string>>();
  for (const pkg of base) {
    const key = packageKey(pkg.manifest, pkg.ecosystem, pkg.name);
    if (!before.has(key)) before.set(key, new Set());
    before.get(key)!.add(pkg.version);
  }
  const added = addedManifestLines.join('\n');
  const seen = new Set<string>();
  const ranked: Array<{ candidate: PackageCandidate; rank: number }> = [];
  for (const pkg of head) {
    const ecosystem = pkg.ecosystem === 'npm' ? 'npm' : pkg.ecosystem === 'PyPI' ? 'pypi' : null;
    if (!ecosystem) continue;
    if (!(ecosystem === 'npm' ? NPM_NAME : PYPI_NAME).test(pkg.name) || !VERSION.test(pkg.version)) continue;
    const previous = before.get(packageKey(pkg.manifest, pkg.ecosystem, pkg.name));
    if (previous?.has(pkg.version)) continue;
    const id = `${ecosystem}\n${pkg.name.toLowerCase()}\n${pkg.version}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const direct = new RegExp(`(^|[^\\w@/.-])${escapeRegExp(pkg.name)}($|[^\\w/.-])`, 'im').test(added);
    ranked.push({ candidate: { ecosystem, name: pkg.name, version: pkg.version, manifest: pkg.manifest }, rank: direct ? 0 : previous ? 1 : 2 });
  }
  return ranked
    .sort((a, b) => a.rank - b.rank || a.candidate.name.localeCompare(b.candidate.name))
    .slice(0, limit)
    .map((entry) => entry.candidate);
}

/** Lines a diff adds to the manifests that declare direct dependencies. */
export function addedManifestLines(files: Array<{ path: string; patch: string | null }>): string[] {
  return files
    .filter((file) => DIRECT_MANIFESTS(file.path) && file.patch)
    .flatMap((file) => file.patch!.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++')).map((line) => line.slice(1)));
}

interface GuardDogOutput {
  results?: Record<string, unknown>;
  risk_score?: { score?: number; label?: string };
}

const GUARDDOG_LABELS: Record<string, ScanSeverity> = { high_risk: 'critical', medium: 'high', medium_risk: 'high' };

/** GuardDog's verdict on one package: null unless its risk engine rates it medium or high. */
export function parseGuardDog(text: string, candidate: PackageCandidate): SuspiciousPackage | null {
  let output: GuardDogOutput;
  try {
    output = JSON.parse(text) as GuardDogOutput;
  } catch {
    throw new Error('guarddog did not write valid JSON');
  }
  const severity = GUARDDOG_LABELS[output.risk_score?.label ?? ''];
  if (!severity) return null;
  const rules = Object.entries(output.results ?? {})
    .filter(([rule, value]) => {
      if (rule.startsWith('capability-')) return false;
      if (typeof value === 'string') return value.trim() !== '';
      if (Array.isArray(value)) return value.length > 0;
      return value !== null && typeof value === 'object' && Object.keys(value).length > 0;
    })
    .map(([rule]) => rule)
    .sort();
  return { tool: 'guarddog', ecosystem: candidate.ecosystem, name: candidate.name, version: candidate.version, manifest: candidate.manifest, rules, severity };
}

export async function inspectPackage(run: ToolRunner, candidate: PackageCandidate, home: string, timeoutMs: number): Promise<SuspiciousPackage | null> {
  const output = await run({
    binary: 'guarddog',
    args: [candidate.ecosystem, 'scan', candidate.name, '--version', candidate.version, '--output-format', 'json'],
    cwd: home,
    timeoutMs,
    env: scannerEnv(home),
  });
  const json = output.stdout.slice(output.stdout.indexOf('{'));
  if (output.code !== 0 || json.trim() === '') {
    throw new Error(`guarddog exited with ${output.code ?? 'a signal'} on ${candidate.name}@${candidate.version}`);
  }
  return parseGuardDog(json, candidate);
}

// ── GitHub dependency review ───────────────────────────────────────────────

export interface DependencyChange {
  change_type?: string;
  manifest?: string;
  ecosystem?: string;
  name?: string;
  version?: string;
  vulnerabilities?: Array<{ severity?: string; advisory_ghsa_id?: string; advisory_summary?: string; advisory_url?: string }>;
}

/** Vulnerable packages the dependency graph says the pull request adds. */
export function parseDependencyReview(changes: DependencyChange[]): DependencyAdvisory[] {
  const key = (manifest: string, name: string, ghsa: string): string => `${manifest}\n${name.toLowerCase()}\n${ghsa.toUpperCase()}`;
  // Advisories of versions the pull request removes: moving to a version still affected is not new.
  const before = new Set<string>();
  for (const change of changes) {
    if (change.change_type !== 'removed' || !change.name || !change.manifest) continue;
    for (const vulnerability of change.vulnerabilities ?? []) {
      if (vulnerability.advisory_ghsa_id) before.add(key(change.manifest, change.name, vulnerability.advisory_ghsa_id));
    }
  }
  const advisories: DependencyAdvisory[] = [];
  for (const change of changes) {
    if (change.change_type !== 'added' || !change.name || !change.manifest) continue;
    for (const vulnerability of change.vulnerabilities ?? []) {
      if (!vulnerability.advisory_ghsa_id) continue;
      if (before.has(key(change.manifest, change.name, vulnerability.advisory_ghsa_id))) continue;
      advisories.push({
        tool: 'github-dependency-review',
        ecosystem: change.ecosystem ?? '',
        name: change.name,
        version: change.version ?? '',
        ids: [vulnerability.advisory_ghsa_id],
        summary: tidyMessage(vulnerability.advisory_summary ?? '').slice(0, 200),
        severity: severityWord(vulnerability.severity) ?? 'medium',
        manifest: change.manifest,
        fixed: [],
        url: vulnerability.advisory_url ?? null,
      });
    }
  }
  return advisories;
}

/**
 * One list from several sources: an advisory already reported for the same package and version
 * (by any of its ids) is not repeated. The first source wins; OSV goes first since it knows the
 * fixed versions.
 */
export function mergeAdvisories(...sources: DependencyAdvisory[][]): DependencyAdvisory[] {
  const merged: DependencyAdvisory[] = [];
  const seen = new Set<string>();
  for (const advisory of sources.flat()) {
    const keys = advisory.ids.map((id) => `${advisory.name.toLowerCase()}\n${advisory.version}\n${id.toUpperCase()}`);
    if (keys.some((key) => seen.has(key))) continue;
    keys.forEach((key) => seen.add(key));
    merged.push(advisory);
  }
  return merged.sort((a, b) => SCAN_SEVERITY_RANK[b.severity] - SCAN_SEVERITY_RANK[a.severity] || a.name.localeCompare(b.name));
}
