/**
 * Round-trips a record through the deployed PR-state contract with the settings in `.env`:
 *   npm run ledger:check
 * Writes under a throwaway key (it costs two transaction fees), reads it back and checks it matches.
 * On testnet it also checks that an account other than the writer cannot record.
 */
import { randomBytes } from 'node:crypto';
import { Keypair, rpc } from '@stellar/stellar-sdk';
import { loadDotEnv } from '@/config/env';
import { createLogger } from '@/core/logger';
import { DEFAULT_RPC_URLS, StellarStateLedger, type StellarNetwork } from '@/ledger/stellar';
import { stateDigest } from '@/ledger/types';

loadDotEnv();
const network = (process.env.STELLAR_NETWORK ?? 'testnet') as StellarNetwork;
const rpcUrl = process.env.STELLAR_RPC_URL || DEFAULT_RPC_URLS[network];
const contractId = process.env.STELLAR_CONTRACT_ID;
const writerSecret = process.env.STELLAR_WRITER_SECRET;
if (!rpcUrl || !contractId || !writerSecret) {
  console.error('ledger:check: set STELLAR_CONTRACT_ID and STELLAR_WRITER_SECRET (run `npm run ledger:deploy`)');
  process.exit(1);
}

const ledger = new StellarStateLedger({ network, rpcUrl, contractId, writerSecret, logger: createLogger('warn') });
const key = randomBytes(32);
const entry = { digest: stateDigest(`ledger-check ${new Date().toISOString()}`), head: 'ab'.repeat(20), verdict: 2, openFindings: 1 };

console.log(`Contract ${contractId} on ${network}, writer ${ledger.writerAddress}`);
await ledger.verifyWriter();
console.log('OK: the configured key is the contract writer');
const before = await ledger.read(key);
if (before !== null) throw new Error('a fresh key already has a record');

let started = Date.now();
const first = await ledger.write(key, entry);
console.log(`write #${first.seq} in ${Date.now() - started} ms  ${ledger.txUrl(first.txHash!)}`);
started = Date.now();
const second = await ledger.write(key, { ...entry, verdict: 3 });
console.log(`write #${second.seq} in ${Date.now() - started} ms  ${ledger.txUrl(second.txHash!)}`);

started = Date.now();
const record = await ledger.read(key);
console.log(`read in ${Date.now() - started} ms`);
const ok =
  first.seq === 1 &&
  second.seq === 2 &&
  record?.seq === 2 &&
  record.digest === entry.digest &&
  record.head === entry.head &&
  record.verdict === 3 &&
  record.openFindings === 1;
console.log(ok ? 'OK: the contract stored and returned the record' : `MISMATCH: ${JSON.stringify(record)}`);

let rejected = true;
if (network === 'testnet') {
  const intruder = Keypair.random();
  await new rpc.Server(rpcUrl).fundAddress(intruder.publicKey());
  const impostor = new StellarStateLedger({
    network,
    rpcUrl,
    contractId,
    writerSecret: intruder.secret(),
    logger: createLogger('silent'),
  });
  try {
    await impostor.write(key, { ...entry, verdict: 1 });
    rejected = false;
    console.log('FAIL: an account that is not the writer could record');
  } catch (error) {
    console.log(`OK: a foreign account was rejected (${(error as Error).message.split('\n')[0]!.slice(0, 120)})`);
  }
  const after = await ledger.read(key);
  if (after?.seq !== 2) rejected = false;
}
process.exit(ok && rejected ? 0 : 1);
