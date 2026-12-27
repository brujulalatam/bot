# 🦎 Lyzard bot

Lyzard reviews pull requests with Claude. It keeps everything in one dashboard comment per pull
request, explains failing CI, pushes fixes when someone ticks a checkbox or asks for a change, and
reviews whole projects on request.

This repository is the **worker**: a NestJS application context with no HTTP server and no database.
GitHub sends webhooks to the Brújula backend ([brujulalatam/backend](https://github.com/brujulalatam/backend),
`POST /v1/github/webhooks`), which stores each delivery and queues it in Postgres. The bot pulls jobs
from the backend's bot API (`/api/v2/bot/*`, documented in the backend's `docs/bot-api.md`), does the work
with GitHub, Claude and Stellar, and writes every result back there: project reports, routing memory,
the daily spend, pull request statuses. The dashboard ([brujulalatam/dashboard](https://github.com/brujulalatam/dashboard))
reads them through the backend.

```
GitHub ──webhooks──▶ backend (Postgres queue) ◀──long poll / results── bot ──▶ GitHub, Claude, Stellar
                         ▲
dashboard ───────────────┘
```

## What it does

| Feature | How it works |
|---|---|
| **Code review** | On every opened or updated PR, Claude reads the annotated diff, the full new version of the changed files and your repository rules, and reports only actionable problems, ranked by severity. |
| **One living dashboard** | A single comment with collapsible sections: CI failure analysis, code review, checks & automations, tips. It is edited in place and moved down after a push when it got buried. |
| **Few inline comments** | Only findings at or above `inline_min_severity` (default `major`) get an inline comment, with a GitHub suggestion block when there is a fix. Fixed issues get their threads resolved. |
| **One-click fixes** | Every finding, whatever its severity, comes with a fix and an "Apply this fix" checkbox (plus "apply all"). A fix can change several places and files, or add a file. Ticking it commits the fix to the PR branch, never force-pushing. Only a change that a person has to decide (a product or policy choice, a secret, something outside the repository) has no fix: the finding says why and lists three ways to resolve it as checkboxes, in its review thread and on the dashboard. A collaborator with write access ticks one and Lyzard pushes it as a commit; `@lyzard apply option N` (in its thread, or followed by the finding id in the conversation) does the same. Only one option of a finding is applied: once one is picked it shows checked, then pushed, and the others stay as text. A pick that pushed nothing offers them again. An option that changes files CI or the build runs on its own (`package.json`, workflows, Dockerfiles…) goes to its own pull request against the branch, opened in the name of whoever picked it (see [Changes in their own pull request](#changes-in-their-own-pull-request)). Both need chat enabled (`chat.enabled`). |
| **Security scan** | Before each review, a dozen pinned security tools scan the changed files: Opengrep with Lyzard's own rules (and yours in `.lyzard/opengrep`), Bandit, Gitleaks, TruffleHog, zizmor, actionlint, poutine, Hadolint, ShellCheck and Trivy, plus OSV-Scanner and GuardDog for the dependencies a PR adds or updates. Results on the changed lines reach Claude as leads it must confirm in the code; vulnerable or malicious new dependencies become findings of their own. See [docs/security-scanners.md](docs/security-scanners.md). |
| **CI failure analysis** | When GitHub Actions (or another CI reporting check runs) fails, Lyzard reads the logs, groups failures with the same root cause, classifies them as code / flaky / infrastructure, and offers a fix or a re-run. Optional autofix with an attempt limit. |
| **Chat** | Mention `@lyzard` in a PR comment or an inline thread to ask a question or request a change (`@lyzard rename this to fetchUser`). Change requests are pushed as a commit. |
| **PR summary** | Adds a summary and a per-file walkthrough to the PR description, inside markers, without touching the author's text. |
| **Merge gate** | A `Lyzard` check run fails when there are findings in `block_on` (default `critical`). Make it a required check to block merges. |
| **Dependency releases** | When CI fails because a `package.json` pins a version tag that another repository of the same owner has not released, the analysis offers to release it. A person with write access to both repositories ticks the box (or says `@lyzard release dependency`); Lyzard opens the version pull request there (from the pending changesets, or one plain bump), merges it once its checks pass, waits for that repository's own release workflow to publish the tag, then updates `bun.lock` or re-runs the failed jobs. It never creates the tag, and never merges a commit it did not write. `merge.releases: false` in the other repository leaves the merge to a person. |
| **Auto-merge** | Opt in with `merge.auto`: Lyzard waits until the changes it asked for are made (pushed, or applied with its "Apply this fix" checkboxes), and once its review of the head commit has no open findings in `merge.hold_on` (default: every severity) and every check passed, it merges the PR and deletes its branch. Stacked PRs move to the merged PR's base first. |
| **Merged branch cleanup** | Opt in with `cleanup.merged_branches`: when a PR is merged, by Lyzard or by hand, Lyzard deletes its branch (moving PRs stacked on it to its base first), and once a day it deletes branches merged earlier. It never deletes the default branch, a protected branch, a branch with commits after the merge, or one another open PR comes from. |
| **Custom checks and rules** | Natural-language checks in `.lyzard.yml`, review rules in `.lyzard/rules/*.md`, plus `CLAUDE.md` / `AGENTS.md` / `CONTRIBUTING.md` as context. |
| **Automatic model choice** | Each task goes to the cheapest model that fits it: Haiku for docs-only changes and quick questions, Sonnet for regular changes, Opus for large or security-sensitive ones. Results that fail a check are retried on a stronger model, and Lyzard learns per repository when the cheaper model is not enough. |
| **Tamper-proof state on Stellar** | The digest of every dashboard state is recorded in a Soroban contract that only the bot can write. An edited, replayed or copied dashboard is discarded instead of being trusted. |
| **Whole-project review** | From the dashboard (app.agentbrujula.com), review an entire branch, not only a diff: Lyzard reads the most important files within a budget (big repositories in parts, merged by a final pass) and writes a report on security, bugs, architecture and maintenance, with every finding linked to its lines. The report's digest is recorded on Stellar too. |
| **Report fixes** | From a finished project report, send one finding or all of them to be fixed. Lyzard reads the files at the branch head (and the files they depend on), writes each fix, keeps only changes that apply, and opens a pull request against the report's branch with one commit per finding, labeled `lyzard-hold` so a person merges it after Lyzard reviews it. Findings that need a person's decision, or a change to files CI runs on their own, are listed in the pull request instead. |
| **Dashboard** | The Brújula dashboard signs people in with GitHub (through the backend) to see the repositories where Lyzard is installed, start a project review, read its reports, send findings to be fixed, and ask for a review of any open pull request. |

Commands: `@lyzard review`, `@lyzard fix ci`, `@lyzard release dependency`, `@lyzard update lockfile`, `@lyzard pause`, `@lyzard resume`, `@lyzard apply option N [finding id]`, `@lyzard help`, or any
question or request in plain language. The label `lyzard-skip` skips a PR. A reply sees the diff, the
review thread and, from the code graph, the files the request names (`src/jobs/branches.ts` or
`@/jobs/branches`) and the files the commented file uses definitions from, so a requested change or a
picked option can also edit them.

To ask for a review from GitHub's web UI without typing a command (any collaborator with write access):

- add the **`lyzard-review`** label from the PR sidebar. Lyzard creates it in every repository it is
  installed on, removes it when it starts, and it works on PRs Lyzard has never reviewed;
- tick **🔁 Review this pull request again** at the bottom of the dashboard;
- press **Review again** (or **Re-run**) on the `Lyzard` check in the Checks tab.

GitHub does not let apps be picked in the Reviewers box, so these are the web equivalents. The
dashboard has a **Review** button next to every open pull request as well.

## Setup

You need Node.js 22.12+, a Claude API key and a running backend (`apps/api`) with `BOT_API_KEY`,
`GITHUB_WEBHOOK_SECRET` and the GitHub App's OAuth client configured.

1. **Install and configure**

   ```bash
   npm install
   cp .env.example .env   # then set BACKEND_URL, BOT_API_KEY and ANTHROPIC_API_KEY
   ```

2. **Deploy the state contract on Stellar.** Needs the [Stellar CLI](https://developers.stellar.org/docs/tools/cli)
   and Rust with the `wasm32v1-none` target. On testnet the accounts are funded by friendbot:

   ```bash
   npm run contract:build
   npm run ledger:deploy      # writes STELLAR_CONTRACT_ID and STELLAR_WRITER_SECRET into .env
   npm run ledger:check       # writes, reads back, and checks a foreign account is rejected
   ```

   For mainnet: `STELLAR_DEPLOYER_SECRET=S… STELLAR_RPC_URL=https://… npm run ledger:deploy -- --network mainnet --admin G…`
   (the admin is an account you keep offline; it can rotate the writer and upgrade the contract).
   To deploy, administer and write from one wallet you already have: `STELLAR_DEPLOYER_SECRET=S… npm run ledger:deploy -- --writer deployer`.
   Add `--save-to .env.mainnet` to keep a deployment's settings out of `.env`.
   Give the backend `STELLAR_NETWORK`, `STELLAR_RPC_URL` and `STELLAR_CONTRACT_ID` (never the secret) so
   the dashboard can check report records.

3. **Create the GitHub App.** This opens a local page that registers the app through GitHub's manifest
   flow, with its webhook URL at `<api>/v1/github/webhooks` and its OAuth callback at
   `<api>/v1/code-review/auth/github/callback`:

   ```bash
   npm run setup -- --api-url https://api.agentbrujula.com
   # for an organization: add --org my-org; for another name: --name "Lyzard Review"
   ```

   The bot's credentials (`GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, `LYZARD_STATE_SECRET`) go to `.env`;
   the backend's (`GITHUB_WEBHOOK_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_APP_SLUG`)
   go to `.env.backend`: copy them into the backend's environment and delete the file. GitHub app names
   are global: if "Lyzard" is taken, pick another name. Mentions use the app's slug (`@your-slug`), and
   `@lyzard` always works too.

   **Existing app** (moving from a self-hosted Lyzard): in the App's settings set the **Webhook URL** to
   `https://api.agentbrujula.com/v1/github/webhooks` and the **Callback URL** to
   `https://api.agentbrujula.com/v1/code-review/auth/github/callback`. Keep the webhook secret (the
   backend's `GITHUB_WEBHOOK_SECRET`) and keep the old instance's state secret as `LYZARD_STATE_SECRET`
   (it was the webhook secret when it was never set), or every pull request starts over. The backend's
   `npm run import:lyzard -w libs/code-review -- <old data dir>` imports the old project reports and
   routing memory.

4. **Run it** (Docker):

   ```bash
   docker compose up -d --build   # the worker with its sandbox; needs the backend's `brujula` network
   # or the worker alone:
   docker build -t lyzard-bot .
   docker run -d --name lyzard-bot --env-file .env --restart unless-stopped \
     --stop-timeout 130 -v lyzard-data:/app/data lyzard-bot
   ```

   No port is exposed. The container is healthy while the worker keeps reaching the backend
   (`node dist/healthcheck.js` reads a heartbeat file it touches every 15 seconds). On `docker stop` it
   stops taking jobs and waits up to two minutes for running ones. Without Docker:
   `npm run build && npm start`. Several workers can run against one backend.

5. **Install the app** on the repositories you want reviewed (the setup script prints the link).

6. Optionally add a `.lyzard.yml` to the default branch (see `.lyzard.example.yml`).

### Changes in their own pull request

A change to `package.json`, a Dockerfile or another file CI or the build runs on its own is never pushed to the
pull request it was asked for in. Lyzard tries it in a **sandbox** and opens a pull request with it against that
branch, labeled `lyzard-hold`: a person merges it.

- **The sandbox** (`sandbox` in `compose.yaml`) applies the change to a copy of the repository, regenerates the
  lockfile (npm, pnpm or Bun, with the Bun version the repository pins), installs the dependencies and runs the
  `typecheck`, `lint`, `test` and `build` scripts. The pull request shows the results; a failure does not stop it,
  because the sandbox has no secrets, no database and no private packages. The bot finds it at `SANDBOX_URL`;
  without one, the pull request says the change was not run.
- **It is isolated from the server.** The container has no secrets, a read-only image, and limits on memory, CPU,
  processes and time. The repository's code runs without capabilities, as another user than the process that starts it. Its network has no route out and no address of the host: only a proxy that
  opens HTTPS tunnels to `SANDBOX_ALLOWED_HOSTS` (default `registry.npmjs.org,binaries.prisma.sh`). It exits after
  each job and starts again empty. It shares the host's kernel; for a stronger wall, install
  [gVisor](https://gvisor.dev) and set `SANDBOX_RUNTIME=runsc` in `.env`. One thing it does not stop: code in the
  repository, or in a package it installs, can send what it reads to the registry itself, for example by
  publishing a package with a token it brings.
- **The author is the person who asked**, through the access they gave the GitHub App when they signed in to the
  dashboard (the backend keeps and renews it). Without it, Lyzard opens the pull request and assigns it to them.
- **Some changes are read first.** Opening a pull request already runs the repository's CI, with its secrets. So
  workflows, package scripts, new packages and the other build files wait under the finding with their diff, until
  someone with write access ticks "Open a pull request with this change". Versions, overrides, removals and
  container files go out at once (`needsReading` in `src/fix/engine.ts`).

### Try the reviewer without GitHub

```bash
npm run review:local -- --repo ../some-project              # uncommitted changes vs HEAD
npm run review:local -- --repo ../some-project --base main --lang es
```

## Configuration

Worker settings live in `.env` (see `.env.example`):

| Variable | Default | Purpose |
|---|---|---|
| `BACKEND_URL` | — | The backend API, e.g. `http://127.0.0.1:5050`. |
| `BOT_API_KEY` | — | Bearer key of the bot API, the backend's `BOT_API_KEY`. |
| `BOT_WORKER_ID` | `<host>-<pid>` | Names this worker in job leases and the worker registry. |
| `ANTHROPIC_API_KEY` | — | Claude API key. |
| `LYZARD_MODEL` | `auto` | `auto` routes each task to a tier; a model id (e.g. `claude-opus-5-5`) pins every task to it. |
| `LYZARD_MODEL_FAST` / `_BALANCED` / `_DEEP` | Haiku 5.5 / Sonnet 5.5 / Opus 5.5 | Model behind each tier. |
| `LYZARD_DAILY_BUDGET_USD` | `0` (unlimited) | Estimated spend per UTC day across all repositories and workers (the total is kept by the backend). From 80% on, tasks step down one tier; at 100% Lyzard pauses until midnight UTC. |
| `LYZARD_CONCURRENCY` | `3` | Jobs this worker runs at the same time (jobs on one PR always run one at a time). |
| `LYZARD_DATA_DIR` | `data` | Local cache of parsed files for the code graph. Safe to lose. |
| `HEARTBEAT_FILE` | `<tmp>/lyzard-bot.heartbeat` | Touched while healthy; read by `npm run healthcheck`. |
| `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY` (or `GITHUB_PRIVATE_KEY_PATH`) | — | Written by `npm run setup`. |
| `LYZARD_STATE_SECRET` | `GITHUB_WEBHOOK_SECRET` | Signs the dashboard state and derives its on-chain keys. Changing it starts every PR over. |
| `LYZARD_LEDGER` | `stellar` | `none` runs without the contract (signature only, no replay protection). |
| `STELLAR_NETWORK`, `STELLAR_RPC_URL`, `STELLAR_CONTRACT_ID`, `STELLAR_WRITER_SECRET` | testnet | Written by `npm run ledger:deploy`. Mainnet needs `STELLAR_RPC_URL`. |
| `LYZARD_SECURITY_SCAN` | `on` | `off` skips the security scanners on every repository (they ship in the Docker image). |
| `LYZARD_SECURITY_RULES_DIR` | `./security-rules` | Lyzard's Opengrep rule pack. |
| `LYZARD_SECURITY_TIMEOUT_SECONDS` | `240` | Time limit of each security tool run. |

Per-repository settings live in `.lyzard.yml` on the default branch; `.lyzard.example.yml` documents
every key. Lyzard never reads its configuration from the pull request itself.

## How it works

- **State on GitHub, anchored on Stellar.** All per-PR state (findings, fixes, CI analysis, action
  progress) lives in the dashboard comment as a compressed, HMAC-signed blob. Before every save, the
  SHA-256 of that blob is recorded in the PR-state contract (`contracts/pr-state`), under a key that is
  an HMAC of the repository and PR number, together with a sequence number, the head commit, the verdict
  and the number of open findings. On load, Lyzard only trusts the blob whose digest is the latest one
  on chain. No code or review text goes on chain: the ledger proves integrity without exposing private
  repositories.
- **Model routing.** Before each Claude call the router looks at the task (review, CI, chat), the size
  of the change, whether it touches docs only or sensitive code (auth, crypto, payments, migrations, CI
  workflows, contracts…) and whether the result will be pushed, and picks a tier and an effort level.
  A result that comes back malformed, cut off, refused, or that fails a task check (review findings
  pointing outside the diff, CI or chat edits that do not apply) is retried one tier up. Escalations are
  remembered per repository and task: three within the last ten runs make that repository start one tier
  higher for 14 days. The dashboard footer shows why the tier was picked, the input and output tokens and the estimated cost (never the model name),
  plus the Stellar transaction that recorded the state and the contract's address, linked to the explorer.
- **Job queue.** The backend answers webhooks immediately and queues them in Postgres. The bot leases
  jobs with a long poll, keeps them with heartbeats, and runs several at once, but the jobs of one pull
  request always one at a time and in order; a burst of pushes collapses into one review of the latest
  commit, and CI analysis waits 30 seconds so sibling workflows are analyzed together. A worker that
  dies loses nothing: its jobs go back to the queue when their lease expires. Transient failures are
  retried with a backoff unless the attempt already paid for a Claude call.
- **Claude calls** use structured outputs (validated with zod), streaming, prompt caching, and the
  server-side refusal fallback on models that support it. What a request shares with the next one leads
  the prompt behind a cache breakpoint: repository rules and docs for reviews, the pull request and its
  diff for chat and CI, the tree and repository map for every part of a project review.
- **Code graph.** `src/graph` parses source files without native dependencies (TypeScript/JavaScript,
  Python, Go, Rust, Java/Kotlin/Scala, C#, Ruby, PHP, C/C++): definitions with their line ranges,
  imports and the identifiers each file uses. Imports are resolved per language (tsconfig `paths`,
  `go.mod`, `crate::`, relative modules) and shared identifiers add weaker edges, like Aider's
  repository map; PageRank ranks the files and label propagation groups them. Parsed files are cached
  on disk by git blob SHA (`LYZARD_DATA_DIR/graph`, the bot's only local data), so a review only downloads and parses the files
  that changed; a repository seen for the first time comes in one tarball.
- **What a review reads.** Diffs first, with new-file line numbers. Then, for each changed file, the
  new version: whole when it is short, otherwise the changed code with the whole function or class
  around it, the imports, and an outline (signature and line) of everything else; files the diff already
  shows whole are not repeated. Then the definitions outside the pull request that the changed files
  use (an interface whose members the change calls, a helper's signature: whole when short, by their
  first line when long), and the code outside it that uses a definition it changed (the blast radius),
  both from the graph. A review never reports that a member "may not exist" because its definition was
  not shown: the compiler checks that. Files it does not review (lockfiles, generated and vendored
  files) are named, so a lockfile updated with its manifest is not reported as missing. After a push,
  an automatic review sends only the files changed since the last review (a compare of the two
  commits) and keeps the findings of the others, except a finding that names a file changed since
  (`package-lock.json` regenerated by `update lockfile`): its file goes back with it, to confirm or
  resolve it. A push that changes no file of the pull request, like merging the base branch, keeps the
  review without calling Claude. A force-push, a manual request or a failed review reads everything
  again.
- **Line accuracy.** Diffs are sent with new-file line numbers on every line; findings outside the diff
  are dropped, fixes carry the original lines and are re-located if the code moved before they are
  applied.
- **Whole-project reviews.** Lyzard reads the branch's tree, drops generated, vendored, binary and
  credential files (`.env`, keys, certificates), and ranks the rest: manifests, the README, entry points
  and sensitive code first, tests and docs last; within a group, the files the code graph ranks
  central come first. It reads as many as fit `project.max_context_chars`.
  Up to about 350K characters go in one request; bigger projects are read in parts on the balanced tier
  (the deep tier for sensitive parts) and merged by a final request on the deep tier. Parts keep files
  that depend on each other together, and every part sees the same tree and map of the most central
  files, read from the cache after the first part. Findings must point at real lines of files Lyzard
  read; the rest are dropped.

## Security

- Webhook signatures are verified. The dashboard state is signed and its digest is recorded on Stellar,
  so editing the comment, pasting back an older state, or copying a state from another PR cannot make
  Lyzard apply a fix it did not propose for that PR and commit. Only the writer account can record, and
  Lyzard refuses to start if its key is not the contract's writer.
- Pushing code (checkboxes, chat edits, CI fixes) requires a collaborator with write access, and never
  happens on pull requests from forks.
- Auto-merge is off unless the default branch's `.lyzard.yml` turns it on. It only merges pull requests
  from the same repository whose author has write access, never drafts or PRs labeled `lyzard-hold`, and
  passes the reviewed commit to GitHub so a later push makes the merge fail instead of landing unreviewed
  code. A PR that changes `.github/workflows/` needs the app's `Workflows: write` permission to merge.
- By default only collaborators with write access can talk to Lyzard (`chat.allow`), which protects
  your Claude budget on public repositories.
- PR content and repository files are treated as untrusted data in every prompt: Lyzard's own prompt
  tags are defused inside them and paths are escaped, so code cannot close its block and pose as
  instructions. Model output is sanitized before posting (no hidden markers, no accidental @mentions,
  credentials redacted), and fixes whose code looks like a credential are never offered.
- Whole-project reviews never send credential files to Claude, and report pages render model text from
  escaped Markdown under a strict Content Security Policy.
- Report fixes need write access to the repository, always go to a new branch and a pull request that is
  held from auto-merge, never touch files CI or the build runs on their own (`.github/` and other CI
  configuration, Dockerfiles, compose files, task runners, git hooks and submodules, package manager
  settings, build files and manifests of every ecosystem, lockfiles, and anything in `package.json` but
  the registry version of a dependency it already lists: the fix branch's checks run with the
  repository's secrets), never edit a file
  Lyzard did not read or replace one that exists, and drop any change that looks like a credential. The
  pull request says the checks ran on code Lyzard wrote, so it is reviewed like an outside contribution.
- A dependency version change goes out with its `package-lock.json`, in the same commit, or not at all
  (alone it breaks `npm ci`). Lyzard regenerates the lockfile with `npm install --package-lock-only
  --ignore-scripts` on a temporary copy of the two files, against the public registry, with no user
  config and none of the worker's secrets in the environment. It only does so for npm lockfiles (v2/v3)
  whose packages all come from `registry.npmjs.org`, for a manifest without workspaces, overrides or
  dependencies from URLs, git or files; anything else (another package manager's lockfile, a private
  registry) leaves the change to a person. `@lyzard update lockfile` does the same on a pull request
  whose dependency change left its lockfile behind.
- Findings in files CI or the build runs on their own never get a fix from the model: Lyzard never commits
  a change to them on its own, since the fix branch's checks run with the repository's secrets. GitHub
  Actions workflows are hardened by code when the finding asks for it (below); the others are left to a
  person with two or three options from one model call that writes nothing.
- A finding left to a person comes with up to three options on the report page. Picking one starts a fix
  of that finding with the option as the instruction. A change it makes to ordinary files is committed
  as usual. A change to files CI or the build run on their own is never committed: it is kept, with its
  diff, for a person to read. "Apply this change" then commits exactly those edits, without the model,
  and only if they still give the diff that was read on the branch; otherwise nothing is committed and
  the option can be picked again. The model's own edits to those files, in any fix, are kept the same way.
- Workflow hardening: Lyzard hardens a workflow by code when the finding asks for it. It adds `permissions: contents: read` (not when the workflow looks like it
  writes or already declares permissions), pins each action used by tag to that tag's commit (resolved
  through the GitHub API, the tag kept in a comment; branches like `@stable` stay, since some actions
  read their ref), and sets `persist-credentials: false` on checkouts. The workflow is parsed before
  and after: anything but those three changes and nothing is committed. Pushing a workflow needs the
  app's **Workflows (write)** permission; without it, the finding goes to a person with the exact diff
  to `git apply`.

## Costs

Each review is one Claude request (two when it escalates). Docs-only PRs and short questions run on
Haiku and cost a fraction of a cent; regular PRs run on Sonnet; only large or sensitive ones run on
Opus. The footer of every dashboard shows the estimated cost and the input and output tokens. Cap it
with `routing.max_tier`, `LYZARD_DAILY_BUDGET_USD`, `max_context_chars` or `ignore_paths`.

Most of a review's cost is input: the code Claude reads. Measured on this repository's own pull
requests, excerpts cut a first review's context by a third to a half, and incremental reviews cut the
follow-up pushes of a long pull request by about 85% (nine pushes on a 32-file PR: from about 650K to
90K input tokens). Prompt caching bills repeated context at a tenth of the input price (a twentieth on
Sonnet and Opus 5.5).

A whole-project review costs more: a small project is one Sonnet request (well under a dollar), and a
project read in parts costs one request per part plus an Opus request to merge them. The report shows
its cost. `project.max_context_chars` caps how much is read.

On Stellar, the first state of a PR pays the rent for its record (about 0.32 XLM on testnet, for 120
days); every later state costs about 0.0005 XLM. The writer account pays these fees.

## Security

- Webhook signatures are verified by the backend over the raw body. The dashboard state is signed and its digest is recorded on Stellar,
  so editing the comment, pasting back an older state, or copying a state from another PR cannot make
  Lyzard apply a fix it did not propose for that PR and commit. Only the writer account can record, and
  Lyzard refuses to start if its key is not the contract's writer.
- A change to files CI or the build runs on its own goes to its own pull request, after running in a sandbox
  without secrets or network; the ones CI would execute are read by a person first (see
  [Changes in their own pull request](#changes-in-their-own-pull-request)).
- Pushing code (checkboxes, chat edits, CI fixes) requires a collaborator with write access, and never
  happens on pull requests from forks.
- Auto-merge is off unless the default branch's `.lyzard.yml` turns it on. It only merges pull requests
  from the same repository whose author has write access, never drafts or PRs labeled `lyzard-hold`, and
  passes the reviewed commit to GitHub so a later push makes the merge fail instead of landing unreviewed
  code. A PR that changes `.github/workflows/` needs the app's `Workflows: write` permission to merge.
- By default only collaborators with write access can talk to Lyzard (`chat.allow`), which protects
  your Claude budget on public repositories.
- PR content and repository files are treated as untrusted data in every prompt: Lyzard's own prompt
  tags are defused inside them and paths are escaped, so code cannot close its block and pose as
  instructions. Model output is sanitized before posting (no hidden markers, no accidental @mentions,
  credentials redacted), and fixes whose code looks like a credential are never offered.
- Whole-project reviews never send credential files to Claude.
- Security scanners run on a temporary copy of the changed files, with a bare environment (none of the
  bot's keys), a time limit and an output cap. Secret scanners never verify a credential with its
  provider, and no secret value is kept or shown: only the detector, file and line. Scanner output
  reaches Claude as untrusted data, like the diff.
- The bot talks to the backend with one bearer key (`BOT_API_KEY`) and keeps the GitHub App key, the
  Claude key and the Stellar writer secret to itself; the backend never sees them.

## Costs

Each review is one Claude request (two when it escalates). Docs-only PRs and short questions run on
Haiku and cost a fraction of a cent; regular PRs run on Sonnet; only large or sensitive ones run on
Opus. The footer of every dashboard shows the estimated cost and the input and output tokens. Cap it
with `routing.max_tier`, `LYZARD_DAILY_BUDGET_USD`, `max_context_chars` or `ignore_paths`.

Most of a review's cost is input: the code Claude reads. Measured on this repository's own pull
requests, excerpts cut a first review's context by a third to a half, and incremental reviews cut the
follow-up pushes of a long pull request by about 85% (nine pushes on a 32-file PR: from about 650K to
90K input tokens). Prompt caching bills repeated context at a tenth of the input price (a twentieth on
Sonnet and Opus 5.5).

A whole-project review costs more: a small project is one Sonnet request (well under a dollar), and a
project read in parts costs one request per part plus an Opus request to merge them. The report shows
its cost. `project.max_context_chars` caps how much is read.

On Stellar, the first state of a PR pays the rent for its record (about 0.32 XLM on testnet, for 120
days); every later state costs about 0.0005 XLM. The writer account pays these fees.

## Development

```bash
npm run dev        # watch mode (needs BACKEND_URL, BOT_API_KEY and the GitHub variables in .env)
npm run check      # typecheck, lint, tests and build
npm run contract:test   # the Soroban contract's unit tests
```

Imports use the `@/` alias for `src/` (and `@test/` for `test/`); relative imports are rejected by the
linter. See `AGENTS.md` for the layout and the rules.

## License

Apache-2.0.
