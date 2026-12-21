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
  if (env.legacyStateSecret) {
    logger.warn(
      'LYZARD_STATE_SECRET is not set, so dashboard states are signed with GITHUB_WEBHOOK_SECRET, which the backend knows too: set LYZARD_STATE_SECRET to a new random value of 32 or more characters (`openssl rand -hex 32`); open dashboards start their state over once',
    );
  }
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
