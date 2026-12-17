import { Module, type DynamicModule } from '@nestjs/common';
import type { ServerEnv } from '@/config/env';
import { CoreModule } from '@/core/core.module';
import type { Logger } from '@/core/logger';
import { WorkerModule } from '@/worker/worker.module';

@Module({})
export class AppModule {
  static forRoot(env: ServerEnv, logger: Logger): DynamicModule {
    return { module: AppModule, imports: [CoreModule.forRoot(env, logger), WorkerModule] };
  }
}
