import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { MemorySpendStore, SpendBudget } from '@/core/budget';
import { createLogger } from '@/core/logger';
import { LlmInvalidOutputError, type ModelChoice, outputFormat } from '@/llm/client';
import { DEFAULT_TIER_MODELS, estimateCostUsd } from '@/llm/models';
import { MemoryRoutingStore, RoutingMemory, type RoutingStore, applyOutcome, floorOf, scopeKey } from '@/routing/memory';
import { ModelRouter } from '@/routing/model-router';
import {
  type RoutePreferences,
  type RouterSettings,
  type TaskSignals,
  baseRoute,
  chooseRoute,
  escalateRoute,
} from '@/routing/router';
import { createSensitivityCheck, diffStats, looksLikeChangeRequest } from '@/routing/signals';
import { fakeUsage } from '@test/helpers';

const settings: RouterSettings = { pinnedModel: null, models: DEFAULT_TIER_MODELS };
const auto: RoutePreferences = { tier: 'auto', effort: 'auto', maxTier: 'deep' };
const calm = { budgetPressure: 0, learnedFloor: null };

const signals = (overrides: Partial<TaskSignals> = {}): TaskSignals => ({
  task: 'review',
  files: 3,
  codeFiles: 3,
  changedLines: 60,
  sensitiveFiles: 0,
  contextChars: 20_000,
  writesCode: false,
  ...overrides,
});

describe('baseRoute', () => {
  it('sends docs-only changes to the fast tier', () => {
    expect(baseRoute(signals({ codeFiles: 0, changedLines: 200 }))).toEqual({ tier: 'fast', effort: 'low', reason: 'docs-only' });
  });

  it('keeps small code changes on the balanced tier and raises effort for regular ones', () => {
    expect(baseRoute(signals())).toMatchObject({ tier: 'balanced', effort: 'medium', reason: 'small-change' });
    expect(baseRoute(signals({ changedLines: 600, files: 12 }))).toMatchObject({ tier: 'balanced', effort: 'high' });
  });

  it('sends large or sensitive changes to the deep tier', () => {
    expect(baseRoute(signals({ changedLines: 2000 }))).toMatchObject({ tier: 'deep', reason: 'large-change' });
    expect(baseRoute(signals({ sensitiveFiles: 1 }))).toMatchObject({ tier: 'deep', reason: 'sensitive-change' });
  });

  it('routes CI fixes and chat by what they do', () => {
    expect(baseRoute(signals({ task: 'ci', writesCode: false, failures: 1 }))).toMatchObject({ tier: 'balanced', reason: 'ci-analysis' });
    expect(baseRoute(signals({ task: 'ci', writesCode: true, sensitiveFiles: 1 }))).toMatchObject({ tier: 'deep' });
    expect(baseRoute(signals({ task: 'ci', failures: 6 }))).toMatchObject({ tier: 'deep', reason: 'ci-large' });
    expect(baseRoute(signals({ task: 'chat', changeRequest: false }))).toMatchObject({ tier: 'fast', reason: 'chat-question' });
    expect(baseRoute(signals({ task: 'chat', changeRequest: true }))).toMatchObject({ tier: 'balanced', effort: 'high' });
    expect(baseRoute(signals({ task: 'chat', changeRequest: true, sensitiveFiles: 2 }))).toMatchObject({ tier: 'deep' });
  });
});

describe('chooseRoute', () => {
  it('maps tiers to models', () => {
    expect(chooseRoute(signals(), auto, settings, calm)).toMatchObject({
      model: 'claude-sonnet-5-5',
      effort: 'medium',
      locked: false,
      adjustments: [],
    });
  });

  it('honors a pinned model and a tier from .lyzard.yml', () => {
    expect(chooseRoute(signals(), auto, { ...settings, pinnedModel: 'claude-opus-5-5' }, calm)).toMatchObject({
      model: 'claude-opus-5-5',
      reason: 'pinned',
      locked: true,
    });
    expect(chooseRoute(signals(), { ...auto, tier: 'fast', effort: 'max' }, settings, calm)).toMatchObject({
      model: 'claude-haiku-5-5',
      effort: 'max',
      reason: 'repo-config',
      locked: true,
    });
  });

  it('starts at a learned floor and steps down under budget pressure', () => {
    const learned = chooseRoute(signals({ codeFiles: 0 }), auto, settings, { budgetPressure: 0, learnedFloor: 'balanced' });
    expect(learned).toMatchObject({ tier: 'balanced', adjustments: ['learned'], effort: 'medium' });

    const tight = chooseRoute(signals({ sensitiveFiles: 1 }), auto, settings, { budgetPressure: 0.9, learnedFloor: null });
    expect(tight).toMatchObject({ tier: 'balanced', adjustments: ['budget'], effort: 'high' });

    // Pushed code never drops to the smallest model to save money.
    const pushing = chooseRoute(signals({ task: 'chat', changeRequest: true, writesCode: true }), auto, settings, {
      budgetPressure: 0.95,
      learnedFloor: null,
    });
    expect(pushing.tier).toBe('balanced');
  });

  it('caps at routing.max_tier', () => {
    expect(chooseRoute(signals({ sensitiveFiles: 1 }), { ...auto, maxTier: 'balanced' }, settings, calm)).toMatchObject({
      tier: 'balanced',
      adjustments: ['capped'],
    });
  });
});

describe('escalateRoute', () => {
  it('climbs one tier at a time up to the cap', () => {
    const fast = chooseRoute(signals({ codeFiles: 0 }), auto, settings, calm);
    const balanced = escalateRoute(fast, auto, settings)!;
    expect(balanced).toMatchObject({ tier: 'balanced', effort: 'medium', adjustments: ['escalated'] });
    const deep = escalateRoute(balanced, auto, settings)!;
    expect(deep).toMatchObject({ tier: 'deep', model: 'claude-opus-5-5', effort: 'high', adjustments: ['escalated'] });
    expect(escalateRoute(deep, auto, settings)).toBeNull();
    expect(escalateRoute(balanced, { ...auto, maxTier: 'balanced' }, settings)).toBeNull();
  });

  it('never escalates a locked route', () => {
    const pinned = chooseRoute(signals(), { ...auto, tier: 'fast' }, settings, calm);
    expect(escalateRoute(pinned, auto, settings)).toBeNull();
  });
});

describe('signals', () => {
  it('spots sensitive paths without matching look-alikes', () => {
    const sensitive = createSensitivityCheck(['billing-core/**']);
    expect(sensitive('src/auth/login.ts')).toBe(true);
    expect(sensitive('src/userSession.ts')).toBe(true);
    expect(sensitive('.github/workflows/ci.yml')).toBe(true);
    expect(sensitive('db/migrations/001_init.sql')).toBe(true);
    expect(sensitive('billing-core/invoice.go')).toBe(true);
    expect(sensitive('src/author.ts')).toBe(false);
    expect(sensitive('docs/guide.md')).toBe(false);
  });

  it('counts code files, changed lines and context', () => {
    const patch = '@@ -1,2 +1,3 @@\n line\n-old\n+new\n+more';
    const stats = diffStats(
      [
        { path: 'README.md', previousPath: null, status: 'modified', patch, content: null },
        { path: 'src/auth.ts', previousPath: null, status: 'modified', patch, content: 'x'.repeat(100) },
      ],
      createSensitivityCheck(),
    );
    expect(stats).toEqual({ files: 2, codeFiles: 1, changedLines: 6, sensitiveFiles: 1, chars: patch.length * 2 + 100 });
  });

  it('tells change requests from questions in English and Spanish', () => {
    expect(looksLikeChangeRequest('rename getUser to fetchUser')).toBe(true);
    expect(looksLikeChangeRequest('please fix the null check here')).toBe(true);
    expect(looksLikeChangeRequest('renombrá esta función a fetchUser')).toBe(true);
    expect(looksLikeChangeRequest('arreglá el chequeo de null')).toBe(true);
    expect(looksLikeChangeRequest('why is this lock needed?')).toBe(false);
    expect(looksLikeChangeRequest('¿por qué sacamos esto?')).toBe(false);
    expect(looksLikeChangeRequest('what does this regex match?')).toBe(false);
  });
});

describe('RoutingMemory', () => {
  it('raises the starting tier after repeated escalations, then lets it expire', async () => {
    const memory = new RoutingMemory();
    const now = new Date('2026-12-17T00:00:00Z');
    await memory.record('acme/app', 'review', 'balanced', true, now);
    await memory.record('acme/app', 'review', 'balanced', false, now);
    await memory.record('acme/app', 'review', 'balanced', true, now);
    expect(await memory.floor('acme/app', 'review', now)).toBeNull();
    await memory.record('acme/app', 'review', 'balanced', true, now);
    expect(await memory.floor('acme/app', 'review', now)).toBe('deep');
    expect(await memory.floor('acme/app', 'chat', now)).toBeNull();
    expect(await memory.floor('other/repo', 'review', now)).toBeNull();
    expect(await memory.floor('acme/app', 'review', new Date('2027-01-01T00:00:00Z'))).toBeNull();
  });

  it('survives a restart: what it learned lives in the store, not in the process', async () => {
    const store = new MemoryRoutingStore();
    const memory = new RoutingMemory(store);
    for (let i = 0; i < 3; i += 1) await memory.record('Acme/App', 'ci', 'fast', true);
    expect(await new RoutingMemory(store).floor('acme/app', 'ci')).toBe('balanced');
    expect(store.scopes.get(scopeKey('acme/app', 'ci'))?.revision).toBe(3);
  });

  it('retries a save when another worker saved the same scope in between', async () => {
    const store = new MemoryRoutingStore();
    let raced = false;
    const racing: RoutingStore = {
      get: (scope) => store.get(scope),
      put: async (scope, stats, revision) => {
        if (!raced) {
          raced = true;
          // Another worker records an outcome between this worker's read and write.
          await new RoutingMemory(store).record('acme/app', 'review', 'balanced', true);
        }
        return store.put(scope, stats, revision);
      },
    };
    await new RoutingMemory(racing).record('acme/app', 'review', 'balanced', true);
    expect(store.scopes.get(scopeKey('acme/app', 'review'))?.stats.history.balanced).toEqual([true, true]);
  });

  it('keeps routing when the store is unreachable', async () => {
    const broken: RoutingStore = {
      get: async () => {
        throw new Error('backend down');
      },
      put: async () => {
        throw new Error('backend down');
      },
    };
    const memory = new RoutingMemory(broken, createLogger('silent'));
    expect(await memory.floor('acme/app', 'review')).toBeNull();
    await expect(memory.record('acme/app', 'review', 'fast', true)).resolves.toBeUndefined();
  });

  it('applies outcomes purely', () => {
    const now = new Date('2026-12-17T00:00:00Z');
    let stats = applyOutcome(null, 'fast', true, now).stats;
    stats = applyOutcome(stats, 'fast', true, now).stats;
    const third = applyOutcome(stats, 'fast', true, now);
    expect(third.raisedTo).toBe('balanced');
    expect(floorOf(third.stats, now)).toBe('balanced');
    expect(third.stats.history.fast).toEqual([]);
    expect(floorOf(stats, now)).toBeNull();
  });
});

describe('ModelRouter.run', () => {
  const logger = createLogger('silent');
  const docsOnly = signals({ codeFiles: 0, changedLines: 10 });

  it('retries a malformed answer on a stronger model and adds up the cost', async () => {
    const memory = new RoutingMemory();
    const router = new ModelRouter(settings, memory, null, logger);
    const tried: ModelChoice[] = [];
    const { result, usage } = await router.run('acme/app', docsOnly, auto, {
      attempt: async (choice) => {
        tried.push(choice);
        if (choice.model === 'claude-haiku-5-5') throw new LlmInvalidOutputError('bad json', fakeUsage(choice.model));
        return { ok: true, usage: fakeUsage(choice.model) };
      },
      usageOf: (value) => value.usage,
    });
    expect(result.ok).toBe(true);
    expect(tried.map((choice) => choice.model)).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5']);
    expect(usage.model).toBe('claude-sonnet-5-5');
    expect(usage.costUsd).toBeCloseTo(0.02);
    expect(usage.inputTokens).toBe(2000);
    expect(usage.route).toEqual({ tier: 'balanced', reason: 'docs-only', adjustments: ['escalated'], attempts: 2 });
  });

  it('retries a malformed answer once on the deepest tier, then gives up', async () => {
    const router = new ModelRouter(settings, null, null, logger);
    const deep = signals({ sensitiveFiles: 1 });
    let calls = 0;
    const { usage } = await router.run('acme/app', deep, auto, {
      attempt: async (choice) => {
        calls += 1;
        if (calls === 1) throw new LlmInvalidOutputError('bad json', fakeUsage(choice.model));
        return { usage: fakeUsage(choice.model) };
      },
      usageOf: (value) => value.usage,
    });
    expect(calls).toBe(2);
    expect(usage.model).toBe('claude-opus-5-5');
    expect(usage.costUsd).toBeCloseTo(0.02);

    let failures = 0;
    await expect(
      router.run('acme/app', deep, auto, {
        attempt: async (choice): Promise<{ usage: ReturnType<typeof fakeUsage> }> => {
          failures += 1;
          throw new LlmInvalidOutputError('bad json', fakeUsage(choice.model));
        },
        usageOf: (value) => value.usage,
      }),
    ).rejects.toThrow(LlmInvalidOutputError);
    expect(failures).toBe(2);
  });

  it('sends the output schema without the SDK parser, so bad JSON reaches Lyzard', () => {
    const format = outputFormat(z.object({ verdict: z.string() }));
    expect(format.type).toBe('json_schema');
    expect('parse' in format).toBe(false);
    expect(format.schema).toMatchObject({ type: 'object', properties: { verdict: { type: 'string' } } });
  });

  it('escalates when a result fails its check and learns from it', async () => {
    const memory = new RoutingMemory();
    const router = new ModelRouter(settings, memory, null, logger);
    for (let round = 0; round < 3; round += 1) {
      await router.run('acme/app', docsOnly, auto, {
        attempt: async (choice) => ({ model: choice.model, usage: fakeUsage(choice.model) }),
        usageOf: (value) => value.usage,
        check: (value) => (value.model === 'claude-haiku-5-5' ? 'findings outside the diff' : null),
      });
    }
    expect(await memory.floor('acme/app', 'review')).toBe('balanced');
    expect(await router.route('acme/app', docsOnly, auto)).toMatchObject({ tier: 'balanced', adjustments: ['learned'] });
  });

  it('moves to another tier when a model is overloaded', async () => {
    const router = new ModelRouter(settings, null, null, logger);
    const deep = signals({ sensitiveFiles: 1 });
    const { usage } = await router.run('acme/app', deep, auto, {
      attempt: async (choice) => {
        if (choice.model === 'claude-opus-5-5') throw new Anthropic.InternalServerError(529, undefined, 'Overloaded', new Headers());
        return { usage: fakeUsage(choice.model) };
      },
      usageOf: (value) => value.usage,
    });
    expect(usage.model).toBe('claude-sonnet-5-5');
  });

  it('tries each tier once when every model is overloaded, then gives up', async () => {
    const router = new ModelRouter(settings, null, null, logger);
    const tried: string[] = [];
    await expect(
      router.run('acme/app', signals({ sensitiveFiles: 1 }), auto, {
        attempt: async (choice): Promise<{ usage: ReturnType<typeof fakeUsage> }> => {
          tried.push(choice.model);
          throw new Anthropic.InternalServerError(529, undefined, 'Overloaded', new Headers());
        },
        usageOf: (value) => value.usage,
      }),
    ).rejects.toBeInstanceOf(Anthropic.InternalServerError);
    expect(tried.length).toBeGreaterThan(1);
    expect(new Set(tried).size).toBe(tried.length);
  });

  it('does not retry errors another model cannot fix', async () => {
    const router = new ModelRouter(settings, null, null, logger);
    let attempts = 0;
    await expect(
      router.run('acme/app', docsOnly, auto, {
        attempt: async () => {
          attempts += 1;
          throw new Anthropic.AuthenticationError(401, undefined, 'bad key', new Headers());
        },
        usageOf: () => fakeUsage(),
      }),
    ).rejects.toThrow();
    expect(attempts).toBe(1);
  });

  it('steps down when the daily budget is nearly spent', async () => {
    const budget = new SpendBudget(10);
    await budget.record(8.5);
    expect(await budget.pressure()).toBeCloseTo(0.85);
    const router = new ModelRouter(settings, null, budget, logger);
    expect(await router.route('acme/app', signals({ sensitiveFiles: 1 }), auto)).toMatchObject({ tier: 'balanced', adjustments: ['budget'] });
  });

  it('shares the daily total through its store, so every worker sees one budget', async () => {
    const store = new MemorySpendStore();
    const first = new SpendBudget(1, store);
    const second = new SpendBudget(1, store);
    await first.record(0.6);
    await second.record(0.5);
    expect(await first.canSpend()).toBe(false);
    expect(await second.spentToday()).toBeCloseTo(1.1);
    expect(await new SpendBudget(0, store).canSpend()).toBe(true);
  });
});

describe('estimateCostUsd', () => {
  it('prices input, cache and output per model', () => {
    const million = { uncachedInput: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 };
    expect(estimateCostUsd('claude-opus-5-5', million)).toBeCloseTo(4);
    expect(estimateCostUsd('claude-sonnet-5-5', { ...million, uncachedInput: 0, output: 1_000_000 })).toBeCloseTo(10);
    expect(estimateCostUsd('claude-opus-5-5', { ...million, uncachedInput: 0, cacheWrite: 1_000_000 })).toBeCloseTo(5);
    // Haiku 5.5 charges more once the prompt passes 100K tokens.
    expect(estimateCostUsd('claude-haiku-5-5', { ...million, uncachedInput: 50_000 })).toBeCloseTo(0.005);
    expect(estimateCostUsd('claude-haiku-5-5', { ...million, uncachedInput: 200_000 })).toBeCloseTo(0.1);
    expect(estimateCostUsd('some-future-model', million)).toBeCloseTo(4);
  });
});
