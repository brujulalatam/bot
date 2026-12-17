/**
 * Deploys the PR-state contract (contracts/pr-state) and writes its settings to `.env`:
 *   npm run contract:build
 *   npm run ledger:deploy                                  # testnet, accounts funded by friendbot
 *   npm run ledger:deploy -- --network mainnet --admin G…  # needs STELLAR_DEPLOYER_SECRET and STELLAR_RPC_URL
 *   STELLAR_DEPLOYER_SECRET=S… npm run ledger:deploy -- --writer deployer  # one wallet deploys, administers and writes
 *   … --save-to .env.mainnet   # save the settings there instead of .env (Lyzard keeps its current ledger)
 *
 * Creates a fresh writer account for the bot (its secret goes to `.env` as STELLAR_WRITER_SECRET),
 * unless `--writer deployer` makes the deploying account the writer too. On testnet the deployer is
 * STELLAR_DEPLOYER_SECRET when set, otherwise a new account funded by friendbot whose secret goes to
 * `stellar-admin.key`. The admin is `--admin`, or the deployer. Secrets are never printed.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  Address,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  type xdr,
} from '@stellar/stellar-sdk';
import { loadDotEnv } from '@/config/env';
import { upsertEnvContent } from '@/config/env-file';
import { DEFAULT_RPC_URLS, STELLAR_PASSPHRASES, type StellarNetwork } from '@/ledger/stellar';

const WASM_PATH = 'contracts/pr-state/target/wasm32v1-none/release/lyzard_pr_state.wasm';
const ADMIN_KEY_PATH = 'stellar-admin.key';

loadDotEnv();
const { values } = parseArgs({
  options: {
    network: { type: 'string' },
    admin: { type: 'string' },
    wasm: { type: 'string', default: WASM_PATH },
    'writer-xlm': { type: 'string', default: '5' },
    writer: { type: 'string' },
    'save-to': { type: 'string', default: '.env' },
  },
});

function fail(message: string): never {
  console.error(`ledger:deploy: ${message}`);
  process.exit(1);
}

const network = (values.network ?? process.env.STELLAR_NETWORK ?? 'testnet') as StellarNetwork;
if (network !== 'testnet' && network !== 'mainnet') fail(`unknown network "${network}" (testnet or mainnet)`);
const rpcUrl = process.env.STELLAR_RPC_URL || DEFAULT_RPC_URLS[network];
if (!rpcUrl) fail(`set STELLAR_RPC_URL to an RPC endpoint for ${network}`);
if (!existsSync(values.wasm)) fail(`${values.wasm} not found; run \`npm run contract:build\` first`);

const server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });
const passphrase = STELLAR_PASSPHRASES[network];

async function submit(source: Keypair, operation: xdr.Operation, label: string): Promise<rpc.Api.GetSuccessfulTransactionResponse> {
  const account = await server.getAccount(source.publicKey());
  const transaction = new TransactionBuilder(account, { fee: '10000', networkPassphrase: passphrase })
    .addOperation(operation)
    .setTimeout(120)
    .build();
  const prepared = await server.prepareTransaction(transaction);
  prepared.sign(source);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') fail(`${label}: Stellar refused the transaction (${sent.status})`);
  const result = await server.pollTransaction(sent.hash, { attempts: 60, sleepStrategy: rpc.BasicSleepStrategy });
  if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) fail(`${label}: transaction ${sent.hash} ${result.status}`);
  console.log(`  ${label}: ${sent.hash}`);
  return result;
}

/** A classic transaction (no Soroban resources), e.g. creating the writer account on mainnet. */
async function submitClassic(source: Keypair, operation: xdr.Operation, label: string): Promise<void> {
  const account = await server.getAccount(source.publicKey());
  const transaction = new TransactionBuilder(account, { fee: '10000', networkPassphrase: passphrase })
    .addOperation(operation)
    .setTimeout(120)
    .build();
  transaction.sign(source);
  const sent = await server.sendTransaction(transaction);
  if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') fail(`${label}: Stellar refused the transaction (${sent.status})`);
  const result = await server.pollTransaction(sent.hash, { attempts: 60, sleepStrategy: rpc.BasicSleepStrategy });
  if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) fail(`${label}: transaction ${sent.hash} ${result.status}`);
  console.log(`  ${label}: ${sent.hash}`);
}

if (values.writer !== undefined && values.writer !== 'deployer') fail('--writer only accepts "deployer"');
const writerIsDeployer = values.writer === 'deployer';
const deployerSecret = process.env.STELLAR_DEPLOYER_SECRET;
if (deployerSecret && !StrKey.isValidEd25519SecretSeed(deployerSecret)) fail('STELLAR_DEPLOYER_SECRET is not an S… secret');
let deployer: Keypair;
let admin: string;
/** Whether the deployer was made here, so its secret must be saved for the admin. */
let generatedDeployer = false;

if (network === 'testnet') {
  if (deployerSecret) {
    deployer = Keypair.fromSecret(deployerSecret);
  } else {
    deployer = Keypair.random();
    generatedDeployer = true;
    console.log('Funding a new deployer on testnet (friendbot)…');
    await server.fundAddress(deployer.publicKey());
  }
  admin = values.admin ?? deployer.publicKey();
} else {
  if (!deployerSecret) fail('set STELLAR_DEPLOYER_SECRET to a funded mainnet account');
  deployer = Keypair.fromSecret(deployerSecret);
  admin = values.admin ?? (writerIsDeployer ? deployer.publicKey() : '');
  if (!StrKey.isValidEd25519PublicKey(admin)) fail('pass --admin G… (an account you control) on mainnet');
}

const writer = writerIsDeployer ? deployer : Keypair.random();
if (!writerIsDeployer) {
  if (network === 'testnet') {
    console.log('Funding the writer on testnet (friendbot)…');
    await server.fundAddress(writer.publicKey());
  } else {
    console.log(`Creating the writer account with ${values['writer-xlm']} XLM…`);
    await submitClassic(
      deployer,
      Operation.createAccount({ destination: writer.publicKey(), startingBalance: values['writer-xlm'] }),
      'create writer',
    );
  }
}
if (!StrKey.isValidEd25519PublicKey(admin)) fail(`--admin ${admin} is not a G… address`);

const wasm = readFileSync(values.wasm);
const wasmHash = createHash('sha256').update(wasm).digest();
console.log(`Uploading ${values.wasm} (${wasm.length} bytes, hash ${wasmHash.toString('hex')})…`);
await submit(deployer, Operation.uploadContractWasm({ wasm }), 'upload');

console.log('Creating the contract…');
const created = await submit(
  deployer,
  Operation.createCustomContract({
    address: new Address(deployer.publicKey()),
    wasmHash,
    salt: randomBytes(32),
    constructorArgs: [nativeToScVal(admin, { type: 'address' }), nativeToScVal(writer.publicKey(), { type: 'address' })],
  }),
  'create',
);
const contractId = created.returnValue ? String(scValToNative(created.returnValue)) : '';
if (!StrKey.isValidContract(contractId)) fail('the create transaction did not return a contract id');

const envPath = values['save-to'];
const current = existsSync(envPath) ? readFileSync(envPath, 'utf8') : envPath === '.env' ? readFileSync('.env.example', 'utf8') : '';
writeFileSync(
  envPath,
  upsertEnvContent(current, {
    LYZARD_LEDGER: 'stellar',
    STELLAR_NETWORK: network,
    ...(process.env.STELLAR_RPC_URL ? { STELLAR_RPC_URL: process.env.STELLAR_RPC_URL } : {}),
    STELLAR_CONTRACT_ID: contractId,
    STELLAR_WRITER_SECRET: writer.secret(),
  }),
  { mode: 0o600 },
);
if (generatedDeployer && admin === deployer.publicKey()) {
  writeFileSync(ADMIN_KEY_PATH, `${deployer.secret()}\n`, { mode: 0o600 });
}

const explorer = network === 'mainnet' ? 'public' : 'testnet';
console.log(`
Deployed the Lyzard PR-state contract on Stellar ${network}.
  contract  ${contractId}
            https://stellar.expert/explorer/${explorer}/contract/${contractId}
  admin     ${admin}${generatedDeployer && admin === deployer.publicKey() ? `  (secret in ${ADMIN_KEY_PATH})` : ''}
  writer    ${writer.publicKey()}  (secret in ${envPath} as STELLAR_WRITER_SECRET${writerIsDeployer ? '; it is the deployer' : ''})

Saved LYZARD_LEDGER, STELLAR_NETWORK, STELLAR_CONTRACT_ID and STELLAR_WRITER_SECRET to ${envPath}.
Check it with: npm run ledger:check${envPath === '.env' ? '' : ` (after moving those settings into .env)`}`);
