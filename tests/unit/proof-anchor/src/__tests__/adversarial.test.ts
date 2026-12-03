/**
 * P6 adversarial checks for the proof-anchor lifecycle.
 * These are code-level gates; they do not replace live-node/testnet evidence.
 */

import { createProof, createAnchorCommitment, signProof } from '@totemsdk/proof';
import { MemoryStore } from '@totemsdk/storage';
import {
  AnchorService,
  createAnchorBatch,
  createAnchorIntent,
  createDurableAnchorJournal,
  createMemoryAnchorJournal,
  verifyAnchorBatchInclusion,
  withAnchorResilience,
  type AnchorCheck,
  type AnchorProvider,
  type AnchorRecord,
  type AnchorSubmission,
} from '@totemsdk/proof-anchor';

function seed(byte: number): Uint8Array {
  const value = new Uint8Array(32);
  value[0] = byte;
  return value;
}

const proof = signProof(
  createProof({
    kind: 'attestation',
    subject: { id: 'totem:subject:adversarial', kind: 'device' },
    issuer: 'MxIssuer',
    issuedAt: 1_000,
  }),
  seed(3),
  0,
);

class Provider implements AnchorProvider {
  readonly id = 'adversarial';
  readonly capabilities = { submit: true, check: true, verify: true, batch: false, native: false };
  calls = 0;
  checkState: AnchorCheck['status'] = 'confirmed';
  constructor(private readonly fail = false) {}
  async submit(): Promise<AnchorSubmission> {
    this.calls += 1;
    if (this.fail) throw new Error('provider outage');
    return { txId: 'tx-1', submittedAt: 2_000 };
  }
  async check(record: AnchorRecord): Promise<AnchorCheck> {
    return { status: this.checkState, txId: record.txId, confirmations: 3 };
  }
  async verify(record: AnchorRecord) {
    return { valid: record.status === 'confirmed', status: record.status, provider: this.id, commitmentMatches: true };
  }
  async checkIntent() {
    return { status: 'confirmed' as const, txId: 'tx-1', confirmations: 3 };
  }
}

function journal() {
  return createDurableAnchorJournal(new MemoryStore(), { requireAckMode: 'volatile' });
}

describe('proof-anchor adversarial gates', () => {
  it('rejects invalid ports and tampered proofs', async () => {
    expect(() => createAnchorIntent(proof, 'x', { port: -1 })).toThrow();
    expect(() => createAnchorIntent(proof, 'x', { port: 1.5 })).toThrow();
    const service = new AnchorService({ provider: new Provider(), journal: journal() });
    const tampered = { ...proof, subject: { ...proof.subject, id: 'tampered' } };
    await expect(service.create(tampered)).rejects.toThrow(/invalid proof/);
  });

  it('rejects duplicate proofs in a batch', () => {
    expect(() => createAnchorBatch([proof, proof], 'x')).toThrow(/duplicate/);
  });

  it('rejects a tampered batch leaf or path', () => {
    const second = signProof(
      createProof({
        kind: 'attestation',
        subject: { id: 'totem:subject:adversarial-2', kind: 'device' },
        issuer: 'MxIssuer',
        issuedAt: 1_000,
      }),
      seed(3),
      1,
    );
    const batch = createAnchorBatch([proof, second], 'x');
    const alteredLeaf = {
      ...batch,
      leaves: batch.leaves.map((leaf) =>
        leaf.proofId === proof.proofId ? { ...leaf, digest: 'f'.repeat(64) } : leaf,
      ),
    };
    expect(verifyAnchorBatchInclusion(alteredLeaf, proof.proofId)).toBe(false);
    const alteredProof = {
      ...batch,
      proofs: batch.proofs.map((entry) => ({
        ...entry,
        siblings: entry.siblings.map((step) => ({ ...step, hash: 'e'.repeat(64) })),
      })),
    };
    expect(verifyAnchorBatchInclusion(alteredProof, proof.proofId)).toBe(false);
  });

  it('turns a provider outage into ambiguous and never retries blindly', async () => {
    const provider = new Provider(true);
    const service = new AnchorService({ provider, journal: journal() });
    const draft = await service.create(proof);
    const first = await service.submit(draft.anchorId);
    expect(first.status).toBe('ambiguous');
    await expect(service.submit(draft.anchorId)).rejects.toThrow(/ambiguous/);
    expect(provider.calls).toBe(1);
  });

  it('allows only one of two concurrent claims to submit', async () => {
    const shared = journal();
    const provider = new Provider();
    const first = new AnchorService({ provider, journal: shared, workerId: 'a' });
    const second = new AnchorService({ provider, journal: shared, workerId: 'b' });
    const draft = await first.create(proof);
    const [one, two] = await Promise.allSettled([
      first.submit(draft.anchorId),
      second.submit(draft.anchorId),
    ]);
    expect(one.status === 'fulfilled' || two.status === 'fulfilled').toBe(true);
    expect(provider.calls).toBe(1);
  });

  it('does not downgrade a confirmed record from a stale check', async () => {
    const shared = journal();
    const provider = new Provider();
    const service = new AnchorService({ provider, journal: shared });
    const draft = await service.create(proof);
    await service.submit(draft.anchorId);
    const confirmed = await service.check(draft.anchorId);
    expect(confirmed.status).toBe('confirmed');
    provider.checkState = 'pending';
    expect((await service.check(draft.anchorId)).status).toBe('confirmed');
    provider.checkState = 'reorged';
    expect((await service.check(draft.anchorId)).status).toBe('reorged');
  });

  it('refuses records with missing required fields and recovers stale leases', async () => {
    const store = new MemoryStore();
    const shared = createDurableAnchorJournal(store, { requireAckMode: 'volatile' });
    const service = new AnchorService({ provider: new Provider(), journal: shared });
    const draft = await service.create(proof);
    const recordKey = [...(await store.keys())].find((key) => key.endsWith(`record:${draft.anchorId}`))!;
    await store.set(recordKey, { anchorId: draft.anchorId, status: 'draft' });
    await expect(shared.getRecord(draft.anchorId)).rejects.toThrow(/incomplete/);

    const freshStore = new MemoryStore();
    const fresh = createDurableAnchorJournal(freshStore, { requireAckMode: 'volatile' });
    const freshService = new AnchorService({ provider: new Provider(), journal: fresh });
    const second = await freshService.create(proof);
    const current = await fresh.getRecord(second.anchorId);
    await fresh.saveRecord({ ...current!, status: 'submitting', submissionLeaseUntil: 0, attempts: 1 });
    const report = await fresh.recover(100);
    expect(report.ambiguous).toBe(1);
    expect((await fresh.getRecord(second.anchorId))?.status).toBe('ambiguous');
  });
});

describe('proof-anchor operations gates', () => {
  it('enforces maxBatchSize and maxBatchBytes', () => {
    expect(() => createAnchorBatch([proof], 'x', { maxBatchSize: 0 })).toThrow(/maxBatchSize/);
    expect(() => createAnchorBatch([proof], 'x', { maxBatchBytes: 8 })).toThrow(/maxBatchBytes/);
    const batch = createAnchorBatch([proof], 'x');
    expect(batch.bytes).toBeGreaterThan(0);
  });

  it('reports status counts, pending age and confirmation latency', async () => {
    let clock = 1_000;
    const journal = createMemoryAnchorJournal();
    const service = new AnchorService({ provider: new Provider(), journal, now: () => clock });
    const first = await service.create(proof);
    clock = 2_000;
    await service.submit(first.anchorId);
    clock = 5_000;
    await service.check(first.anchorId);
    const second = await service.create(proof, { scope: 'second' });

    const metrics = await service.metrics({ now: 10_000 });
    expect(metrics.total).toBe(2);
    expect(metrics.counts.confirmed).toBe(1);
    expect(metrics.counts.draft).toBe(1);
    expect(metrics.pending).toBe(1);
    expect(metrics.oldestPendingAgeMs).toBe(5_000);
    expect(metrics.confirmedLatencyMs?.count).toBe(1);
    expect(metrics.confirmedLatencyMs?.p50).toBe(3_000);
    expect(metrics.byProvider['adversarial']).toBe(2);
    expect(metrics.truncated).toBe(false);
    expect(second.status).toBe('draft');
  });

  it('retries read calls within budget and opens the circuit on repeated failure', async () => {
    let failures = 2;
    let calls = 0;
    const flaky = new Provider() as Provider & {
      check: () => Promise<{ status: 'confirmed'; txId: string; confirmations: number }>;
    };
    flaky.check = async () => {
      calls += 1;
      if (failures > 0) {
        failures -= 1;
        throw new Error('503 unavailable');
      }
      return { status: 'confirmed', txId: 'tx-1', confirmations: 3 };
    };
    const resilient = withAnchorResilience(flaky, {
      maxReadAttempts: 3,
      retryBaseMs: 1,
      sleep: async () => {},
    });
    const check = await resilient.check({ txId: 'tx-1' } as AnchorRecord);
    expect(check.status).toBe('confirmed');
    expect(calls).toBe(3);
    expect(resilient.stats().retries).toBe(2);
  });

  it('fails fast once the breaker opens and never retries submit', async () => {
    let submits = 0;
    const down = new Provider() as Provider & {
      submit: () => Promise<never>;
      check: () => Promise<never>;
    };
    down.submit = async () => {
      submits += 1;
      throw new Error('connection refused');
    };
    down.check = async () => {
      throw new Error('connection refused');
    };
    const resilient = withAnchorResilience(down, {
      maxReadAttempts: 1,
      failureThreshold: 2,
      cooldownMs: 60_000,
      now: () => 0,
      sleep: async () => {},
    });
    await expect(resilient.check({} as AnchorRecord)).rejects.toThrow(/connection refused/);
    await expect(resilient.submit({} as never)).rejects.toThrow(/connection refused/);
    expect(submits).toBe(1);
    expect(resilient.stats().state).toBe('open');
    await expect(resilient.check({} as AnchorRecord)).rejects.toThrow(/circuit is open/);
    expect(resilient.stats().rejectedByCircuit).toBe(1);
  });

  it('does not mark a circuit-open rejection ambiguous', async () => {
    const down = new Provider() as Provider & { check: () => Promise<never> };
    down.check = async () => {
      throw new Error('connection refused');
    };
    const resilient = withAnchorResilience(down, {
      maxReadAttempts: 1,
      failureThreshold: 1,
      cooldownMs: 60_000,
      now: () => 0,
      sleep: async () => {},
    });
    const journal = createMemoryAnchorJournal();
    const service = new AnchorService({ provider: resilient, journal });
    const draft = await service.create(proof);
    await expect(resilient.check({} as AnchorRecord)).rejects.toThrow(/connection refused/);

    const result = await service.submit(draft.anchorId);
    expect(result.status).toBe('failed');
    expect(result.error?.code).toBe('PROVIDER_CIRCUIT_OPEN');
    expect(down.calls).toBe(0);
  });
});
