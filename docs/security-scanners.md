# Security scanners

Before every review, Lyzard runs a set of deterministic security tools on the files the pull request changes.
Their results don't post anything by themselves. They go to Claude as **leads**: Claude reads the code each
result points at, reports the real problems as findings and drops the false positives. A finding that
confirms a scanner result shows which tools found it ("Detected by").

There is one exception: a dependency the pull request adds or updates that has known advisories, or that looks
malicious. It becomes a finding of its own without Claude, since there is no code to judge, only a version.

The dashboard gets a **🛡️ Security scan** section. It lists each tool, its status and how many results it had,
plus how many results were confirmed and how many sat on code the pull request does not change.

## Tools

| Id | Tool | What it checks | License |
|---|---|---|---|
| `opengrep` | [Opengrep](https://github.com/opengrep/opengrep) 2.2.0 | Code: injection (command, SQL, code, HTML), taint from request data to dangerous sinks, weak crypto, JWT misuse, TLS checks turned off, unsafe deserialization, insecure cookies and CORS. Runs **Lyzard's own rule pack** (`security-rules/`, JS/TS, Python, Go, Java/Kotlin, C#, PHP, Ruby), then the repository's rules from `.lyzard/opengrep/*.yml` if it has any. | LGPL-2.1 (engine); the rules are this repository's (Apache-2.0) |
| `bandit` | [Bandit](https://github.com/PyCQA/bandit) 1.9.4 | Python code. | Apache-2.0 |
| `gitleaks` | [Gitleaks](https://github.com/gitleaks/gitleaks) 8.30.1 | Secrets in changed files (run with `--redact`). | MIT |
| `trufflehog` | [TruffleHog](https://github.com/trufflesecurity/trufflehog) 3.100.2 | Secrets, with more than 800 detectors. Run with `--no-verification`, so a found credential is never sent to its provider. | AGPL-3.0, run as an unmodified separate binary |
| `zizmor` | [zizmor](https://github.com/zizmorcore/zizmor) 1.33.1 | GitHub Actions: template injection, dangerous triggers, unpinned actions, credential persistence, excessive permissions. Run `--offline`. | MIT |
| `actionlint` | [actionlint](https://github.com/rhysd/actionlint) 1.7.12 | GitHub Actions: untrusted expressions in scripts, invalid workflows. | MIT |
| `poutine` | [poutine](https://github.com/boostsecurityio/poutine) 1.1.7 | CI/CD supply chain on GitHub Actions, GitLab CI, Azure Pipelines and Tekton: untrusted checkout with execution, injection. | Apache-2.0 |
| `hadolint` | [Hadolint](https://github.com/hadolint/hadolint) 2.17.0 | Dockerfiles. Capped at medium, since most of its rules are hardening. | GPL-3.0, unmodified binary |
| `shellcheck` | [ShellCheck](https://github.com/koalaman/shellcheck) 0.12.0 | Shell scripts (warnings and errors). | GPL-3.0, unmodified binary |
| `trivy` | [Trivy](https://github.com/aquasecurity/trivy) 0.77.0 (`trivy config`) | IaC: Terraform, CloudFormation, Kubernetes, Helm, Dockerfiles. Uses the checks embedded in the pinned binary (`--skip-check-update`). | Apache-2.0 |
| `osv-scanner` | [OSV-Scanner](https://github.com/google/osv-scanner) 2.8.0 | Known vulnerabilities, and known malicious packages (`MAL-` ids from the OpenSSF feed), in the lockfiles and manifests the PR changes: npm, pnpm, Yarn, Bun, Cargo, Go, PyPI (requirements, Poetry, uv, Pipenv, PDM), Composer, Bundler, Maven, Gradle, NuGet, Pub and Mix. Only advisories the PR brings in count, compared with the merge base. | Apache-2.0 |
| `guarddog` | [GuardDog](https://github.com/DataDog/guarddog) 3.2.0 | Malicious code in the npm and PyPI packages the PR adds or updates: exfiltration, obfuscation, install scripts, typosquatting. Direct dependencies go first, then updates, at most `max_package_checks` per review. Only "medium" and "high risk" verdicts are reported. | Apache-2.0 |
| `github-code-scanning` | GitHub API | Open code scanning alerts on the PR (CodeQL or any SARIF upload the repository runs). Needs the app's `Code scanning alerts: read` permission. | — |
| `github-dependency-review` | GitHub API | Vulnerable dependencies the dependency graph says the PR adds. | — |

A tool whose files are not in the PR shows as "nothing to scan" and is left out of the table. A tool that is
not installed (outside the Docker image) shows as "not available". A tool that fails or times out never fails the
review.

## What reaches Claude

- Only results on the **changed lines** (±2 lines) count by default; `security.scope: changed_files` widens
  that to the whole changed files. The rest is counted ("N results on code this PR does not change").
- Up to 60 results go into the prompt, most severe first, only for files whose diff Claude sees, with ids
  `S1`, `S2`… in a `<security_scan>` block. Claude lists the ids a finding confirms in `scanner_refs`.
- Tool messages can quote repository text, so the block is treated as untrusted data like the diff: Lyzard's
  prompt tags are defused inside it.
- Files with a high or critical result count as security-sensitive for model routing, so they get the deep tier.
- The review prompt also carries a security methodology written for Lyzard. It covers untrusted input to
  sinks, access control, secrets, crypto and sessions, unsafe parsing, money and concurrency, AI features,
  smart contracts, CI/CD and infrastructure. The checklist draws on the
  [OWASP Top 10](https://owasp.org/Top10/), the [CWE Top 25](https://cwe.mitre.org/top25/) and the
  [OWASP Top 10 for LLM applications](https://genai.owasp.org/llm-top-10/).

## Isolation

- Up to 250 changed files are scanned per review, and the scan adds at most 10 dependency findings (the
  most severe; the section's headline counts them all).
- The scan writes the changed files at the head commit (and changed manifests at the merge base) to a temporary
  folder. It never clones the repository or runs its code, and it removes the folder afterwards.
- Every tool runs with a bare environment: `PATH`, a temporary `HOME`/`TMPDIR` and locale. The GitHub App key,
  Claude key, Stellar secret and backend key are never passed on. Each run has a time limit
  (`LYZARD_SECURITY_TIMEOUT_SECONDS`, default 240) and an output cap. A tool runs in its own process group,
  and the whole group is killed when it hits a limit or exits, so helpers it starts cannot outlive it.
- A pull request cannot switch off the scan of its own changes. Config and ignore files it adds
  (`.gitleaks.toml`, `.gitleaksignore`, `zizmor.yml`, `.github/actionlint.yaml`, `poutine.yml`, `.hadolint.yaml`,
  `.shellcheckrc`, `trivy.yaml`, `.trivyignore`…) are scanned like any other file, but never used: every tool
  loads Lyzard's configuration, which is the tool's defaults. Inline suppressions are not honored either:
  `nosemgrep`, `# nosec`, `gitleaks:allow`, `trufflehog:ignore`, `# hadolint ignore=` and zizmor's ignore comments
  through each tool's option, and `trivy:ignore`, `tfsec:ignore` and `# shellcheck disable=` (which no option turns
  off) by rewriting them into plain comments of the same length in the copy the tools read. A `run:` script that
  hides such a directive in an escaped or folded YAML string is reported to the review instead. A root
  `.gitleaksignore`, which Gitleaks reads from the folder it scans whatever it is told, is commented out in the
  copy. Opengrep rules of the repository's own come from the default branch only.
- Secret values are never kept: parsers read only the detector, file and line (TruffleHog's raw match is
  dropped, Gitleaks runs with `--redact`).
- Package names from lockfiles are checked before they reach GuardDog, so none can pass for a command-line
  option.

## Network use

Most tools run offline. These do not:

- **OSV-Scanner** sends the names and versions of the changed manifests' packages to `api.osv.dev`. It never
  sends code.
- **GuardDog** downloads the packages it inspects from npm or PyPI. It also refreshes its lists of popular
  packages from `packages.ecosyste.ms` once a month, and a failed refresh is harmless.
- The **GitHub** sources call the GitHub API with the installation token.

Every other tool runs offline, behind a proxy nothing listens on: a tool that tries to reach a host a pull
request names fails at once instead of making the worker send the request. Trivy needs more than that: it
looks up the remote Terraform modules a file names through the registry protocol (a request to whatever host
the `source` names, a variable's default included), and no option of `trivy config` stops it. Trivy reads its
own copy of the infrastructure files, where every `source` string that is not a local folder inside the
repository (a remote address, an interpolation, a path that climbs out of the repository towards files Lyzard
did not rewrite) points at a folder that does not exist. The copy fails closed: a file where any `source` is
more than one plain string literal (a variable, a conditional, an escaped JSON key) is left out of Trivy's scan,
and the review gets a medium result asking to check that module by hand. The image has no git, ssh or hg, so no transport bypasses the proxy, and a
network namespace (`unshare -n`) is not allowed inside the container. The smoke test in CI listens on the port
its fixture's remote modules (a variable and an escaped key among them), Helm chart repository and Ansible role
name, and fails if any tool connects.

Turn them off per repository with `security.dependencies: false`, `security.malicious_packages: false` or
`security.github_alerts: false`.

## Configuration

In `.lyzard.yml` on the default branch:

```yaml
security:
  enabled: true
  scope: changed_lines # or changed_files
  skip_tools: [hadolint] # any id from the table
  ignore_paths: ["test/fixtures/**"] # on top of review.ignore_paths
  dependencies: true
  malicious_packages: true
  max_package_checks: 10
  github_alerts: true
```

The repository's own Opengrep rules go in `.lyzard/opengrep/*.yml` on the default branch (at most 20 files of
200 KB each). They run apart from Lyzard's, so a broken rule file only shows up as a note on the Opengrep row.
Their results are named `repo.<rule id>`.

The operator can turn the whole scan off with `LYZARD_SECURITY_SCAN=off`.

## Tools left out, and why

- **Semgrep's rule registry** (and the `semgrep-rules` repository) is under the
  [Semgrep Rules License](https://semgrep.dev/legal/rules-license), which does not allow using the rules in a
  hosted product. The community fork [opengrep-rules](https://github.com/opengrep/opengrep-rules) adds the
  Commons Clause, which forbids selling. So Lyzard runs the Opengrep engine (LGPL) with its own rules.
- **CodeQL CLI**: its [license](https://github.com/github/codeql-cli-binaries/blob/main/LICENSE.md) allows
  analysis of open source code only, unless the repository has GitHub Advanced Security. It also needs to build
  the code. Lyzard reads CodeQL's results through the code scanning API instead, where the repository runs it.
- **Bearer CLI** is under the Elastic License 2.0, which forbids offering it as a managed service.
- **Brakeman**'s license forbids commercial SaaS use.
- **gosec** and **govulncheck** need the module's dependencies downloaded or built. OSV-Scanner covers Go
  advisories, and the Opengrep pack covers the common Go sinks.
- **npm audit, pip-audit, cargo-audit**: OSV-Scanner covers all of them with one database.
- **Checkov** overlaps with Trivy and is heavy. **Terrascan** is archived. **KICS** is covered by Trivy.

## Bumping a tool

Every binary is pinned by version **and sha256** in the Dockerfile's `scanners` stage. Trivy's release channel
was compromised in March 2026 (a malicious v0.69.4 was published), which is why every download is checked.

1. Read the release notes.
2. Change the version, download the asset, and compare its sha256 with the checksum file the project publishes.
   zizmor, ShellCheck and Opengrep publish none: measure it, and check the release against the project's
   GitHub release page.
3. Update `ARG <TOOL>=… <TOOL>_SHA256=…`, and the table above.
4. Build the image. CI checks that every tool starts as the worker user, runs every tool on
   `test/fixtures/security-smoke` (`node dist/security/smoke.js`, which fails unless each one finishes) and runs
   the rule pack's tests. The same applies to a changed flag: check it against the tool's `--help` for the
   subcommand Lyzard uses (`trivy config` takes fewer flags than `trivy fs`, for example).

## The rule pack

`security-rules/*.yml` are Lyzard's Opengrep rules. Each has CWE and OWASP metadata, a confidence and a
severity. Next to each rule file is a test file with the same name (`javascript.js`, `python.py`, `go.go`,
`jvm-dotnet-php-ruby.java`, `jvm-dotnet-php-ruby.php`). It marks the lines a rule must match with `// ruleid:`
and the ones it must not with `// ok:`. Run the tests with:

```bash
opengrep scan --test security-rules
```

or inside the image:

```bash
docker run --rm --entrypoint sh -v "$PWD/security-rules:/rules:ro" <image> -c 'cp -r /rules /tmp/r && opengrep scan --test /tmp/r'
```

Only the `.yml` files ship in the image.
