import {
  Address,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { throwIfLeaseLost } from '@/core/job-context';
import type { Logger } from '@/core/logger';
import { type LedgerEntry, LedgerError, type LedgerReceipt, type LedgerRecord, type StateLedger } from '@/ledger/types';

export type StellarNetwork = 'testnet' | 'mainnet';

export const STELLAR_PASSPHRASES: Record<StellarNetwork, string> = {
  testnet: Networks.TESTNET,
  mainnet: Networks.PUBLIC,
};

/** Public RPC endpoints. Mainnet has no free endpoint run by the SDF, so it needs STELLAR_RPC_URL. */
export const DEFAULT_RPC_URLS: Partial<Record<StellarNetwork, string>> = {
  testnet: 'https://soroban-testnet.stellar.org',
};

const EXPLORER_NETWORK: Record<StellarNetwork, string> = { testnet: 'testnet', mainnet: 'public' };

/** Inclusion fee in stroops on top of the resource fee the simulation computes (0.0001 XLM). */
const INCLUSION_FEE = '1000';
const ATTEMPTS = 3;
/** Writes of several workers can collide on the writer account's sequence number (txBAD_SEQ): they get more tries. */
const WRITE_ATTEMPTS = 6;
/** Time bound of a write transaction: past it, one that was not included never will be. */
const TX_TIMEOUT_SECONDS = 60;
/** Polls (one per second) that outlast the time bound, so NOT_FOUND means the transaction expired. */
const POLL_ATTEMPTS = TX_TIMEOUT_SECONDS + 30;

export interface StellarLedgerOptions {
  network: StellarNetwork;
  rpcUrl: string;
  contractId: string;
  /** Secret key (S…) of the writer account the contract was deployed with. */
  writerSecret: string;
  logger: Logger;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withRetries<T>(label: string, logger: Logger, run: () => Promise<T>, attempts = ATTEMPTS): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= attempts || error instanceof ContractRejection) throw error;
      logger.warn({ err: error, attempt }, `stellar ${label} failed, retrying`);
      // Jitter, so writers that collided on a sequence number do not collide again.
      await sleep(1000 * Math.min(2 ** attempt, 16) * (0.5 + Math.random()));
    }
  }
}

/** The contract itself refused the call: retrying cannot help. */
class ContractRejection extends LedgerError {}

function bytes(value: unknown, length: number): string {
  if (!(value instanceof Uint8Array) || value.length !== length) throw new LedgerError('unexpected record layout on chain');
  return Buffer.from(value).toString('hex');
}

/** Decodes the contract's `PrRecord` struct (see contracts/pr-state). */
export function parseRecord(native: unknown): LedgerRecord {
  if (typeof native !== 'object' || native === null) throw new LedgerError('unexpected record layout on chain');
  const record = native as Record<string, unknown>;
  return {
    seq: Number(record.seq),
    digest: bytes(record.digest, 32),
    head: bytes(record.head, 20),
    verdict: Number(record.verdict),
    openFindings: Number(record.open_findings),
  };
}

/** Stores each pull request's state digest in the Lyzard PR-state contract on Stellar. */
export class StellarStateLedger implements StateLedger {
  readonly network: StellarNetwork;
  private readonly server: rpc.Server;
  private readonly contract: Contract;
  private readonly writer: Keypair;
  private readonly passphrase: string;
  /** The write in progress: writes of this process go one at a time. */
  private writing: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: StellarLedgerOptions) {
    this.network = options.network;
    this.server = new rpc.Server(options.rpcUrl, { allowHttp: options.rpcUrl.startsWith('http://') });
    this.contract = new Contract(options.contractId);
    this.writer = Keypair.fromSecret(options.writerSecret);
    this.passphrase = STELLAR_PASSPHRASES[options.network];
  }

  get writerAddress(): string {
    return this.writer.publicKey();
  }

  async read(key: Buffer): Promise<LedgerRecord | null> {
    const ledgerKey = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(this.options.contractId).toScAddress(),
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Record'), xdr.ScVal.scvBytes(key)]),
        durability: xdr.ContractDataDurability.persistent,
      }),
    );
    const response = await withRetries('read', this.options.logger, () => this.server.getLedgerEntries(ledgerKey));
    const entry = response.entries[0]?.val;
    if (!entry) return null;
    if (entry.type !== 'contractData') throw new LedgerError('unexpected ledger entry type');
    return parseRecord(scValToNative(entry.contractData.val));
  }

  async write(key: Buffer, entry: LedgerEntry): Promise<LedgerReceipt> {
    // One write at a time in this process: each transaction takes the writer account's next sequence
    // number, and two built from the same account state collide (txBAD_SEQ).
    const run = this.writing.then(() => {
      // A job that lost its lease must not record while another worker runs it.
      throwIfLeaseLost();
      return this.record(key, entry);
    });
    this.writing = run.catch(() => undefined);
    return run;
  }

  /**
   * Fails when the configured key is not the contract's writer, so a misconfiguration shows at
   * startup instead of as failed (and paid) transactions. Simulation only: costs nothing.
   */
  async verifyWriter(): Promise<void> {
    const account = await this.server.getAccount(this.writer.publicKey()).catch((error: unknown) => {
      if (error instanceof Error && /not found/i.test(error.message)) {
        throw new LedgerError(`the writer account ${this.writer.publicKey()} does not exist on ${this.network}; fund it with some XLM`);
      }
      throw error;
    });
    const transaction = new TransactionBuilder(account, { fee: INCLUSION_FEE, networkPassphrase: this.passphrase })
      .addOperation(this.contract.call('writer'))
      .setTimeout(60)
      .build();
    const simulation = await this.server.simulateTransaction(transaction);
    if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result) {
      throw new LedgerError(`could not read the writer of contract ${this.options.contractId} on ${this.network}`);
    }
    const writer = String(scValToNative(simulation.result.retval));
    if (writer !== this.writer.publicKey()) {
      throw new LedgerError(
        `STELLAR_WRITER_SECRET belongs to ${this.writer.publicKey()}, but the contract's writer is ${writer}`,
      );
    }
  }

  txUrl(hash: string): string {
    return `https://stellar.expert/explorer/${EXPLORER_NETWORK[this.network]}/tx/${hash}`;
  }

  get contractId(): string {
    return this.options.contractId;
  }

  contractUrl(): string {
    return `https://stellar.expert/explorer/${EXPLORER_NETWORK[this.network]}/contract/${this.options.contractId}`;
  }

  /**
   * Sends a write and follows that transaction until it lands. Only a transaction that expired
   * without being included, or that failed, is sent again, so a lost answer never records twice.
   */
  private async record(key: Buffer, entry: LedgerEntry): Promise<LedgerReceipt> {
    for (let attempt = 1; ; attempt += 1) {
      const hash = await withRetries('write', this.options.logger, () => this.send(key, entry), WRITE_ATTEMPTS);
      const result = await withRetries(
        'poll',
        this.options.logger,
        () => this.server.pollTransaction(hash, { attempts: POLL_ATTEMPTS, sleepStrategy: rpc.BasicSleepStrategy }),
        WRITE_ATTEMPTS,
      );
      if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        const seq = result.returnValue ? Number(scValToNative(result.returnValue)) : Number.NaN;
        if (!Number.isFinite(seq)) throw new LedgerError(`stellar transaction ${hash} returned no sequence`);
        return { seq, txHash: hash };
      }
      // Not included before its time bound, or included and failed: nothing was recorded.
      const error = new LedgerError(`stellar transaction ${hash} did not succeed (${result.status})`);
      if (attempt >= ATTEMPTS) throw error;
      this.options.logger.warn({ err: error, attempt }, 'stellar write did not land, sending it again');
      await sleep(1000 * 2 ** attempt * (0.5 + Math.random()));
    }
  }

  /** Builds, signs and sends a write; returns its hash once the network accepted it. */
  private async send(key: Buffer, entry: LedgerEntry): Promise<string> {
    const account = await this.server.getAccount(this.writer.publicKey());
    const transaction = new TransactionBuilder(account, { fee: INCLUSION_FEE, networkPassphrase: this.passphrase })
      .addOperation(
        this.contract.call(
          'record',
          xdr.ScVal.scvBytes(key),
          xdr.ScVal.scvBytes(Buffer.from(entry.digest, 'hex')),
          xdr.ScVal.scvBytes(Buffer.from(entry.head, 'hex')),
          nativeToScVal(entry.verdict, { type: 'u32' }),
          nativeToScVal(entry.openFindings, { type: 'u32' }),
        ),
      )
      .setTimeout(TX_TIMEOUT_SECONDS)
      .build();

    let prepared;
    try {
      prepared = await this.server.prepareTransaction(transaction);
    } catch (error) {
      // Simulation errors carry the contract's panic (unknown writer, bad verdict); they are final.
      if (error instanceof Error && /HostError|Error\(Contract|Error\(Auth/.test(error.message)) {
        throw new ContractRejection(`the PR-state contract rejected the write: ${error.message.split('\n')[0]}`, { cause: error });
      }
      throw error;
    }
    prepared.sign(this.writer);
    // The hash is known before sending: if the answer to the send is lost, the network may still have
    // accepted it, so `record` follows this hash (and resends only once it expired) instead of building another.
    const hash = Buffer.from(prepared.hash()).toString('hex');
    let sent;
    try {
      sent = await this.server.sendTransaction(prepared);
    } catch (error) {
      this.options.logger.warn({ err: error, hash }, 'no answer to a stellar send, following the transaction');
      return hash;
    }
    if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') {
      throw new LedgerError(`stellar refused the transaction (${sent.status})`);
    }
    return sent.hash;
  }
}
