import type { LedgerEntry, LedgerReceipt, LedgerRecord, StateLedger } from '@/ledger/types';

/** In-process ledger with the contract's semantics, for tests and local runs. */
export class MemoryStateLedger implements StateLedger {
  readonly network = 'memory';
  private readonly records = new Map<string, LedgerRecord>();
  writes = 0;

  async read(key: Buffer): Promise<LedgerRecord | null> {
    return this.records.get(key.toString('hex')) ?? null;
  }

  async write(key: Buffer, entry: LedgerEntry): Promise<LedgerReceipt> {
    const id = key.toString('hex');
    const seq = (this.records.get(id)?.seq ?? 0) + 1;
    this.records.set(id, { seq, ...entry });
    this.writes += 1;
    return { seq, txHash: null };
  }

  txUrl(): string | null {
    return null;
  }

  readonly contractId = null;

  contractUrl(): string | null {
    return null;
  }
}
