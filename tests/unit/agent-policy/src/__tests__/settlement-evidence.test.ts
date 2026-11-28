/**
 * RFC-083 — unified settlement evidence tests.
 *
 * Proves the stable attempt-id derivation (deterministic, field-sensitive,
 * validated) and the evidence-envelope shape validation.
 */

import {
  computeSettlementAttemptId,
  assertSettlementEvidenceShape,
} from '../../../../../packages/agent-policy/src/settlement-evidence.js';
import type {
  RailRef,
  SettlementEvidenceV2,
} from '../../../../../packages/agent-policy/src/settlement-evidence.js';

const H64 = 'a'.repeat(64);
const B64 = 'b'.repeat(64);

describe('computeSettlementAttemptId', () => {
  it('is deterministic for identical inputs', () => {
    const params = { settlementId: H64, railKind: 'omnia-routed' as const, ordinal: 0, effectDigest: B64 };
    expect(computeSettlementAttemptId(params)).toBe(computeSettlementAttemptId(params));
  });

  it('is 64-char lowercase hex', () => {
    const id = computeSettlementAttemptId({ settlementId: H64, railKind: 'l1' as const, ordinal: 0, effectDigest: B64 });
    expect(id).toMatch(/^[0-9a-f]{64}$/);
  });

  it('differs by rail kind, ordinal, and effect digest', () => {
    const base = { settlementId: H64, railKind: 'l1' as const, ordinal: 0, effectDigest: B64 };
    const ids = [
      computeSettlementAttemptId(base),
      computeSettlementAttemptId({ ...base, railKind: 'vtxo' as const }),
      computeSettlementAttemptId({ ...base, ordinal: 1 }),
      computeSettlementAttemptId({ ...base, effectDigest: H64 }),
    ];
    expect(new Set(ids).size).toBe(4);
  });

  it('rejects malformed digests and negative ordinal', () => {
    expect(() => computeSettlementAttemptId({ settlementId: 'nothex', railKind: 'l1', ordinal: 0, effectDigest: B64 }))
      .toThrow(/settlementId/);
    expect(() => computeSettlementAttemptId({ settlementId: H64, railKind: 'l1', ordinal: -1, effectDigest: B64 }))
      .toThrow(/ordinal/);
  });
});

describe('assertSettlementEvidenceShape', () => {
  function valid(): SettlementEvidenceV2 {
    const railRef: RailRef = { kind: 'omnia-channel', networkId: 'net1', channelId: 'ch1', epoch: '1', sequence: '5', stateDigest: H64, receiptDigest: B64 };
    return {
      version: 'settlement-evidence/v2',
      settlementId: H64,
      obligationId: 'ob1',
      instructionDigest: B64,
      agreementHash: B64,
      attemptId: H64,
      assetId: '0x00',
      amountAtoms: '5000000',
      beneficiaryId: 'ben1',
      railRef,
      finalityPolicyHash: B64,
      evidenceRoot: B64,
    };
  }

  it('accepts a valid envelope', () => {
    expect(() => assertSettlementEvidenceShape(valid())).not.toThrow();
  });

  it('rejects a wrong version', () => {
    const e = valid();
    // @ts-expect-error — deliberately wrong version for the negative test
    e.version = 'settlement-evidence/v1';
    expect(() => assertSettlementEvidenceShape(e)).toThrow(/version/);
  });

  it('rejects a fractional or leading-zero amountAtoms', () => {
    const fractional = valid();
    fractional.amountAtoms = '5.5';
    expect(() => assertSettlementEvidenceShape(fractional)).toThrow(/amountAtoms/);

    const leadingZero = valid();
    leadingZero.amountAtoms = '05';
    expect(() => assertSettlementEvidenceShape(leadingZero)).toThrow(/amountAtoms/);
  });

  it('rejects a missing railRef', () => {
    const e = valid();
    // @ts-expect-error — deliberately missing railRef for the negative test
    delete e.railRef;
    expect(() => assertSettlementEvidenceShape(e)).toThrow(/railRef/);
  });
});
