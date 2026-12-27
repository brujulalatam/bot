import { existsSync, readFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { DEFAULT_RPC_URLS, type StellarNetwork } from '@/ledger/stellar';
import { DEFAULT_TIER_MODELS, type Tier } from '@/llm/models';

/** Treats empty strings from `.env` files as "not set". */
const optionalString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().optional(),
);

const requiredString = (message: string) =>
  z.preprocess((value) => (value === '' ? undefined : value), z.string({ error: message }).min(1, message));

const LlmEnvSchema = z.object({
  ANTHROPIC_API_KEY: optionalString,
  /** `auto` routes each task to a tier; a model id pins every task to that model. */
  LYZARD_MODEL: z.string().min(1).default('auto'),
  LYZARD_MODEL_FAST: optionalString,
  LYZARD_MODEL_BALANCED: optionalString,
  LYZARD_MODEL_DEEP: optionalString,
  /** Daily spending limit in USD (estimated from list prices). 0 = unlimited. */
  LYZARD_DAILY_BUDGET_USD: z.coerce.number().nonnegative().default(0),
  LOG_LEVEL: z.string().default('info'),
});

const ServerEnvSchema = LlmEnvSchema.extend({
  /** Base URL of the backend API the worker pulls jobs from and keeps its data in. */
  BACKEND_URL: requiredString('missing: the backend API, e.g. http://127.0.0.1:5050'),
  /** Shared secret of the bot API (`/api/v2/bot/*`), the same value as the backend's BOT_API_KEY. */
  BOT_API_KEY: requiredString('missing: the same value as the backend\'s BOT_API_KEY'),
  /** Names this worker in job leases; defaults to the host name and process id. */
  BOT_WORKER_ID: optionalString,
  LYZARD_CONCURRENCY: z.coerce.number().int().positive().default(3),
  /** Local cache only (the code graph's parsed files); losing it only makes the next review slower. */
  LYZARD_DATA_DIR: z.string().min(1).default('data'),
  /** `off` skips the security scanners on every repository (they need the binaries of the Docker image). */
  LYZARD_SECURITY_SCAN: z.enum(['on', 'off']).default('on'),
  /** Lyzard's Opengrep rule pack; defaults to `security-rules` in the working directory. */
  LYZARD_SECURITY_RULES_DIR: optionalString,
  /** Time limit of each security tool run. */
  LYZARD_SECURITY_TIMEOUT_SECONDS: z.coerce.number().int().min(10).max(1800).default(240),
  /** The sandbox changes run in before their pull request opens (src/sandbox); unset, they are not run. */
  SANDBOX_URL: optionalString,
  /** Touched while the worker is healthy; `npm run healthcheck` reads it. */
  HEARTBEAT_FILE: optionalString,
  GITHUB_APP_ID: requiredString('missing, run `npm run setup`'),
  GITHUB_PRIVATE_KEY: optionalString,
  GITHUB_PRIVATE_KEY_PATH: optionalString,
  /** Only read as the fallback of LYZARD_STATE_SECRET (deployments that never set it): the backend verifies webhooks. */
  GITHUB_WEBHOOK_SECRET: optionalString,
  LYZARD_STATE_SECRET: optionalString,
  /** `stellar` anchors every dashboard state on chain; `none` relies on the HMAC signature only. */
  LYZARD_LEDGER: z.enum(['stellar', 'none']).default('stellar'),
  STELLAR_NETWORK: z.enum(['testnet', 'mainnet']).default('testnet'),
  STELLAR_RPC_URL: optionalString,
  STELLAR_CONTRACT_ID: optionalString,
  STELLAR_WRITER_SECRET: optionalString,
});

export interface LlmEnv extends z.infer<typeof LlmEnvSchema> {
  /** Model per tier after LYZARD_MODEL_* overrides. */
  tierModels: Record<Tier, string>;
  /** The model every task uses, or null for automatic routing. */
  pinnedModel: string | null;
}

export interface StellarSettings {
  network: StellarNetwork;
  rpcUrl: string;
  contractId: string;
  writerSecret: string;
}

/** Shortest LYZARD_STATE_SECRET accepted: it signs dashboard states and derives their on-chain keys. */
export const MIN_STATE_SECRET_LENGTH = 32;

export interface ServerEnv extends z.infer<typeof ServerEnvSchema>, LlmEnv {
  privateKey: string;
  stateSecret: string;
  /** True when the state secret is the old GITHUB_WEBHOOK_SECRET fallback (the backend knows that value too). */
  legacyStateSecret: boolean;
  /** Null when LYZARD_LEDGER=none. */
  stellar: StellarSettings | null;
  workerId: string;
  heartbeatFile: string;
}

/** Loads `.env` from the working directory without overriding variables that are already set. */
export function loadDotEnv(path = '.env'): void {
  if (existsSync(path)) process.loadEnvFile(path);
}

function formatIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
}

function withModels<T extends z.infer<typeof LlmEnvSchema>>(env: T): T & LlmEnv {
  return {
    ...env,
    tierModels: {
      fast: env.LYZARD_MODEL_FAST ?? DEFAULT_TIER_MODELS.fast,
      balanced: env.LYZARD_MODEL_BALANCED ?? DEFAULT_TIER_MODELS.balanced,
      deep: env.LYZARD_MODEL_DEEP ?? DEFAULT_TIER_MODELS.deep,
    },
    pinnedModel: env.LYZARD_MODEL === 'auto' ? null : env.LYZARD_MODEL,
  };
}

export function loadLlmEnv(source: NodeJS.ProcessEnv = process.env): LlmEnv {
  const parsed = LlmEnvSchema.safeParse(source);
  if (!parsed.success) throw new Error(`Invalid environment: ${formatIssues(parsed.error)}`);
  return withModels(parsed.data);
}

function stellarSettings(env: z.infer<typeof ServerEnvSchema>): StellarSettings | null {
  if (env.LYZARD_LEDGER === 'none') return null;
  const missing: string[] = [];
  const rpcUrl = env.STELLAR_RPC_URL ?? DEFAULT_RPC_URLS[env.STELLAR_NETWORK];
  if (!rpcUrl) missing.push(`STELLAR_RPC_URL: required on ${env.STELLAR_NETWORK}`);
  if (!env.STELLAR_CONTRACT_ID) missing.push('STELLAR_CONTRACT_ID: missing, run `npm run ledger:deploy`');
  if (!env.STELLAR_WRITER_SECRET) missing.push('STELLAR_WRITER_SECRET: missing, run `npm run ledger:deploy`');
  if (missing.length > 0) {
    throw new Error(
      `Invalid environment: ${missing.join('; ')} (or set LYZARD_LEDGER=none to run without the Stellar ledger)`,
    );
  }
  return {
    network: env.STELLAR_NETWORK,
    rpcUrl: rpcUrl!,
    contractId: env.STELLAR_CONTRACT_ID!,
    writerSecret: env.STELLAR_WRITER_SECRET!,
  };
}

export function loadServerEnv(source: NodeJS.ProcessEnv = process.env): ServerEnv {
  const parsed = ServerEnvSchema.safeParse(source);
  if (!parsed.success) throw new Error(`Invalid environment: ${formatIssues(parsed.error)}`);
  const env = withModels(parsed.data);

  let privateKey = env.GITHUB_PRIVATE_KEY?.replace(/\\n/g, '\n');
  if (!privateKey && env.GITHUB_PRIVATE_KEY_PATH) {
    privateKey = readFileSync(env.GITHUB_PRIVATE_KEY_PATH, 'utf8');
  }
  if (!privateKey) {
    throw new Error('Set GITHUB_PRIVATE_KEY or GITHUB_PRIVATE_KEY_PATH (run `npm run setup`)');
  }

  if (env.LYZARD_STATE_SECRET !== undefined && env.LYZARD_STATE_SECRET.length < MIN_STATE_SECRET_LENGTH) {
    throw new Error(
      `Invalid environment: LYZARD_STATE_SECRET: at least ${MIN_STATE_SECRET_LENGTH} characters (e.g. \`openssl rand -hex 32\`)`,
    );
  }
  // Lyzard used to default the state secret to the webhook secret. The worker no longer needs the
  // webhook secret, but an old deployment keeps its PR states only with the same value.
  const stateSecret = env.LYZARD_STATE_SECRET ?? env.GITHUB_WEBHOOK_SECRET;
  if (!stateSecret) {
    throw new Error(
      'Invalid environment: LYZARD_STATE_SECRET: missing (an existing deployment that never set it uses its old GITHUB_WEBHOOK_SECRET)',
    );
  }

  return {
    ...env,
    privateKey,
    stateSecret,
    legacyStateSecret: env.LYZARD_STATE_SECRET === undefined,
    stellar: stellarSettings(parsed.data),
    workerId: env.BOT_WORKER_ID ?? `${hostname()}-${process.pid}`,
    heartbeatFile: env.HEARTBEAT_FILE ?? join(tmpdir(), 'lyzard-bot.heartbeat'),
  };
}
