import { createHash, createHmac } from 'node:crypto';
import type { DashboardState } from '@/dashboard/state';
import type { PrRef } from '@/github/types';
import type { Verdict } from '@/i18n/messages';

/** What the on-chain contract keeps for one pull request. Hashes are lowercase hex. */
export interface LedgerRecord {
  seq: number;
  digest: string;
  head: string;
  verdict: number;
  openFindings: number;
}

export interface LedgerEntry {
  digest: string;
  head: string;
  verdict: number;
  openFindings: number;
}

export interface LedgerReceipt {
  seq: number;
  /** Transaction that recorded the state, when the ledger is a blockchain. */
  txHash: string | null;
}

/**
 * Tamper-proof record of the latest dashboard state per pull request. Lyzard trusts a state from a
 * comment only when its digest matches the record, so edited, replayed or copied states are dropped.
 */
export interface StateLedger {
  /** Shown on the dashboard, e.g. "testnet". */
  readonly network: string;
  read(key: Buffer): Promise<LedgerRecord | null>;
  write(key: Buffer, entry: LedgerEntry): Promise<LedgerReceipt>;
  /** Block explorer link for a transaction, if there is one. */
  txUrl(hash: string): string | null;
  /** Address of the contract holding the records (null off chain). */
  readonly contractId: string | null;
  /** Block explorer link for the contract, if there is one. */
  contractUrl(): string | null;
}

export class LedgerError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LedgerError';
  }
}

export const VERDICT_CODES: Record<Verdict, number> = { approve: 1, comment: 2, request_changes: 3 };

/**
 * 32-byte key of a pull request on the ledger: an HMAC of the repository and number, so the public
 * ledger does not reveal which repositories use Lyzard.
 */
export function ledgerKey(pr: PrRef, secret: string): Buffer {
  const id = `lyzard:pr:${pr.owner.toLowerCase()}/${pr.repo.toLowerCase()}#${pr.number}`;
  return createHmac('sha256', secret).update(id).digest();
}

/** SHA-256 of the state token exactly as it is stored in the dashboard comment. */
export function stateDigest(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

const SHA1_HEX = /^[0-9a-f]{40}$/;

export function ledgerEntryFor(state: DashboardState, token: string, headSha: string): LedgerEntry {
  const head = headSha.toLowerCase();
  return {
    digest: stateDigest(token),
    head: SHA1_HEX.test(head) ? head : '0'.repeat(40),
    verdict: state.review ? VERDICT_CODES[state.review.verdict] : 0,
    openFindings: state.review?.findings.filter((finding) => finding.status === 'open').length ?? 0,
  };
}
