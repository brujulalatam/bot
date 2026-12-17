import { Global, Module, type DynamicModule } from '@nestjs/common';
import { BOT_ENV, LOGGER } from '@/app/tokens';
import type { ServerEnv } from '@/config/env';
import type { Logger } from '@/core/logger';

/** The validated environment and the logger, loaded before Nest starts and shared by every module. */
@Global()
@Module({})
export class CoreModule {
  static forRoot(env: ServerEnv, logger: Logger): DynamicModule {
    return {
      module: CoreModule,
      providers: [
        { provide: BOT_ENV, useValue: env },
        { provide: LOGGER, useValue: logger },
      ],
      exports: [BOT_ENV, LOGGER],
    };
  }
}
