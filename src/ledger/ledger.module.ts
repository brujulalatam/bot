import { Module } from '@nestjs/common';
import { BOT_ENV, LEDGER, LOGGER } from '@/app/tokens';
import type { ServerEnv } from '@/config/env';
import type { Logger } from '@/core/logger';
import { StellarStateLedger } from '@/ledger/stellar';
import { LedgerError, type StateLedger } from '@/ledger/types';

/** Tries to reach the RPC at startup before giving up (about 30 seconds in all). */
const VERIFY_ATTEMPTS = 5;

/**
 * Verifies the writer, retrying network errors with backoff. A `LedgerError` is a configuration
 * problem (another writer, a missing account) and fails at once.
 */
async function verifyWriter(ledger: StellarStateLedger, logger: Logger): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await ledger.verifyWriter();
      return;
    } catch (error) {
      if (error instanceof LedgerError || attempt >= VERIFY_ATTEMPTS) throw error;
      logger.warn({ err: error, attempt }, 'could not reach the Stellar RPC to verify the writer, retrying');
      await new Promise((resolve) => setTimeout(resolve, 2000 * 2 ** (attempt - 1)));
    }
  }
}

/**
 * The Stellar PR-state ledger. Startup fails when the configured key is not the contract's writer, so a
 * misconfiguration shows at once instead of as failed (and paid) transactions.
 */
async function connectLedger(env: ServerEnv, logger: Logger): Promise<StateLedger | null> {
  if (!env.stellar) {
    logger.warn('LYZARD_LEDGER=none: dashboard states are protected by their signature only');
    return null;
  }
  const ledger = new StellarStateLedger({ ...env.stellar, logger });
  await verifyWriter(ledger, logger);
  return ledger;
}

@Module({
  providers: [{ provide: LEDGER, inject: [BOT_ENV, LOGGER], useFactory: connectLedger }],
  exports: [LEDGER],
})
export class LedgerModule {}
