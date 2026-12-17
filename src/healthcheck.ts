import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isHealthy } from '@/worker/health';

/**
 * Container health check (`node dist/healthcheck.js`): exits 0 while the worker's beacon is fresh.
 * The worker has no HTTP port, so this reads the file it touches while the backend answers.
 */
const path = process.env.HEARTBEAT_FILE?.trim() || join(tmpdir(), 'lyzard-bot.heartbeat');
const maxAgeMs = Number(process.env.HEALTHCHECK_MAX_AGE_MS ?? 90_000);
process.exit(isHealthy(path, maxAgeMs) ? 0 : 1);
