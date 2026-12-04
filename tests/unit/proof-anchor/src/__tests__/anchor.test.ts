/**
 * @totemsdk/proof-anchor — P0 lifecycle contracts.
 */

import { createProof, createAnchorCommitment, signProof } from '@totemsdk/proof';
import {
  AnchorService,
  createAnchorIntent,
  createIntegritasAnchorProvider,
  createNativeNodeAnchorProvider,
  createAnchorBatch,
  createAnchorBatchIntent,
  verifyAnchorBatchInclusion,
  createDurableAnchorJournal,
  createMemoryAnchorJournal,
  type AnchorCheck,
  type AnchorProvider,
  type AnchorRecord,
  type AnchorSubmission,
  type AnchorVerification,
} from '@totemsdk/proof-anchor';
import { MemoryStore } from '@totemsdk/storage';

function seed(byte: number): Uint8Array {
  const value = new Uint8Array(32);
  value[0] = byte;
  return value;
}

const SIGNED = signProof(
  createProof({
    kind: 'attestation',
    subject: { id: 'totem:subject:proof-anchor-test', kind: 'device' },
    issuer: 'MxIssuer',
    issuedAt: 1_000,
  }),
  seed(1),
  0,
);

class FakeProvider implements AnchorProvider {
  readonly id: string;
  readonly capabilities = {
    submit: true,
    check: true,
    verify: true,
    batch: false,
    native: false,
  };
  submitCalls = 0;
  checkIntentCalls = 0;
  checkState: AnchorCheck['status'] = 'confirmed';
  submitError?: string;
  submitDelayMs = 0;

  constructor(id = 'fake') {
    this.id = id;
  }

  async submit(_intent: unknown): Promise<AnchorSubmission> {
    this.submitCalls += 1;
    if (this.submitDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.submitDelayMs));
    }
    if (this.submitError) throw new Error(this.submitError);
    return { txId: `tx-${this.id}-1`, submittedAt: 2_000 };
  }

  async check(_record: AnchorRecord): Promise<AnchorCheck> {
    if (this.checkState === 'pending') return { status: 'pending', confirmations: 1 };
    if (this.checkState === 'reorged') return { status: 'reorged', confirmations: 0 };
    if (this.checkState === 'failed') return { status: 'failed', error: { code: 'FAILED', message: 'failed' } };
    return { status: 'confirmed', txId: `tx-${this.id}-1`, block: 10, confirmations: 3, confirmedAt: 3_000 };
  }

  async checkIntent(_intent: unknown): Promise<AnchorCheck | null> {
    this.checkIntentCalls += 1;
    return this.check({ status: 'submitting' } as AnchorRecord);
  }

  async verify(record: AnchorRecord): Promise<AnchorVerification> {
    return {
      valid: record.status === 'confirmed',
      status: record.status,
      provider: this.id,
      commitmentMatches: true,
      ...(record.txId ? { txId: record.txId } : {}),
    };
  }
}

describe('proof-anchor intent', () => {
  it('is deterministic for the same proof/provider/chain/port', () => {
    const a = createAnchorIntent(SIGNED, 'fake', { chainId: 'minima', port: 0 });
    const b = createAnchorIntent(SIGNED, 'fake', { chainId: 'minima', port: 0 });
    expect(a.anchorId).toBe(b.anchorId);
    expect(a.idempotencyKey).toBe(b.idempotencyKey);
    expect(a.commitment).toBe(createAnchorCommitment(SIGNED));
  });

  it('separates providers and chains', () => {
    const a = createAnchorIntent(SIGNED, 'fake', { chainId: 'minima' });
    const b = createAnchorIntent(SIGNED, 'other', { chainId: 'minima' });
    const c = createAnchorIntent(SIGNED, 'fake', { chainId: 'totemchain' });
    expect(a.anchorId).not.toBe(b.anchorId);
    expect(a.anchorId).not.toBe(c.anchorId);
  });

  it('rejects an out-of-range state port', () => {
    expect(() => createAnchorIntent(SIGNED, 'fake', { port: 256 })).toThrow(/0\.\.255/);
  });
});

describe('AnchorService lifecycle', () => {
  it('creates one record per idempotency key', async () => {
    const journal = createMemoryAnchorJournal();
    const service = new AnchorService({ provider: new FakeProvider(), journal });
    const first = await service.create(SIGNED);
    const second = await service.create(SIGNED);
    expect(second.anchorId).toBe(first.anchorId);
    expect(await journal.listByStatus('draft')).toHaveLength(1);
  });

  it('creates separate records for different providers', async () => {
    const journal = createMemoryAnchorJournal();
    const one = new AnchorService({ provider: new FakeProvider('one'), journal });
    const two = new AnchorService({ provider: new FakeProvider('two'), journal });
    const a = await one.create(SIGNED);
    const b = await two.create(SIGNED);
    expect(a.anchorId).not.toBe(b.anchorId);
    expect(await journal.getByIdempotencyKey(a.idempotencyKey)).not.toBeNull();
    expect(await journal.getByIdempotencyKey(b.idempotencyKey)).not.toBeNull();
  });

  it('submits once, then confirms; a later pending check does not downgrade', async () => {
    const journal = createMemoryAnchorJournal();
    const provider = new FakeProvider();
    const service = new AnchorService({ provider, journal });
    const draft = await service.create(SIGNED);
    const submitted = await service.submit(draft.anchorId);
    expect(submitted.status).toBe('submitted');
    expect(submitted.txId).toBe('tx-fake-1');
    expect(provider.submitCalls).toBe(1);

    await service.submit(draft.anchorId);
    expect(provider.submitCalls).toBe(1);

    const confirmed = await service.check(draft.anchorId);
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.confirmations).toBe(3);

    provider.checkState = 'pending';
    const stillConfirmed = await service.check(draft.anchorId);
    expect(stillConfirmed.status).toBe('confirmed');

    provider.checkState = 'reorged';
    const reorged = await service.check(draft.anchorId);
    expect(reorged.status).toBe('reorged');
  });

  it('rejects a tampered proof before creating an anchor', async () => {
    const journal = createMemoryAnchorJournal();
    const service = new AnchorService({ provider: new FakeProvider(), journal });
    const tampered = { ...SIGNED, subject: { ...SIGNED.subject, id: 'tampered' } };
    await expect(service.create(tampered)).rejects.toThrow(/invalid proof/);
  });
});

describe('memory journal leases', () => {
  it('leases a record until released or expired', async () => {
    const journal = createMemoryAnchorJournal();
    const service = new AnchorService({ provider: new FakeProvider(), journal });
    const record = await service.create(SIGNED);

    const first = await journal.claimNext('worker-a', 1_000, 100);
    expect(first?.anchorId).toBe(record.anchorId);
    expect(await journal.claimNext('worker-b', 1_000, 100)).toBeNull();
    await journal.release(record.anchorId);
    expect((await journal.claimNext('worker-b', 1_000, 100))?.anchorId).toBe(record.anchorId);
  });
});


describe('durable anchor journal', () => {
  it('persists records and idempotency across a journal restart', async () => {
    const store = new MemoryStore();
    const first = createDurableAnchorJournal(store, { requireAckMode: 'volatile' });
    const service = new AnchorService({ provider: new FakeProvider(), journal: first });
    const draft = await service.create(SIGNED);
    const submitted = await service.submit(draft.anchorId);
    expect(submitted.status).toBe('submitted');

    const restarted = createDurableAnchorJournal(store, { requireAckMode: 'volatile' });
    const recovered = await restarted.getRecord(draft.anchorId);
    expect(recovered?.txId).toBe('tx-fake-1');
    expect((await restarted.getByIdempotencyKey(draft.idempotencyKey))?.anchorId).toBe(draft.anchorId);

    const second = new AnchorService({ provider: new FakeProvider(), journal: restarted });
    const again = await second.create(SIGNED);
    expect(again.anchorId).toBe(draft.anchorId);
  });

  it('keeps status indexes and leases consistent', async () => {
    const store = new MemoryStore();
    const journal = createDurableAnchorJournal(store, { requireAckMode: 'volatile' });
    const service = new AnchorService({ provider: new FakeProvider(), journal });
    const record = await service.create(SIGNED);
    expect(await journal.listByStatus('draft')).toHaveLength(1);

    const claimed = await journal.claimNext('worker-a', 1_000, 100);
    expect(claimed?.anchorId).toBe(record.anchorId);
    expect(await journal.claimNext('worker-b', 1_000, 100)).toBeNull();
    await journal.release(record.anchorId);
    expect((await journal.claimNext('worker-b', 1_000, 100))?.anchorId).toBe(record.anchorId);

    await service.submit(record.anchorId);
    expect(await journal.listByStatus('draft')).toHaveLength(0);
    expect(await journal.listByStatus('submitted')).toHaveLength(1);
  });

  it('refuses corrupted records instead of returning not-found', async () => {
    const store = new MemoryStore();
    const journal = createDurableAnchorJournal(store, { requireAckMode: 'volatile' });
    const service = new AnchorService({ provider: new FakeProvider(), journal });
    const record = await service.create(SIGNED);
    const key = [...(await store.keys())].find((entry) => entry.endsWith(`record:${record.anchorId}`))!;
    await store.set(key, { anchorId: record.anchorId });
    await expect(journal.getRecord(record.anchorId)).rejects.toThrow(/malformed|incomplete/);
  });

  it('repairs indexes and expires stale leases', async () => {
    const store = new MemoryStore();
    const journal = createDurableAnchorJournal(store, { requireAckMode: 'volatile' });
    const service = new AnchorService({ provider: new FakeProvider(), journal });
    const record = await service.create(SIGNED);
    const idem = [...(await store.keys())].find((key) => key.includes('by-idem:'))!;
    await store.remove(idem);
    await store.set([...await store.keys()].find((key) => key.endsWith(`lease:${record.anchorId}`)) ?? `totem_proof_anchor:v1:lease:${record.anchorId}`, 10);
    const report = await journal.recover(100);
    expect(report.repairedIndexes).toBeGreaterThanOrEqual(1);
    expect(report.expiredLeases).toBeGreaterThanOrEqual(1);
    expect((await journal.getByIdempotencyKey(record.idempotencyKey))?.anchorId).toBe(record.anchorId);
  });
});


describe('exactly-once submission outbox', () => {
  it('allows only one concurrent submit to reach the provider', async () => {
    const journal = createMemoryAnchorJournal();
    const provider = new FakeProvider();
    provider.submitDelayMs = 20;
    const service = new AnchorService({ provider, journal });
    const draft = await service.create(SIGNED);

    const first = service.submit(draft.anchorId);
    const second = service.submit(draft.anchorId);
    const results = await Promise.allSettled([first, second]);
    expect(results.some((result) => result.status === 'fulfilled')).toBe(true);
    expect(provider.submitCalls).toBe(1);
    expect((await journal.getRecord(draft.anchorId))?.status).toBe('submitted');
  });

  it('turns an unknown provider outcome into ambiguous, not a retry', async () => {
    const journal = createMemoryAnchorJournal();
    const provider = new FakeProvider();
    provider.submitError = 'timeout after request was sent';
    const service = new AnchorService({ provider, journal });
    const draft = await service.create(SIGNED);

    const ambiguous = await service.submit(draft.anchorId);
    expect(ambiguous.status).toBe('ambiguous');
    expect(ambiguous.error?.code).toBe('AMBIGUOUS_SUBMIT');
    await expect(service.submit(draft.anchorId)).rejects.toThrow(/ambiguous/);
    expect(provider.submitCalls).toBe(1);

    provider.submitError = undefined;
    const resolved = await service.reconcile(draft.anchorId);
    expect(resolved.status).toBe('confirmed');
    expect(provider.checkIntentCalls).toBe(1);
    expect(provider.submitCalls).toBe(1);
  });

  it('recover() escalates an expired submitting lease to ambiguous', async () => {
    const store = new MemoryStore();
    const journal = createDurableAnchorJournal(store, { requireAckMode: 'volatile' });
    const provider = new FakeProvider();
    const service = new AnchorService({ provider, journal });
    const draft = await service.create(SIGNED);
    const current = await journal.getRecord(draft.anchorId);
    await journal.saveRecord({
      ...current!,
      status: 'submitting',
      submissionWorker: 'crashed-worker',
      submissionLeaseUntil: 1,
      attempts: 1,
    });

    const report = await journal.recover(100);
    expect(report.ambiguous).toBe(1);
    expect((await journal.getRecord(draft.anchorId))?.status).toBe('ambiguous');
    await expect(service.submit(draft.anchorId)).rejects.toThrow(/ambiguous/);

    const resolved = await service.reconcile(draft.anchorId);
    expect(resolved.status).toBe('confirmed');
  });
});


describe('Integritas anchor adapter', () => {
  const proofProvider = {
    capabilities: ['hash:stamp', 'hash:check', 'hash:verify'],
    stampHash: async () => ({ ok: true, data: { txId: 'tx-integritas-1' } }),
    checkHash: async () => ({ ok: true, data: { txId: 'tx-integritas-1' } }),
    verifyHash: async () => ({ valid: true, data: { txId: 'tx-integritas-1', timestamp: 4_000 } }),
  };

  it('maps stampHash to an anchor submission', async () => {
    const provider = createIntegritasAnchorProvider({ provider: proofProvider as never, explorerUrl: 'https://explorer/tx/{txId}' });
    const intent = createAnchorIntent(SIGNED, 'integritas');
    const submission = await provider.submit(intent);
    expect(submission.txId).toBe('tx-integritas-1');
    expect(submission.explorerUrl).toContain('tx-integritas-1');
    expect(submission.anchorRef?.hash).toBe(intent.commitment);
  });

  it('maps verifyHash to confirmation and verification', async () => {
    const provider = createIntegritasAnchorProvider({ provider: proofProvider as never });
    const intent = createAnchorIntent(SIGNED, 'integritas');
    const record: AnchorRecord = {
      anchorId: intent.anchorId,
      proofId: intent.proofId,
      commitment: intent.commitment,
      provider: 'integritas',
      chainId: intent.chainId,
      port: intent.port,
      idempotencyKey: intent.idempotencyKey,
      status: 'submitted',
      createdAt: 1_000,
      attempts: 1,
      txId: 'tx-integritas-1',
    };
    const check = await provider.check(record);
    expect(check.status).toBe('confirmed');
    expect(check.txId).toBe('tx-integritas-1');

    const verified = await provider.verify({ ...record, status: 'confirmed' });
    expect(verified.valid).toBe(true);
    expect(verified.commitmentMatches).toBe(true);
  });

  it('resolves an ambiguous intent through checkHash', async () => {
    const provider = createIntegritasAnchorProvider({ provider: proofProvider as never });
    const intent = createAnchorIntent(SIGNED, 'integritas');
    const check = await provider.checkIntent?.(intent);
    expect(check?.txId).toBe('tx-integritas-1');
  });
});


describe('native node anchor adapter', () => {
  const chain = {
    getCoins: async () => [],
    getTip: async () => ({ block: 12, hash: 'tip' }),
    getTransaction: async (txId: string) => ({
      txpowid: txId,
      block: 10,
      inputs: [],
      outputs: [
        {
          address: 'MxAnchor',
          amount: '0.001',
          state: [{ port: 0, value: createAnchorCommitment(SIGNED), type: 'hex' }],
        },
      ],
    }),
    submitTransaction: async () => ({ success: true, txpowid: 'tx-native-1' }),
  };
  const provider = createNativeNodeAnchorProvider({
    provider: chain as never,
    ownerAddresses: ['MxOwner'],
    ownerPublicKey: '0x' + '11'.repeat(32),
    signer: { sign: async () => ({ wotsData: { proofs: [] } as never }) },
  });

  const intent = createAnchorIntent(SIGNED, 'minima-node');
  const base: AnchorRecord = {
    anchorId: intent.anchorId,
    proofId: intent.proofId,
    commitment: intent.commitment,
    provider: 'minima-node',
    chainId: intent.chainId,
    port: intent.port,
    idempotencyKey: intent.idempotencyKey,
    status: 'submitted',
    createdAt: 1_000,
    attempts: 1,
    txId: 'tx-native-1',
  };

  it('confirms only at the configured depth', async () => {
    const check = await provider.check(base);
    expect(check.status).toBe('confirmed');
    expect(check.confirmations).toBe(3);
    const early = await provider.check(base, { minConfirmations: 4, timeoutMs: 1_000, reorgWindowBlocks: 20 });
    expect(early.status).toBe('pending');
  });

  it('verifies the commitment in the transaction state output', async () => {
    const verified = await provider.verify({ ...base, status: 'confirmed' });
    expect(verified.valid).toBe(true);
    expect(verified.commitmentMatches).toBe(true);
  });

  it('reports a reorg when a confirmed transaction disappears', async () => {
    const gone = { ...chain, getTransaction: async () => null };
    const reorgProvider = createNativeNodeAnchorProvider({
      provider: gone as never,
      ownerAddresses: ['MxOwner'],
      ownerPublicKey: '0x' + '11'.repeat(32),
      signer: { sign: async () => ({ wotsData: { proofs: [] } as never }) },
    });
    const check = await reorgProvider.check({ ...base, status: 'confirmed' });
    expect(check.status).toBe('reorged');
  });
});


describe('batch anchoring', () => {
  const proofs = [0, 1, 2].map((index) =>
    signProof(
      createProof({
        kind: 'attestation',
        subject: { id: `totem:subject:batch-${index}`, kind: 'device' },
        issuer: 'MxIssuer',
        issuedAt: 1_000,
      }),
      seed(2),
      index,
    ),
  );

  it('builds a deterministic root and verifies every inclusion path', () => {
    const batch = createAnchorBatch(proofs, 'fake');
    expect(batch.leaves).toHaveLength(3);
    expect(batch.root).toMatch(/^[0-9a-f]{64}$/);
    for (const proof of proofs) {
      expect(verifyAnchorBatchInclusion(batch, proof.proofId)).toBe(true);
    }
    const again = createAnchorBatch([...proofs].reverse(), 'fake');
    expect(again.root).toBe(batch.root);
  });

  it('rejects a changed commitment or a duplicate proof', () => {
    const batch = createAnchorBatch(proofs, 'fake');
    const leaf = batch.leaves[0]!;
    expect(verifyAnchorBatchInclusion(batch, leaf.proofId, 'f'.repeat(64))).toBe(false);
    expect(() => createAnchorBatch([proofs[0]!, proofs[0]!], 'fake')).toThrow(/duplicate/);
  });

  async function seedBatchAnchor(mutate?: (batch: ReturnType<typeof createAnchorBatch>) => void) {
    const journal = createDurableAnchorJournal(new MemoryStore(), { requireAckMode: 'volatile' });
    const provider = new FakeProvider();
    const service = new AnchorService({ provider, journal });
    const batch = createAnchorBatch(proofs, 'fake');
    mutate?.(batch);
    const intent = createAnchorBatchIntent(batch);
    const record: AnchorRecord = {
      anchorId: intent.anchorId,
      proofId: intent.proofId,
      commitment: intent.commitment,
      provider: intent.provider,
      chainId: intent.chainId,
      port: intent.port,
      idempotencyKey: intent.idempotencyKey,
      status: 'confirmed',
      createdAt: 1_000,
      batchId: batch.batchId,
      root: batch.root,
      leafCount: batch.leaves.length,
      attempts: 1,
      txId: 'tx-batch-1',
    };
    await journal.saveIntent(intent);
    await journal.saveRecord(record);
    return { service, journal, batch, record };
  }

  it('verifies a batch anchor only when every leaf proves inclusion against the committed root', async () => {
    const { service, record } = await seedBatchAnchor();
    await expect(service.verify(record.anchorId)).resolves.toMatchObject({
      valid: true,
      commitmentMatches: true,
    });
  });

  it('refuses a batch anchor whose leaves no longer roll up to the committed root', async () => {
    const { service, record } = await seedBatchAnchor((batch) => {
      // A substituted leaf body keeps the root and proof paths intact.
      batch.leaves[0]!.commitment = 'f'.repeat(64);
    });
    const verified = await service.verify(record.anchorId);
    expect(verified.valid).toBe(false);
    expect(verified.reason).toMatch(/batch inclusion failed/);
  });

  it('refuses a batch anchor with no intent batch', async () => {
    const journal = createDurableAnchorJournal(new MemoryStore(), { requireAckMode: 'volatile' });
    const provider = new FakeProvider();
    const service = new AnchorService({ provider, journal });
    const batch = createAnchorBatch(proofs, 'fake');
    const intent = createAnchorBatchIntent(batch);
    const record: AnchorRecord = {
      anchorId: intent.anchorId,
      proofId: intent.proofId,
      commitment: intent.commitment,
      provider: intent.provider,
      chainId: intent.chainId,
      port: intent.port,
      idempotencyKey: intent.idempotencyKey,
      status: 'confirmed',
      createdAt: 1_000,
      batchId: batch.batchId,
      root: batch.root,
      leafCount: batch.leaves.length,
      attempts: 1,
      txId: 'tx-batch-2',
    };
    // Record without an intent: the root is on chain, the batch is unknown.
    await journal.saveRecord(record);
    const verified = await service.verify(record.anchorId);
    expect(verified.valid).toBe(false);
    expect(verified.reason).toMatch(/no intent batch/);
  });

  it('anchors the batch root once and records its leaf count', async () => {
    const journal = createDurableAnchorJournal(new MemoryStore(), { requireAckMode: 'volatile' });
    const provider = new FakeProvider();
    const service = new AnchorService({ provider, journal });
    const { batch, record } = await service.createBatch(proofs);
    expect(record.batchId).toBe(batch.batchId);
    expect(record.leafCount).toBe(3);
    const submitted = await service.submit(record.anchorId);
    expect(submitted.status).toBe('submitted');
    expect(provider.submitCalls).toBe(1);
    for (const proof of proofs) {
      expect(verifyAnchorBatchInclusion(batch, proof.proofId)).toBe(true);
    }
  });
});
