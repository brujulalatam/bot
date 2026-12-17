import { Module } from '@nestjs/common';
import { BOT_ENV, LEDGER, LOGGER } from '@/app/tokens';
import type { ServerEnv } from '@/config/env';
import type { Logger } from '@/core/logger';
import { StellarStateLedger } from '@/ledger/stellar';
import type { StateLedger } from '@/ledger/types';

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
  await ledger.verifyWriter();
  return ledger;
}

@Module({
  providers: [{ provide: LEDGER, inject: [BOT_ENV, LOGGER], useFactory: connectLedger }],
  exports: [LEDGER],
})
export class LedgerModule {}
