import { Module } from '@nestjs/common';
import { BOT_ENV, LOGGER } from '@/app/tokens';
import { BackendRoutingStore, BackendSpendStore } from '@/backend/stores';
import { BackendModule } from '@/backend/backend.module';
import type { ServerEnv } from '@/config/env';
import { SpendBudget } from '@/core/budget';
import type { Logger } from '@/core/logger';
import { LLM_CLIENT, createLlmClient } from '@/llm/client';
import { RoutingMemory } from '@/routing/memory';
import { ModelRouter } from '@/routing/model-router';

/** Claude: the client, the daily budget and the model router with its per-repository memory. */
@Module({
  imports: [BackendModule],
  providers: [
    {
      provide: SpendBudget,
      inject: [BOT_ENV, BackendSpendStore],
      useFactory: (env: ServerEnv, spend: BackendSpendStore) => new SpendBudget(env.LYZARD_DAILY_BUDGET_USD, spend),
    },
    {
      provide: LLM_CLIENT,
      inject: [BOT_ENV, SpendBudget, LOGGER],
      useFactory: (env: ServerEnv, budget: SpendBudget, logger: Logger) => createLlmClient({ apiKey: env.ANTHROPIC_API_KEY, budget, logger }),
    },
    {
      provide: ModelRouter,
      inject: [BOT_ENV, BackendRoutingStore, SpendBudget, LOGGER],
      useFactory: (env: ServerEnv, routing: BackendRoutingStore, budget: SpendBudget, logger: Logger) =>
        new ModelRouter({ pinnedModel: env.pinnedModel, models: env.tierModels }, new RoutingMemory(routing, logger), budget, logger),
    },
  ],
  exports: [LLM_CLIENT, ModelRouter, SpendBudget],
})
export class LlmModule {}
