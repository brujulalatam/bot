import Anthropic from '@anthropic-ai/sdk';
import type { SpendBudget } from '@/core/budget';
import type { Logger } from '@/core/logger';
import {
  LlmInvalidOutputError,
  LlmRefusalError,
  LlmTruncatedError,
  type ModelChoice,
  type Usage,
} from '@/llm/client';
import type { RoutingMemory } from '@/routing/memory';
import {
  type Route,
  type RoutePreferences,
  type RouterSettings,
  type TaskSignals,
  alternateRoute,
  chooseRoute,
  escalateRoute,
} from '@/routing/router';

export interface RoutedTask<T> {
  /** Runs the task once with the given model and effort. */
  attempt: (choice: ModelChoice) => Promise<T>;
  usageOf: (result: T) => Usage;
  /** Why a result is not good enough (so a stronger model retries), or null when it is fine. */
  check?: (result: T) => string | null;
}

export interface RoutedResult<T> {
  result: T;
  /** Totals across every attempt, with the final model and how it was chosen. */
  usage: Usage;
}

/** Errors a stronger model can plausibly fix. */
function isQualityFailure(error: unknown): error is LlmInvalidOutputError | LlmTruncatedError | LlmRefusalError {
  return error instanceof LlmInvalidOutputError || error instanceof LlmTruncatedError || error instanceof LlmRefusalError;
}

/** Overloaded or failing model: another tier may answer. */
function isUnavailable(error: unknown): boolean {
  return error instanceof Anthropic.InternalServerError;
}

function addUsage(total: Usage | null, usage: Usage | undefined): Usage | null {
  if (!usage) return total;
  if (!total) return { ...usage };
  return {
    model: usage.model,
    inputTokens: total.inputTokens + usage.inputTokens,
    outputTokens: total.outputTokens + usage.outputTokens,
    cacheReadTokens: total.cacheReadTokens + usage.cacheReadTokens,
    costUsd: total.costUsd + usage.costUsd,
  };
}

/**
 * Picks a model per task (see `chooseRoute`), checks the result, and retries on a stronger model
 * when the answer is malformed, cut off, refused or fails a task-specific check. Every escalation
 * is remembered per repository, so tasks that keep outgrowing the cheaper model start higher.
 */
export class ModelRouter {
  constructor(
    readonly settings: RouterSettings,
    private readonly memory: RoutingMemory | null,
    private readonly budget: SpendBudget | null,
    private readonly logger: Logger,
  ) {}

  get mode(): string {
    return this.settings.pinnedModel ?? 'auto';
  }

  async route(repository: string, signals: TaskSignals, preferences: RoutePreferences): Promise<Route> {
    const [learnedFloor, budgetPressure] = await Promise.all([
      this.memory?.floor(repository, signals.task) ?? null,
      this.budget?.pressure() ?? 0,
    ]);
    return chooseRoute(signals, preferences, this.settings, { budgetPressure, learnedFloor });
  }

  async run<T>(
    repository: string,
    signals: TaskSignals,
    preferences: RoutePreferences,
    task: RoutedTask<T>,
  ): Promise<RoutedResult<T>> {
    const first = await this.route(repository, signals, preferences);
    const log = this.logger.child({ repository, task: signals.task });
    log.info({ model: first.model, effort: first.effort, reason: first.reason, adjustments: first.adjustments }, 'routing');

    let route = first;
    let total: Usage | null = null;
    let attempts = 0;
    let qualityEscalation = false;
    let retriedInPlace = false;
    /** Tiers that answered overloaded or failing: each gets one try per run. */
    const unavailableTiers = new Set<string>();

    for (;;) {
      attempts += 1;
      let result: T;
      try {
        result = await task.attempt({ model: route.model, effort: route.effort });
      } catch (error) {
        total = addUsage(total, isQualityFailure(error) ? error.usage : undefined);
        if (isUnavailable(error)) unavailableTiers.add(route.tier);
        let next = isQualityFailure(error)
          ? escalateRoute(route, preferences, this.settings)
          : isUnavailable(error)
            ? alternateRoute(route, preferences, this.settings)
            : null;
        // Never back to a tier that was already unavailable: the error goes back to the worker, which
        // retries the job later with backoff instead of bouncing between tiers.
        if (next && isUnavailable(error) && unavailableTiers.has(next.tier)) next = null;
        // Malformed JSON is rare and rarely happens twice: with no stronger model left, try the same
        // one once more instead of failing the job.
        if (!next && error instanceof LlmInvalidOutputError && !retriedInPlace) {
          retriedInPlace = true;
          next = route;
        }
        if (isQualityFailure(error)) qualityEscalation = true;
        if (!next) {
          if (qualityEscalation) await this.remember(repository, signals, first, true);
          throw error;
        }
        log.warn({ from: route.model, to: next.model, err: (error as Error).message }, 'routing: retrying on another model');
        route = next;
        continue;
      }

      total = addUsage(total, task.usageOf(result))!;
      const problem = task.check?.(result) ?? null;
      const next = problem ? escalateRoute(route, preferences, this.settings) : null;
      if (problem) qualityEscalation = true;
      if (next) {
        log.warn({ from: route.model, to: next.model, problem }, 'routing: result failed its check, escalating');
        route = next;
        continue;
      }

      await this.remember(repository, signals, first, qualityEscalation);
      return {
        result,
        usage: {
          ...total,
          route: { tier: route.tier, reason: route.reason, adjustments: route.adjustments, attempts },
        },
      };
    }
  }

  private async remember(repository: string, signals: TaskSignals, first: Route, escalated: boolean): Promise<void> {
    if (first.locked) return;
    await this.memory?.record(repository, signals.task, first.tier, escalated);
  }
}
