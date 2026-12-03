/**
 * @totemsdk/proof-anchor — live Minima node evidence.
 *
 * Skipped unless MINIMA_RPC_URL is set. Read-only by default: tip lookup and,
 * when PROOF_ANCHOR_TX_ID is supplied, state-output verification.
 *
 * A full submit requires an operator signer module:
 *   PROOF_ANCHOR_LIVE_SUBMIT=1
 *   PROOF_ANCHOR_SIGNER_MODULE=/abs/path/signer.mjs
 *   NATIVE_ANCHOR_ADDRESS=Mx...
 *   NATIVE_ANCHOR_OWNER_ADDRESSES=Mx...,Mx...
 *   NATIVE_ANCHOR_OWNER_PUBLIC_KEY=...
 *
 * The signer module must export `createSigner()` returning
 * `{ sign(digestHex) }` from @totemsdk/tx-builder.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../_shared/init-proof-wasm.mjs';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createProof, signProof } from '../../../packages/proof/dist/index.js';
import {
  AnchorService,
  createAnchorIntent,
  createNativeNodeAnchorProvider,
  createMemoryAnchorJournal,
} from '../../../packages/proof-anchor/dist/index.js';
import { MinimaRpcProvider } from '../../../packages/chain-provider/dist/index.js';
import { createMinimaRpcClient } from '../../../packages/minima-rpc/dist/index.js';

const RPC_URL = process.env.MINIMA_RPC_URL;
const skip = RPC_URL ? false : 'MINIMA_RPC_URL is not set';

function nodeContext() {
  const url = new URL(RPC_URL);
  const client = createMinimaRpcClient({
    host: url.hostname,
    port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
    ssl: url.protocol === 'https:',
    username: process.env.MINIMA_RPC_USER,
    password: process.env.MINIMA_RPC_PASSWORD,
  });
  return { client, provider: new MinimaRpcProvider(client) };
}

const SEED = new Uint8Array(32).fill(21);
const signed = signProof(
  createProof({
    kind: 'attestation',
    subject: { id: 'device:live-node-evidence', kind: 'device' },
    issuer: 'issuer:live-node-evidence',
    issuedAt: 1_700_000_000_000,
  }),
  SEED,
  0,
);

test('live node returns a chain tip', { skip }, async () => {
  const { provider } = nodeContext();
  const tip = await provider.getTip();
  assert.equal(Number.isInteger(tip.block), true);
  assert.equal(typeof tip.hash, 'string');
});

test('live transaction carries the proof-anchor state commitment', { skip }, async () => {
  const txId = process.env.PROOF_ANCHOR_TX_ID;
  if (!txId) {
    console.log('# PROOF_ANCHOR_TX_ID not set; transaction evidence skipped');
    return;
  }
  const { provider } = nodeContext();
  const tx = await provider.getTransaction(txId);
  assert.ok(tx, `transaction ${txId} not found`);
  const port = Number(process.env.NATIVE_ANCHOR_PORT ?? 0);
  const commitment = process.env.PROOF_ANCHOR_COMMITMENT;
  const match = tx.outputs.find((output) =>
    (output.state ?? []).some(
      (entry) => Number(entry.port) === port && (!commitment || String(entry.value).toLowerCase() === commitment.toLowerCase()),
    ),
  );
  assert.ok(match, `no output carries state port ${port}`);
});

test('live submit and confirm through the native provider', { skip }, async () => {
  if (process.env.PROOF_ANCHOR_LIVE_SUBMIT !== '1') {
    console.log('# PROOF_ANCHOR_LIVE_SUBMIT is not 1; submit evidence skipped');
    return;
  }
  const modulePath = process.env.PROOF_ANCHOR_SIGNER_MODULE;
  const address = process.env.NATIVE_ANCHOR_ADDRESS;
  const ownerAddresses = (process.env.NATIVE_ANCHOR_OWNER_ADDRESSES ?? '').split(',').filter(Boolean);
  const ownerPublicKey = process.env.NATIVE_ANCHOR_OWNER_PUBLIC_KEY;
  assert.ok(modulePath, 'PROOF_ANCHOR_SIGNER_MODULE is required for live submit');
  assert.ok(address, 'NATIVE_ANCHOR_ADDRESS is required for live submit');
  assert.ok(ownerAddresses.length > 0, 'NATIVE_ANCHOR_OWNER_ADDRESSES is required for live submit');
  assert.ok(ownerPublicKey, 'NATIVE_ANCHOR_OWNER_PUBLIC_KEY is required for live submit');

  const { provider: chain } = nodeContext();
  const mod = await import(pathToFileURL(modulePath).href);
  const signer = await (mod.createSigner ?? mod.default)();
  assert.equal(typeof signer?.sign, 'function', 'signer module must return { sign(digestHex) }');

  const provider = createNativeNodeAnchorProvider({
    provider: chain,
    ownerAddresses,
    ownerPublicKey,
    signer,
    anchorAddress: address,
    amount: process.env.NATIVE_ANCHOR_AMOUNT ?? '0.001',
    explorerUrl: process.env.MINIMA_EXPLORER_URL,
  });
  const journal = createMemoryAnchorJournal();
  const service = new AnchorService({
    provider,
    journal,
    finality: {
      minConfirmations: Number(process.env.PROOF_ANCHOR_MIN_CONFIRMATIONS ?? 1),
      timeoutMs: 120_000,
      reorgWindowBlocks: 20,
    },
  });
  const intent = createAnchorIntent(signed, provider.id);
  const serviceRecord = await service.create(signed);
  assert.equal(serviceRecord.commitment, intent.commitment);
  const submitted = await service.submit(serviceRecord.anchorId);
  assert.equal(submitted.status, 'submitted');
  assert.ok(submitted.txId);
  console.log(`# submitted anchor ${submitted.anchorId} tx ${submitted.txId}`);

  const deadline = Date.now() + 120_000;
  let confirmed = submitted;
  while (Date.now() < deadline) {
    confirmed = await service.check(submitted.anchorId);
    if (confirmed.status === 'confirmed') break;
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
  assert.equal(confirmed.status, 'confirmed', `anchor did not confirm: ${JSON.stringify(confirmed)}`);
  assert.ok((await service.verify(submitted.anchorId)).valid);
  console.log(`# confirmed anchor tx ${confirmed.txId} block ${confirmed.block}`);
});
