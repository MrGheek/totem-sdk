/**
 * @totemsdk/proof-anchor — offline qualification vectors.
 *
 * These prove lifecycle, durability and failure semantics without a chain.
 * They do NOT satisfy the F1 live-node/testnet evidence gates.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../_shared/init-proof-wasm.mjs';
import { createProof, signProof } from '../../../packages/proof/dist/index.js';
import {
  AnchorService,
  createAnchorBatch,
  createDurableAnchorJournal,
  verifyAnchorBatchInclusion,
} from '../../../packages/proof-anchor/dist/index.js';
import { MemoryStore } from '../../../packages/storage/dist/index.js';

const SEED = new Uint8Array(32).fill(13);

function makeProof(tag = 'one') {
  return signProof(
    createProof({
      kind: 'attestation',
      subject: { id: `device:qualification:${tag}`, kind: 'device' },
      issuer: 'issuer:qualification',
      issuedAt: 1_700_000_000_000,
    }),
    SEED,
    tag === 'one' ? 0 : 1,
  );
}

class FakeNode {
  id = 'qualification-node';
  capabilities = { submit: true, check: true, verify: true, batch: false, native: false };
  submits = 0;
  throwOnSubmit = false;
  confirmAtDepth = 3;
  disappear = false;

  async submit(intent) {
    this.submits += 1;
    if (this.throwOnSubmit) throw new Error('socket hang up after write');
    return { txId: `tx-${intent.anchorId.slice(0, 8)}`, submittedAt: 2_000 };
  }

  async check(record) {
    if (this.disappear) return { status: 'reorged', txId: record.txId, confirmations: 0 };
    return { status: 'confirmed', txId: record.txId, block: 10, confirmations: this.confirmAtDepth };
  }

  async verify(record) {
    return {
      valid: record.status === 'confirmed',
      status: record.status,
      provider: this.id,
      commitmentMatches: true,
      txId: record.txId,
    };
  }

  async checkIntent(intent) {
    return { status: 'confirmed', txId: `tx-${intent.anchorId.slice(0, 8)}`, confirmations: 3 };
  }
}

function makeJournal() {
  return createDurableAnchorJournal(new MemoryStore(), { requireAckMode: 'volatile' });
}

test('lifecycle: draft -> submitted -> confirmed is durable and counted', async () => {
  const journal = makeJournal();
  const provider = new FakeNode();
  const service = new AnchorService({ provider, journal, now: () => 1_000 });
  const record = await service.create(makeProof());

  assert.equal(record.status, 'draft');
  assert.equal((await service.submit(record.anchorId)).status, 'submitted');
  assert.equal((await service.check(record.anchorId)).status, 'confirmed');

  const reloaded = await journalsRecord(journal, record.anchorId);
  assert.equal(reloaded.status, 'confirmed');
  assert.match(reloaded.txId, /^tx-/);

  const metrics = await service.metrics({ now: 10_000 });
  assert.equal(metrics.counts.confirmed, 1);
  assert.equal(metrics.pending, 0);
  assert.equal(metrics.providerErrors['qualification-node'], undefined);
});

test('crash before tx recorded becomes ambiguous and reconciles once', async () => {
  const journal = makeJournal();
  const provider = new FakeNode();
  const service = new AnchorService({ provider, journal, now: () => 1_000 });
  const record = await service.create(makeProof('crash'));

  // A worker claimed the submission, then died before saving the tx id.
  await journal.claimSubmission(record.anchorId, 'worker-a', 30_000, 1_100);
  const report = await journal.recover(100_000);
  assert.equal(report.ambiguous, 1);

  const ambiguous = await journalsRecord(journal, record.anchorId);
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal((await service.reconcile(record.anchorId)).status, 'confirmed');
  assert.equal(provider.submits, 0);
});

test('provider outage is ambiguous, not a duplicate submit', async () => {
  const journal = makeJournal();
  const provider = new FakeNode();
  const service = new AnchorService({ provider, journal, now: () => 1_000 });
  const record = await service.create(makeProof('outage'));

  provider.throwOnSubmit = true;
  const ambiguous = await service.submit(record.anchorId);
  assert.equal(ambiguous.status, 'ambiguous');
  await assert.rejects(service.submit(record.anchorId), /ambiguous/);
  assert.equal(provider.submits, 1);

  provider.throwOnSubmit = false;
  assert.equal((await service.reconcile(record.anchorId)).status, 'confirmed');
  assert.equal(provider.submits, 1);
});

test('reorg is explicit and never downgrades silently', async () => {
  const journal = makeJournal();
  const provider = new FakeNode();
  const service = new AnchorService({ provider, journal, now: () => 1_000 });
  const record = await service.create(makeProof('reorg'));
  await service.submit(record.anchorId);
  await service.check(record.anchorId);

  provider.disappear = true;
  assert.equal((await service.check(record.anchorId)).status, 'reorged');
});

test('batch root commits every member with an inclusion path', async () => {
  const journal = makeJournal();
  const provider = new FakeNode();
  const service = new AnchorService({ provider, journal, now: () => 1_000 });
  const proofs = [makeProof('batch-a'), makeProof('batch-b'), makeProof('batch-c')];
  const batch = createAnchorBatch(proofs, provider.id);
  for (const proof of proofs) assert.equal(verifyAnchorBatchInclusion(batch, proof.proofId), true);

  const { record } = await service.createBatch(proofs);
  assert.equal(record.leafCount, 3);
  assert.equal((await service.submit(record.anchorId)).status, 'submitted');
  assert.equal(provider.submits, 1);
});

test('corrupt records fail closed instead of reporting not found', async () => {
  const store = new MemoryStore();
  const journal = createDurableAnchorJournal(store, { requireAckMode: 'volatile' });
  const service = new AnchorService({ provider: new FakeNode(), journal });
  const record = await service.create(makeProof('corrupt'));
  const key = [...(await store.keys())].find((entry) => entry.endsWith(`record:${record.anchorId}`));
  await store.set(key, { anchorId: record.anchorId, status: 'draft' });
  await assert.rejects(journal.getRecord(record.anchorId), /incomplete/);
});

async function journalsRecord(journal, anchorId) {
  const record = await journal.getRecord(anchorId);
  assert.ok(record, `record ${anchorId} should exist`);
  return record;
}
