import type { Effort } from '@/llm/client';

/** Model tiers Lyzard routes between: cheapest/fastest to most capable. */
export type Tier = 'fast' | 'balanced' | 'deep';

export const TIER_ORDER: readonly Tier[] = ['fast', 'balanced', 'deep'];

export const DEFAULT_TIER_MODELS: Record<Tier, string> = {
  fast: 'claude-haiku-5-5',
  balanced: 'claude-sonnet-5-5',
  deep: 'claude-opus-5-5',
};

export const EFFORT_ORDER: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export const tierRank = (tier: Tier): number => TIER_ORDER.indexOf(tier);

export function tierAbove(tier: Tier): Tier | null {
  return TIER_ORDER[tierRank(tier) + 1] ?? null;
}

export function tierBelow(tier: Tier): Tier | null {
  return tierRank(tier) === 0 ? null : TIER_ORDER[tierRank(tier) - 1]!;
}

export function maxEffort(a: Effort, b: Effort): Effort {
  return EFFORT_ORDER.indexOf(a) >= EFFORT_ORDER.indexOf(b) ? a : b;
}

/** USD per million tokens. */
interface Rates {
  input: number;
  output: number;
  cacheRead: number;
}

interface Pricing extends Rates {
  /** Prompts above this many tokens are billed at `long` rates. */
  longPromptTokens?: number;
  long?: Rates;
}

/** First-party API list prices (2026-11). Cache writes (5-minute TTL) cost 1.25x input. */
const PRICING: Record<string, Pricing> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-haiku-5-5': {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    longPromptTokens: 100_000,
    long: { input: 0.5, output: 2.5, cacheRead: 0.05 },
  },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2 },
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
};
const CACHE_WRITE_MULTIPLIER = 1.25;

export interface TokenCounts {
  /** Input tokens that were neither read from nor written to the cache. */
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/** Estimated cost of one request. Unknown models are priced like Claude Opus 5.5. */
export function estimateCostUsd(model: string, tokens: TokenCounts): number {
  const pricing = PRICING[model] ?? PRICING['claude-opus-5-5']!;
  const prompt = tokens.uncachedInput + tokens.cacheRead + tokens.cacheWrite;
  const rates = pricing.long && pricing.longPromptTokens && prompt > pricing.longPromptTokens ? pricing.long : pricing;
  return (
    (tokens.uncachedInput * rates.input +
      tokens.cacheWrite * rates.input * CACHE_WRITE_MULTIPLIER +
      tokens.cacheRead * rates.cacheRead +
      tokens.output * rates.output) /
    1_000_000
  );
}
