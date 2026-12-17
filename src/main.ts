import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '@/app.module';
import { type ServerEnv, loadDotEnv, loadServerEnv } from '@/config/env';
import { createLogger } from '@/core/logger';
import { NestPinoLogger } from '@/core/nest-logger';

/**
 * Lyzard's worker: a NestJS application context with no HTTP server. It leases jobs from the backend
 * (`BACKEND_URL`), does the work with GitHub, Claude and Stellar, and keeps every result there.
 */
async function bootstrap(): Promise<void> {
  loadDotEnv();
  let env: ServerEnv;
  try {
    env = loadServerEnv();
  } catch (error) {
    console.error(`Lyzard cannot start: ${(error as Error).message}`);
    process.exit(1);
  }
  const logger = createLogger(env.LOG_LEVEL);
  try {
    const app = await NestFactory.createApplicationContext(AppModule.forRoot(env, logger), {
      logger: new NestPinoLogger(logger.child({ component: 'nest' })),
      abortOnError: false,
    });
    app.enableShutdownHooks();
  } catch (error) {
    console.error(`Lyzard cannot start: ${(error as Error).message}`);
    process.exit(1);
  }
}

void bootstrap();
