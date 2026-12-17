/** Injection tokens of the worker's providers that are not classes. */

/** The validated environment (`ServerEnv`). */
export const BOT_ENV = Symbol('BOT_ENV');

/** The pino logger. */
export const LOGGER = Symbol('LOGGER');

/** The GitHub App the worker acts as (`GitHubApp`). */
export const GITHUB_APP = Symbol('GITHUB_APP');

/** The Stellar state ledger, or null with LYZARD_LEDGER=none (`StateLedger | null`). */
export const LEDGER = Symbol('LEDGER');

/** Every dependency the jobs use (`AppDeps`). */
export const APP_DEPS = Symbol('APP_DEPS');
