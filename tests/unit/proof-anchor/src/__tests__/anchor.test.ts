/**
 * @totemsdk/proof-anchor — P0 lifecycle contracts.
 */

import { createProof, createAnchorCommitment, signProof } from '@totemsdk/proof';
import {
  AnchorService,
  createAnchorIntent,
  createMemoryAnchorJournal,
  type AnchorCheck,
  type AnchorProvider,
  type AnchorRecord,
  type AnchorSubmission,
  type AnchorVerification,
} from '@totemsdk/proof-anchor';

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
  checkState: AnchorCheck['status'] = 'confirmed';

  constructor(id = 'fake') {
    this.id = id;
  }

  async submit(_intent: unknown): Promise<AnchorSubmission> {
    this.submitCalls += 1;
    return { txId: `tx-${this.id}-1`, submittedAt: 2_000 };
  }

  async check(_record: AnchorRecord): Promise<AnchorCheck> {
    if (this.checkState === 'pending') return { status: 'pending', confirmations: 1 };
    if (this.checkState === 'reorged') return { status: 'reorged', confirmations: 0 };
    if (this.checkState === 'failed') return { status: 'failed', error: { code: 'FAILED', message: 'failed' } };
    return { status: 'confirmed', txId: `tx-${this.id}-1`, block: 10, confirmations: 3, confirmedAt: 3_000 };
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
