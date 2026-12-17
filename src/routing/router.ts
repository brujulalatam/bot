import type { Effort } from '@/llm/client';
import { type Tier, maxEffort, tierAbove, tierBelow, tierRank } from '@/llm/models';

export type TaskKind = 'review' | 'ci' | 'chat' | 'project';
export type TierChoice = 'auto' | Tier;
export type EffortChoice = 'auto' | Effort;

/** Why the router picked a tier (shown on the dashboard, translated in `@/i18n/messages`). */
export type RouteReason =
  | 'pinned'
  | 'repo-config'
  | 'docs-only'
  | 'small-change'
  | 'standard-change'
  | 'large-change'
  | 'sensitive-change'
  | 'ci-analysis'
  | 'ci-fix'
  | 'ci-large'
  | 'chat-question'
  | 'chat-question-large'
  | 'chat-change'
  | 'chat-change-sensitive'
  | 'project-small'
  | 'project-review'
  | 'project-part'
  | 'project-part-sensitive'
  | 'project-synthesis';

/** Changes applied on top of the reason. */
export type RouteAdjustment = 'learned' | 'budget' | 'capped' | 'escalated';

/** What the router knows about a task before calling Claude. */
export interface TaskSignals {
  task: TaskKind;
  /** Changed files in the pull request (after ignore rules). */
  files: number;
  /** Changed files that are code or configuration (not docs, images, licenses). */
  codeFiles: number;
  changedLines: number;
  /** Changed files in security-sensitive areas (auth, crypto, payments, migrations, CI…). */
  sensitiveFiles: number;
  /** Characters of context the prompt will carry (diff, files, logs). */
  contextChars: number;
  /** The result may be pushed as a commit. */
  writesCode: boolean;
  /** CI: failing jobs and checks. */
  failures?: number;
  /** Chat: the message asks for a change rather than a question. */
  changeRequest?: boolean;
  /**
   * Project review: `single` reads the whole selection in one call; big projects are read in `part`s
   * and merged by a `synthesis` call.
   */
  stage?: 'single' | 'part' | 'synthesis';
}

/** Per-task preferences from `.lyzard.yml`. */
export interface RoutePreferences {
  tier: TierChoice;
  effort: EffortChoice;
  maxTier: Tier;
}

export interface RouterSettings {
  /** A model id that replaces routing everywhere (LYZARD_MODEL), or null for automatic routing. */
  pinnedModel: string | null;
  models: Record<Tier, string>;
}

export interface RouteContext {
  /** Share of the daily spending limit already used (0 when unlimited). */
  budgetPressure: number;
  /** Lowest tier that has been working for this repository and task (learned from escalations). */
  learnedFloor: Tier | null;
}

export interface Route {
  tier: Tier;
  model: string;
  effort: Effort;
  reason: RouteReason;
  adjustments: RouteAdjustment[];
  /** Pinned routes (LYZARD_MODEL or a tier in .lyzard.yml) never change model. */
  locked: boolean;
}

/** Stored with the usage, to show on the dashboard how the model was picked. */
export interface RouteSummary {
  tier: Tier;
  reason: RouteReason;
  adjustments: RouteAdjustment[];
  attempts: number;
}

interface BaseRoute {
  tier: Tier;
  effort: Effort;
  reason: RouteReason;
}

/** From this share of the daily limit on, routes step down one tier. */
export const BUDGET_PRESSURE = 0.8;

/** Lowest effort that makes sense per tier when a route moves between tiers. */
const TIER_MIN_EFFORT: Record<Tier, Effort> = { fast: 'low', balanced: 'medium', deep: 'high' };

function reviewRoute(s: TaskSignals): BaseRoute {
  if (s.codeFiles === 0 && s.changedLines <= 400) return { tier: 'fast', effort: 'low', reason: 'docs-only' };
  if (s.sensitiveFiles > 0) return { tier: 'deep', effort: 'high', reason: 'sensitive-change' };
  if (s.changedLines > 1500 || s.files > 40 || s.contextChars > 600_000) {
    return { tier: 'deep', effort: 'high', reason: 'large-change' };
  }
  if (s.changedLines <= 120 && s.files <= 5) return { tier: 'balanced', effort: 'medium', reason: 'small-change' };
  return { tier: 'balanced', effort: 'high', reason: 'standard-change' };
}

function ciRoute(s: TaskSignals): BaseRoute {
  if (s.writesCode && s.sensitiveFiles > 0) return { tier: 'deep', effort: 'high', reason: 'sensitive-change' };
  if ((s.failures ?? 0) >= 4 || s.contextChars > 400_000) return { tier: 'deep', effort: 'high', reason: 'ci-large' };
  if (s.writesCode) return { tier: 'balanced', effort: 'high', reason: 'ci-fix' };
  return { tier: 'balanced', effort: 'medium', reason: 'ci-analysis' };
}

function chatRoute(s: TaskSignals): BaseRoute {
  if (s.changeRequest) {
    if (s.sensitiveFiles > 0 || s.changedLines > 1500) {
      return { tier: 'deep', effort: 'high', reason: 'chat-change-sensitive' };
    }
    return { tier: 'balanced', effort: 'high', reason: 'chat-change' };
  }
  if (s.contextChars <= 80_000 && s.sensitiveFiles === 0) return { tier: 'fast', effort: 'medium', reason: 'chat-question' };
  return { tier: 'balanced', effort: 'medium', reason: 'chat-question-large' };
}

function projectRoute(s: TaskSignals): BaseRoute {
  if (s.stage === 'synthesis') return { tier: 'deep', effort: 'high', reason: 'project-synthesis' };
  if (s.stage === 'part') {
    if (s.sensitiveFiles > 0) return { tier: 'deep', effort: 'high', reason: 'project-part-sensitive' };
    return { tier: 'balanced', effort: 'high', reason: 'project-part' };
  }
  if (s.contextChars <= 150_000 && s.sensitiveFiles === 0) return { tier: 'balanced', effort: 'high', reason: 'project-small' };
  return { tier: 'deep', effort: 'high', reason: 'project-review' };
}

/** The tier and effort a task needs, from its signals alone. */
export function baseRoute(signals: TaskSignals): BaseRoute {
  if (signals.task === 'review') return reviewRoute(signals);
  if (signals.task === 'ci') return ciRoute(signals);
  if (signals.task === 'project') return projectRoute(signals);
  return chatRoute(signals);
}

function effortFor(tier: Tier, base: BaseRoute, preferences: RoutePreferences): Effort {
  if (preferences.effort !== 'auto') return preferences.effort;
  return maxEffort(base.effort, TIER_MIN_EFFORT[tier]);
}

export function chooseRoute(
  signals: TaskSignals,
  preferences: RoutePreferences,
  settings: RouterSettings,
  context: RouteContext,
): Route {
  const base = baseRoute(signals);
  if (settings.pinnedModel) {
    return {
      tier: base.tier,
      model: settings.pinnedModel,
      effort: effortFor(base.tier, base, preferences),
      reason: 'pinned',
      adjustments: [],
      locked: true,
    };
  }

  let tier = base.tier;
  let reason = base.reason;
  const adjustments: RouteAdjustment[] = [];
  if (preferences.tier !== 'auto') {
    tier = preferences.tier;
    reason = 'repo-config';
  } else {
    if (context.learnedFloor && tierRank(context.learnedFloor) > tierRank(tier)) {
      tier = context.learnedFloor;
      adjustments.push('learned');
    }
    if (context.budgetPressure >= BUDGET_PRESSURE) {
      const lower = tierBelow(tier);
      // Code that gets pushed never goes to the smallest model to save money.
      const floor: Tier = signals.writesCode ? 'balanced' : 'fast';
      if (lower && tierRank(lower) >= tierRank(floor)) {
        tier = lower;
        adjustments.push('budget');
      }
    }
  }
  if (tierRank(tier) > tierRank(preferences.maxTier)) {
    tier = preferences.maxTier;
    adjustments.push('capped');
  }

  return {
    tier,
    model: settings.models[tier],
    effort: effortFor(tier, base, preferences),
    reason,
    adjustments,
    locked: preferences.tier !== 'auto',
  };
}

/** The next tier up, for a result that failed its checks, or null when there is none. */
export function escalateRoute(route: Route, preferences: RoutePreferences, settings: RouterSettings): Route | null {
  if (route.locked) return null;
  const next = tierAbove(route.tier);
  if (!next || tierRank(next) > tierRank(preferences.maxTier)) return null;
  return {
    ...route,
    tier: next,
    model: settings.models[next],
    effort: preferences.effort === 'auto' ? maxEffort(route.effort, TIER_MIN_EFFORT[next]) : preferences.effort,
    adjustments: [...route.adjustments.filter((adjustment) => adjustment !== 'escalated'), 'escalated'],
  };
}

/** Another tier when the chosen model is overloaded: up if allowed, otherwise down. */
export function alternateRoute(route: Route, preferences: RoutePreferences, settings: RouterSettings): Route | null {
  const up = escalateRoute(route, preferences, settings);
  if (up || route.locked) return up;
  const down = tierBelow(route.tier);
  if (!down) return null;
  return { ...route, tier: down, model: settings.models[down] };
}
