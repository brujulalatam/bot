import { join } from 'node:path';
import { Module } from '@nestjs/common';
import type { AppDeps } from '@/app/deps';
import { APP_DEPS, BOT_ENV, GITHUB_APP, LEDGER, LOGGER } from '@/app/tokens';
import { BackendModule } from '@/backend/backend.module';
import { BackendClient } from '@/backend/client';
import { BackendFixStore, BackendJobEnqueuer, BackendProjectStore, BackendPullStatusStore, BackendThrottleStore } from '@/backend/stores';
import type { ServerEnv } from '@/config/env';
import type { Logger } from '@/core/logger';
import { GitHubModule } from '@/github/github.module';
import type { ConnectedGitHubApp } from '@/github/github-app';
import { SymbolCache } from '@/graph/cache';
import { LedgerModule } from '@/ledger/ledger.module';
import type { StateLedger } from '@/ledger/types';
import { LLM_CLIENT, type LlmClient } from '@/llm/client';
import { LlmModule } from '@/llm/llm.module';
import { ModelRouter } from '@/routing/model-router';
import { HttpSandbox } from '@/sandbox/client';
import { runTool } from '@/security/process';
import { WorkerService } from '@/worker/worker.service';

/** Wires the jobs' dependencies (`AppDeps`) and runs the job loop. */
@Module({
  imports: [BackendModule, GitHubModule, LedgerModule, LlmModule],
  providers: [
    {
      provide: APP_DEPS,
      inject: [BOT_ENV, LOGGER, GITHUB_APP, LEDGER, LLM_CLIENT, ModelRouter, BackendJobEnqueuer, BackendProjectStore, BackendFixStore, BackendThrottleStore, BackendPullStatusStore, BackendClient],
      useFactory: (
        env: ServerEnv,
        logger: Logger,
        github: ConnectedGitHubApp,
        ledger: StateLedger | null,
        llm: LlmClient,
        router: ModelRouter,
        jobs: BackendJobEnqueuer,
        projects: BackendProjectStore,
        fixes: BackendFixStore,
        throttles: BackendThrottleStore,
        pulls: BackendPullStatusStore,
        backend: BackendClient,
      ): AppDeps => ({
        llm,
        router,
        ledger,
        logger,
        jobs,
        projects,
        fixes,
        throttles,
        pulls,
        installations: backend,
        people: { tokenOf: (userId) => backend.userToken(userId) },
        sandbox: env.SANDBOX_URL ? new HttpSandbox(env.SANDBOX_URL, logger) : null,
        appSlug: github.slug,
        botLogin: `${github.slug}[bot]`,
        mention: `@${github.slug}`,
        mentionNames: [...new Set([github.slug, 'lyzard'])],
        stateSecret: env.stateSecret,
        symbols: new SymbolCache(join(env.LYZARD_DATA_DIR, 'graph')),
        security:
          env.LYZARD_SECURITY_SCAN === 'off'
            ? null
            : {
                run: runTool,
                rulesDir: env.LYZARD_SECURITY_RULES_DIR ?? join(process.cwd(), 'security-rules'),
                timeoutMs: env.LYZARD_SECURITY_TIMEOUT_SECONDS * 1000,
              },
      }),
    },
    WorkerService,
  ],
})
export class WorkerModule {}
