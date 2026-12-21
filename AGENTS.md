# Lyzard bot

The Lyzard worker (TypeScript, NestJS 12, Node 22.12+): reviews pull requests and whole projects with Claude
for the Lyzard GitHub App. It has **no HTTP server and no database**. GitHub sends webhooks to the Brújula backend
(`brujulalatam/backend`, `@brujula/code-review`), which queues them in Postgres; this worker leases jobs over the
backend's bot API (`/v1/bot/*`, see the backend's `docs/bot-api.md`) and writes every result back there. See
README.md for features and setup.

## Layout

- `src/main.ts` — `NestFactory.createApplicationContext` (no HTTP), env loading, shutdown hooks.
  `src/app.module.ts` wires the Nest modules: `core` (env, logger), `backend` (client and stores), `github`
  (octokit `App`), `ledger`, `llm` (Claude client, budget, model router) and `worker`.
- `src/worker/` — `JobWorker` (long poll, lease heartbeats, retries, graceful stop), `WorkerService` (startup,
  worker registry heartbeat) and `HealthBeacon` (heartbeat file for `src/healthcheck.ts`).
- `src/backend/` — `BackendClient` for `/v1/bot/*` (bearer `BOT_API_KEY`, retries on network errors, 5xx and 429)
  and the backend-backed stores: project reports, report fixes, routing memory, daily spend, throttles, pull request statuses,
  and the job enqueuer with per-delivery dedupe keys.
- `src/app/` — dependency bag (`deps.ts`), webhook handlers (`handlers.ts`: a delivery becomes per-PR jobs) and
  the job dispatcher (`dispatch.ts`: job type → job function, transient-error classification).
- `src/jobs/` — the job catalog (`catalog.ts`: types, payload schemas, serial and coalesce keys) and the jobs:
  `review`, `ci`, `mention` (chat/commands), `actions` (dashboard checkboxes), `request` (manual review
  requests), `project` (whole-project review of a branch), `fix` (fixes findings of a finished report in a pull
  request), `merge` (opt-in automatic merge once the review and
  checks are clean), `branches` (opt-in deletion of merged branches, on merge and in the backend's periodic sweep),
  `prune` (drops stale dashboard action statuses).
- `src/review/`, `src/ci/`, `src/chat/` — GitHub-independent engines: prompt building, Claude call, output
  normalization. Keep them pure so they stay testable.
- `src/project/` — whole-project reviews: file selection (`collect.ts`), engine (single pass or parts +
  synthesis), schema, and the report type with its digest and ledger key (`store.ts`; reports live in the
  backend).
- `src/fix/` — report fixes: the fix type and store (`store.ts`; fixes live in the backend) and the engine
  (`engine.ts`: parts by finding file plus the files they depend on, prompt, and per-finding edit checks: safe
  paths, nothing CI or the build runs on its own (`.github/`, Dockerfiles, build manifests, lockfiles; package.json only
  for registry version bumps), only files the request showed, edits that apply in order, no credentials).
- `src/dashboard/` — the single dashboard comment: render, signed state, checkbox actions, store (records on the
  ledger, writes the comment, then sends a `PullStatus` summary to the backend).
- `src/github/` — thin Octokit helpers (files, commits via the Git Data API, checks, threads) and `github-app.ts`
  (the App, replaying deliveries the backend already verified).
- `src/llm/` — Anthropic client (structured outputs + streaming + refusal fallback, model chosen per request),
  tiers and prices (`models.ts`), system prompts.
- `src/security/` — the security scan of a pull request: the catalog of tools (`tools.ts`), dependency
  checks (`dependencies.ts`: OSV-Scanner, GuardDog, GitHub dependency review), the orchestrator (`scan.ts`:
  temporary workspace, changed-lines filter), process isolation (`process.ts`), SARIF parsing, GitHub sources and
  the findings the scan reports by itself (`findings.ts`). `security-rules/` holds Lyzard's Opengrep rule pack
  and its tests (`opengrep scan --test security-rules`); the Dockerfile pins every tool by version and sha256.
  `smoke.ts` runs every tool of the image on `test/fixtures/security-smoke` in CI: a changed flag or output
  format fails there, not in production.
- `src/graph/` — the code graph with no native dependencies; `cache.ts` is the bot's only local data
  (`LYZARD_DATA_DIR/graph`, parsed files by blob SHA).
- `src/routing/` — model routing: pure rules (`router.ts`), task signals (`signals.ts`), escalation runner
  (`model-router.ts`) and the per-repository memory of escalations (`memory.ts`, stored in the backend with
  optimistic revisions).
- `src/ledger/` — the on-chain record of dashboard states: `StateLedger` interface, Stellar client, in-memory
  ledger for tests.
- `contracts/pr-state/` — the Soroban contract (Rust, soroban-sdk 23). `npm run contract:test`,
  `npm run contract:build`, then `npm run ledger:deploy` / `npm run ledger:check`.
- `src/i18n/messages.ts` — every user-facing string, in English and Spanish.
- `scripts/` — `setup-app.ts` (GitHub App manifest flow), `review-local.ts`, `deploy-ledger.ts`,
  `ledger-check.ts`.

## Rules

- Imports use `@/` (→ `src/`) and `@test/` (→ `test/`); relative imports fail lint.
- Everything technical is in English; Spanish only in `src/i18n`.
- No HTTP server and no local persistence: every piece of state goes through the backend API. Only pure caches
  (the graph's symbol cache) may stay on disk.
- Jobs must be safe to run again: a job can be retried after a crash or a lost lease. Enqueue follow-up jobs
  through `deps.jobs` (dedupe keys come from the delivery) and never retry an attempt that already paid for a
  Claude call.
- Never force-push; only write to PR branches from the same repository and for users with write access.
- Configuration is read from the default branch, never from the pull request.
- Model text posted to GitHub goes through `sanitizeModelText`.
- Untrusted text placed in a prompt goes through `defuseTags` (content) or `promptAttribute` (paths, names); undo
  them on what the model returns (`restoreTags`, `restoreAttribute`).
- Never trust a dashboard state that did not pass `loadDashboard` (signature + on-chain digest), and record on the
  ledger before writing the comment (`saveDashboard`).
- Auto-merge holds while the review has open findings in `merge.hold_on`.
- Claude calls from jobs go through `deps.router.run`, never with a hard-coded model.
- Put what several requests share (rules, docs, a diff, the project tree) in the request's `context`, which is
  cached, and what changes per request (task, question, files of one part) in `prompt`. Never put anything that
  varies per request (a time, an id) into `context`.
- Nothing from a repository (code, review text, repo names) goes on chain: only digests and counters. Summaries
  sent to the backend carry counts and links, never code or review text.
- Comments, reports and pull request text never name the model vendor's coding tools or the model; token counts
  and cost are fine.
- Injected classes are imported as values (not `import type`) so Nest sees their constructor metadata.
- Security tools run through `runTool` with `scannerEnv`: never pass the worker's environment, and never keep or
  show a secret value a scanner found (only the detector, file and line).
- Bumping a security tool means a new version and a new sha256 in the Dockerfile, and a run of the image's checks
  (see docs/security-scanners.md).
- Run `npm run check` (typecheck, lint, tests, build) before finishing a change.
