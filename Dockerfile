# The Lyzard worker: no HTTP server and no exposed port. It pulls jobs from the backend (BACKEND_URL).
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# Security scanners the review runs on each pull request, pinned by version and sha256. Upstream checksum
# files were checked when these were pinned; zizmor, shellcheck and opengrep publish none, so their hashes
# are the ones measured then. Bumping a tool = new version + new hash (docs/security-scanners.md).
FROM debian:bookworm-slim AS scanners
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /tools
ARG GITLEAKS=8.30.1 GITLEAKS_SHA256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
ARG TRUFFLEHOG=3.100.2 TRUFFLEHOG_SHA256=95768c11ecada399e88df145e9ea00fee3a83f473a63498892b492b168b06ee6
ARG OPENGREP=2.2.0 OPENGREP_SHA256=c5c4eaa125fb86348107e90faedee4fb8dfcd69b02eede3d035a7dd798e73a74
ARG OSV_SCANNER=2.8.0 OSV_SCANNER_SHA256=8ef2f8645e489d8801cfa658c6e7baca2a51e8972170a09e80bedd4ccb768494
ARG ZIZMOR=1.33.1 ZIZMOR_SHA256=3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43
ARG ACTIONLINT=1.7.12 ACTIONLINT_SHA256=8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8
ARG POUTINE=1.1.7 POUTINE_SHA256=039f7d03cbb51932a7d36b9234e9f07705723a22899fc047602702921ac11757
ARG HADOLINT=2.17.0 HADOLINT_SHA256=f6b18723466c74b16396a3d9a7018a7822592978a7246ddb6f4e2de1357706b3
ARG SHELLCHECK=0.12.0 SHELLCHECK_SHA256=28827970d4166f58329182a0593f506ea54b40e34f18414ff43392baff9dc754
ARG TRIVY=0.77.0 TRIVY_SHA256=c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6
RUN set -eu; \
    fetch() { curl -fsSL --retry 3 -o "$2" "$1"; echo "$3  $2" | sha256sum -c - >/dev/null; }; \
    gh=https://github.com; \
    fetch "$gh/gitleaks/gitleaks/releases/download/v$GITLEAKS/gitleaks_${GITLEAKS}_linux_x64.tar.gz" g.tgz "$GITLEAKS_SHA256"; \
    tar -xzf g.tgz gitleaks; \
    fetch "$gh/trufflesecurity/trufflehog/releases/download/v$TRUFFLEHOG/trufflehog_${TRUFFLEHOG}_linux_amd64.tar.gz" t.tgz "$TRUFFLEHOG_SHA256"; \
    tar -xzf t.tgz trufflehog; \
    fetch "$gh/opengrep/opengrep/releases/download/v$OPENGREP/opengrep_linux_x86" opengrep "$OPENGREP_SHA256"; \
    fetch "$gh/google/osv-scanner/releases/download/v$OSV_SCANNER/osv-scanner_linux_amd64" osv-scanner "$OSV_SCANNER_SHA256"; \
    fetch "$gh/zizmorcore/zizmor/releases/download/v$ZIZMOR/zizmor-x86_64-unknown-linux-gnu.tar.gz" z.tgz "$ZIZMOR_SHA256"; \
    tar -xzf z.tgz zizmor; \
    fetch "$gh/rhysd/actionlint/releases/download/v$ACTIONLINT/actionlint_${ACTIONLINT}_linux_amd64.tar.gz" a.tgz "$ACTIONLINT_SHA256"; \
    tar -xzf a.tgz actionlint; \
    fetch "$gh/boostsecurityio/poutine/releases/download/v$POUTINE/poutine_Linux_x86_64.tar.gz" p.tgz "$POUTINE_SHA256"; \
    tar -xzf p.tgz poutine; \
    fetch "$gh/hadolint/hadolint/releases/download/v$HADOLINT/hadolint-linux-x86_64" hadolint "$HADOLINT_SHA256"; \
    fetch "$gh/koalaman/shellcheck/releases/download/v$SHELLCHECK/shellcheck-v$SHELLCHECK.linux.x86_64.tar.xz" s.txz "$SHELLCHECK_SHA256"; \
    tar -xJf s.txz --strip-components=1 "shellcheck-v$SHELLCHECK/shellcheck"; \
    fetch "$gh/aquasecurity/trivy/releases/download/v$TRIVY/trivy_${TRIVY}_Linux-64bit.tar.gz" tv.tgz "$TRIVY_SHA256"; \
    tar -xzf tv.tgz trivy; \
    rm -f ./*.tgz ./*.txz; \
    chmod 0755 ./*

# The sandbox: applies a change to a copy of a repository, regenerates its lockfiles and runs its checks
# (src/sandbox). It runs untrusted code, so it holds nothing of the worker but these few files; compose.yaml
# takes away its writable image, its network and almost every capability.
FROM node:24-bookworm-slim AS sandbox
ARG BUN=1.5.0 PNPM=10.34.10
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git python3 \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g "bun@$BUN" "pnpm@$PNPM" && npm cache clean --force
WORKDIR /app
COPY package.json ./
COPY --from=build /app/dist/sandbox ./dist/sandbox
# Root only to start everything else as `node` (src/sandbox/server.ts); compose.yaml leaves it no other power.
CMD ["node", "--disable-sigusr1", "dist/sandbox/server.js"]

FROM node:22-bookworm-slim AS bot
WORKDIR /app
ENV NODE_ENV=production \
    LYZARD_DATA_DIR=/app/data \
    HEARTBEAT_FILE=/tmp/lyzard-bot.heartbeat \
    PATH=/opt/scanners/bin:/opt/pyscanners/bin:$PATH
# Python scanners in their own virtualenv: Bandit (Python code) and GuardDog (malicious npm/PyPI packages).
ARG BANDIT=1.9.4 GUARDDOG=3.2.0
# GuardDog refreshes its lists of popular packages (for typosquatting) inside its own package folder,
# so the worker user owns that folder.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates python3 python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/pyscanners \
    && /opt/pyscanners/bin/pip install --no-cache-dir "bandit[sarif]==$BANDIT" "guarddog==$GUARDDOG" \
    && find /opt/pyscanners -name '__pycache__' -prune -exec rm -rf {} + \
    && chown -R node:node "$(/opt/pyscanners/bin/python -c 'import guarddog, os; print(os.path.dirname(guarddog.__file__))')/analyzer/metadata/resources"
COPY --from=scanners /tools /opt/scanners/bin
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# Lyzard's Opengrep rules (their test files stay out).
COPY security-rules/*.yml ./security-rules/
RUN mkdir -p /app/data && chown node:node /app/data
USER node
# Healthy while the worker keeps reaching the backend (it touches HEARTBEAT_FILE every 15 s).
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD ["node", "dist/healthcheck.js"]
CMD ["node", "--enable-source-maps", "dist/main.js"]
