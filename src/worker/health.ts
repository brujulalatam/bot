import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** The worker counts as healthy while the backend answered within this window. */
export const HEALTHY_CONTACT_MS = 120_000;

/**
 * Writes the time into `path` every few seconds while the backend answers, so a container health
 * check can tell a stuck or cut-off worker from a busy one (a long job is still healthy: its lease
 * heartbeats reach the backend).
 */
export class HealthBeacon {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly path: string,
    private readonly lastContactAt: () => number,
    private readonly intervalMs = 15_000,
  ) {}

  start(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    this.beat();
    this.timer = setInterval(() => this.beat(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  beat(now = Date.now()): void {
    if (now - this.lastContactAt() > HEALTHY_CONTACT_MS) return;
    try {
      writeFileSync(this.path, String(now));
    } catch {
      // A read-only file system only costs the health check.
    }
  }
}

/** True when the beacon wrote within `maxAgeMs`. */
export function isHealthy(path: string, maxAgeMs: number, now = Date.now()): boolean {
  try {
    const written = Number(readFileSync(path, 'utf8').trim());
    return Number.isFinite(written) && now - written <= maxAgeMs;
  } catch {
    return false;
  }
}
