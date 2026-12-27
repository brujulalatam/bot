import type { Logger } from '@/core/logger';
import { TIER_ORDER, type Tier, tierAbove, tierRank } from '@/llm/models';
import type { TaskKind } from '@/routing/router';

/** Outcomes kept per starting tier. */
const WINDOW = 10;
/** Escalations within the window that raise the starting tier. */
const RAISE_AFTER = 3;
/** How long a raised tier holds before the cheaper tier gets another chance. */
const RAISE_DAYS = 14;
/** Attempts to save an outcome when another worker saved the same scope in between. */
const SAVE_ATTEMPTS = 3;

/** What the memory keeps for one repository and task. Stored as JSON by the backend. */
export interface ScopeStats {
  /** Per starting tier, most recent last: true = that tier had to escalate. */
  history: Partial<Record<Tier, boolean[]>>;
  raised: { tier: Tier; until: string } | null;
  updatedAt: string;
}

export interface StoredScope {
  stats: ScopeStats | null;
  /** Optimistic concurrency: 0 for a scope never saved, then +1 per save. */
  revision: number;
}

/**
 * Where the memory lives. The worker uses the backend (`/api/v2/bot/routing`), which also keeps the number
 * of scopes bounded; `MemoryRoutingStore` serves local runs and tests.
 */
export interface RoutingStore {
  get(scope: string): Promise<StoredScope>;
  /** Saves when `revision` is still the stored one; false when someone saved in between. */
  put(scope: string, stats: ScopeStats, revision: number): Promise<boolean>;
}

export class MemoryRoutingStore implements RoutingStore {
  readonly scopes = new Map<string, { stats: ScopeStats; revision: number }>();

  async get(scope: string): Promise<StoredScope> {
    const stored = this.scopes.get(scope);
    return stored ? { stats: structuredClone(stored.stats), revision: stored.revision } : { stats: null, revision: 0 };
  }

  async put(scope: string, stats: ScopeStats, revision: number): Promise<boolean> {
    if ((this.scopes.get(scope)?.revision ?? 0) !== revision) return false;
    this.scopes.set(scope, { stats: structuredClone(stats), revision: revision + 1 });
    return true;
  }
}

/** The tier tasks should start at, or null for no floor. */
export function floorOf(stats: ScopeStats | null, now = new Date()): Tier | null {
  const raised = stats?.raised;
  return raised && new Date(raised.until) > now ? raised.tier : null;
}

/**
 * Adds one outcome (`escalated` = the starting tier was not enough) and raises the starting tier when
 * it escalated too often. Pure: returns the new stats and the tier it raised to, if it did.
 */
export function applyOutcome(
  previous: ScopeStats | null,
  startTier: Tier,
  escalated: boolean,
  now = new Date(),
): { stats: ScopeStats; raisedTo: Tier | null } {
  const stats: ScopeStats = previous ? structuredClone(previous) : { history: {}, raised: null, updatedAt: now.toISOString() };
  if (stats.raised && new Date(stats.raised.until) <= now) stats.raised = null;

  let raisedTo: Tier | null = null;
  const history = [...(stats.history[startTier] ?? []), escalated].slice(-WINDOW);
  stats.history[startTier] = history;
  const next = tierAbove(startTier);
  if (escalated && next && history.filter(Boolean).length >= RAISE_AFTER) {
    const tier = stats.raised && tierRank(stats.raised.tier) > tierRank(next) ? stats.raised.tier : next;
    stats.raised = { tier, until: new Date(now.getTime() + RAISE_DAYS * 86_400_000).toISOString() };
    stats.history[startTier] = [];
    raisedTo = tier;
  }
  stats.updatedAt = now.toISOString();
  return { stats, raisedTo };
}

/** Escalations per tier still in the window, for logs and diagnostics. */
export function summarize(stats: ScopeStats): { raised: Tier | null; escalations: Partial<Record<Tier, number>> } {
  return {
    raised: stats.raised?.tier ?? null,
    escalations: Object.fromEntries(
      TIER_ORDER.filter((tier) => stats.history[tier]).map((tier) => [tier, stats.history[tier]!.filter(Boolean).length]),
    ),
  };
}

/**
 * Learns, per repository and task, which tier actually works. When the tier Lyzard starts with
 * keeps failing its checks and escalating, later tasks start one tier higher for a while; after
 * that the cheaper tier is tried again. Kept by the backend, so restarts and other workers share it.
 */
export class RoutingMemory {
  constructor(
    private readonly store: RoutingStore = new MemoryRoutingStore(),
    private readonly logger?: Logger,
  ) {}

  /** The tier tasks of this kind should start at for this repository, or null for no floor. */
  async floor(repository: string, task: TaskKind, now = new Date()): Promise<Tier | null> {
    try {
      return floorOf((await this.store.get(scopeKey(repository, task))).stats, now);
    } catch (error) {
      // Without the memory the router only loses what it learned; the task itself goes on.
      this.logger?.warn({ err: error, repository, task }, 'could not read the routing memory');
      return null;
    }
  }

  /** Records whether the starting tier was enough (`escalated` = it was not). */
  async record(repository: string, task: TaskKind, startTier: Tier, escalated: boolean, now = new Date()): Promise<void> {
    const key = scopeKey(repository, task);
    try {
      for (let attempt = 1; attempt <= SAVE_ATTEMPTS; attempt += 1) {
        const stored = await this.store.get(key);
        const { stats, raisedTo } = applyOutcome(stored.stats, startTier, escalated, now);
        if (await this.store.put(key, stats, stored.revision)) {
          if (raisedTo) this.logger?.info({ repository, task, from: startTier, to: raisedTo }, 'routing: raising the starting tier');
          return;
        }
      }
      this.logger?.warn({ repository, task }, 'routing memory kept changing; dropping one outcome');
    } catch (error) {
      this.logger?.warn({ err: error, repository, task }, 'could not save the routing memory');
    }
  }
}

export function scopeKey(repository: string, task: TaskKind): string {
  return `${repository.toLowerCase()}|${task}`;
}
