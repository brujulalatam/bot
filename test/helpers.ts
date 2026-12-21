import { Octokit } from 'octokit';
import type { z } from 'zod';
import type { AppDeps } from '@/app/deps';
import { MemoryJobEnqueuer } from '@/backend/stores';
import { createLogger } from '@/core/logger';
import { SymbolCache } from '@/graph/cache';
import { MemoryThrottleStore } from '@/jobs/branches';
import { MemoryStateLedger } from '@/ledger/memory';
import type { StateLedger } from '@/ledger/types';
import type { LlmClient, StructuredRequest, Usage } from '@/llm/client';
import { DEFAULT_TIER_MODELS } from '@/llm/models';
import { MemoryFixStore } from '@/fix/store';
import { MemoryProjectStore } from '@/project/store';
import { ModelRouter } from '@/routing/model-router';
import type { RoutingMemory } from '@/routing/memory';

export interface FakeCall {
  label: string;
  model: string;
  effort: string;
  prompt: string;
  /** The cached part of the prompt (also included at the start of `prompt`). */
  context: string;
  system: string;
}

export interface FakeLlm extends LlmClient {
  calls: FakeCall[];
}

export const fakeUsage = (model = 'fake-model'): Usage => ({
  model,
  inputTokens: 1000,
  outputTokens: 100,
  cacheReadTokens: 0,
  costUsd: 0.01,
});

/**
 * An LlmClient that returns canned outputs by request label and records prompts. An output can be
 * a function of the call (to answer per model); an Error it returns is thrown.
 */
export function fakeLlm(outputs: Record<string, unknown>): FakeLlm {
  const calls: FakeCall[] = [];
  return {
    calls,
    async structured<S extends z.ZodType>(request: StructuredRequest<S>) {
      const prompt = request.context ? `${request.context}\n\n${request.prompt}` : request.prompt;
      const call = { label: request.label, model: request.model, effort: request.effort, prompt, context: request.context ?? '', system: request.system };
      calls.push(call);
      const configured = outputs[request.label];
      const output = typeof configured === 'function' ? (configured as (call: FakeCall) => unknown)(call) : configured;
      if (output instanceof Error) throw output;
      const data = request.schema.parse(output);
      return { data, usage: fakeUsage(request.model) };
    },
  };
}

export function testRouter(memory: RoutingMemory | null = null): ModelRouter {
  return new ModelRouter({ pinnedModel: null, models: DEFAULT_TIER_MODELS }, memory, null, createLogger('silent'));
}

export interface RecordedRequest {
  method: string;
  path: string;
  body: unknown;
}

type Handler = (request: RecordedRequest, url: URL) => unknown;

/** Return one from a `FakeGitHub` route to answer with an error status. */
export class FakeStatus {
  constructor(
    readonly status: number,
    readonly message: string,
  ) {}
}

/**
 * A tiny in-memory GitHub REST/GraphQL API. Routes are "METHOD /path" with `:param` segments;
 * returning `undefined` from a handler means 404.
 */
export class FakeGitHub {
  readonly requests: RecordedRequest[] = [];
  private readonly routes: Array<{ method: string; pattern: RegExp; handler: Handler }> = [];

  on(route: string, handler: Handler): this {
    const [method, path] = route.split(' ') as [string, string];
    const pattern = new RegExp(`^${path.replace(/:[a-z_]+/g, '[^/]+').replace(/\*/g, '.+')}$`);
    this.routes.push({ method, pattern, handler });
    return this;
  }

  /** Like `on`, but checked before every route registered so far. */
  override(route: string, handler: Handler): this {
    this.on(route, handler);
    this.routes.unshift(this.routes.pop()!);
    return this;
  }

  octokit(): Octokit {
    return new Octokit({
      auth: 'test-token',
      request: { fetch: this.fetch, retries: 0 },
      throttle: { enabled: false },
      retry: { enabled: false },
    });
  }

  private readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' && init.body !== '' ? JSON.parse(init.body) : null;
    const request = { method, path: decodeURIComponent(url.pathname), body };
    this.requests.push(request);
    const route = this.routes.find((candidate) => candidate.method === method && candidate.pattern.test(request.path));
    const result = route ? route.handler(request, url) : undefined;
    // Real responses carry their URL; octokit's paginator reads it.
    const respond = (body: unknown, status: number): Response =>
      Object.defineProperty(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }), 'url', {
        value: url.href,
      });
    if (result === undefined) return respond({ message: 'Not Found' }, 404);
    if (result instanceof FakeStatus) return respond({ message: result.message }, result.status);
    return respond(result, 200);
  };

  sent(method: string, pathPart: string): RecordedRequest[] {
    return this.requests.filter((request) => request.method === method && request.path.includes(pathPart));
  }
}

export interface TestDeps extends AppDeps {
  jobs: MemoryJobEnqueuer;
  projects: MemoryProjectStore;
  fixes: MemoryFixStore;
  throttles: MemoryThrottleStore;
}

export function testDeps(llm: LlmClient, ledger: StateLedger | null = new MemoryStateLedger()): TestDeps {
  const logger = createLogger('silent');
  return {
    llm,
    router: testRouter(),
    ledger,
    logger,
    jobs: new MemoryJobEnqueuer(),
    projects: new MemoryProjectStore(),
    fixes: new MemoryFixStore(),
    throttles: new MemoryThrottleStore(),
    installations: { enabledInstallations: async () => new Set<number>() },
    pulls: null,
    appSlug: 'lyzard',
    botLogin: 'lyzard[bot]',
    mention: '@lyzard',
    mentionNames: ['lyzard'],
    stateSecret: 'test-secret',
    symbols: new SymbolCache(null),
  };
}

export const base64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');
