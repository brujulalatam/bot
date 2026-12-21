import { Module } from '@nestjs/common';
import { BOT_ENV, LOGGER } from '@/app/tokens';
import { BackendClient } from '@/backend/client';
import {
  BackendFixStore,
  BackendJobEnqueuer,
  BackendProjectStore,
  BackendPullStatusStore,
  BackendRoutingStore,
  BackendSpendStore,
  BackendThrottleStore,
} from '@/backend/stores';
import type { ServerEnv } from '@/config/env';
import type { Logger } from '@/core/logger';

const store = <T>(type: new (client: BackendClient) => T) => ({ provide: type, inject: [BackendClient], useFactory: (client: BackendClient) => new type(client) });

/** The bot API client and every store kept behind it: the worker holds no data of record. */
@Module({
  providers: [
    {
      provide: BackendClient,
      inject: [BOT_ENV, LOGGER],
      useFactory: (env: ServerEnv, logger: Logger) =>
        new BackendClient({ baseUrl: env.BACKEND_URL, apiKey: env.BOT_API_KEY, logger: logger.child({ component: 'backend' }) }),
    },
    store(BackendJobEnqueuer),
    store(BackendProjectStore),
    store(BackendFixStore),
    store(BackendPullStatusStore),
    store(BackendRoutingStore),
    store(BackendSpendStore),
    store(BackendThrottleStore),
  ],
  exports: [BackendClient, BackendJobEnqueuer, BackendFixStore, BackendProjectStore, BackendPullStatusStore, BackendRoutingStore, BackendSpendStore, BackendThrottleStore],
})
export class BackendModule {}
