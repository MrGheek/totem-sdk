/**
 * RFC-087 execution binding tests: a binding is executable only when every
 * reference matches the agreement (terms hash, payout/recovery, asset, program).
 */

import { validateEefiExecutionBinding } from '../execution-binding.js';
import type { EefiExecutionBindingV1 } from '../execution-binding.js';
import { eefiCapitalTermsHash } from '../digests.js';
import type { EefiCapitalAgreement } from '../types.js';

const H = (c: string) => '0x' + c.repeat(32);

function agreement(): EefiCapitalAgreement {
  return {
    version: 'eefi-capital/v1',
    termsHash: H('a'),
    funding: { mashPolicyRoot: H('b'), allowedProgramHash: H('c'), assetId: '0x00', maxAmountAtoms: '1000' },
    operation: { channelProgramId: 'eltoo-payment', maturityBlock: '1000', stateRulesHash: H('d') },
    settlement: { payoutPolicyHash: H('e'), recoveryPolicyHash: H('f') },
  };
}

function binding(a: EefiCapitalAgreement, overrides: Partial<EefiExecutionBindingV1> = {}): EefiExecutionBindingV1 {
  return {
    version: 'eefi-execution-binding/v1',
    agreementHash: H('1'),
    capitalTermsHash: eefiCapitalTermsHash(a),
    networkId: 'minima:test',
    assetId: a.funding.assetId,
    fundingRef: 'coin:1',
    programManifestHash: a.funding.allowedProgramHash,
    riskPolicyId: 'risk-1',
    payoutPolicyHash: a.settlement.payoutPolicyHash,
    recoveryPolicyHash: a.settlement.recoveryPolicyHash,
    mandateRef: 'mandate-1',
    expiryBlock: '1000',
    nonce: 'nonce-1',
    ...overrides,
  };
}

describe('validateEefiExecutionBinding', () => {
  it('accepts a consistent binding', () => {
    const a = agreement();
    expect(() => validateEefiExecutionBinding(binding(a), a)).not.toThrow();
  });

  it('rejects a mismatched capital terms hash', () => {
    const a = agreement();
    expect(() => validateEefiExecutionBinding(binding(a, { capitalTermsHash: H('9') }), a)).toThrow(/capital terms/);
  });

  it('rejects a mismatched payout policy', () => {
    const a = agreement();
    expect(() => validateEefiExecutionBinding(binding(a, { payoutPolicyHash: H('9') }), a)).toThrow(/payout/);
  });

  it('rejects a mismatched recovery policy', () => {
    const a = agreement();
    expect(() => validateEefiExecutionBinding(binding(a, { recoveryPolicyHash: H('9') }), a)).toThrow(/recovery/);
  });

  it('rejects a mismatched asset', () => {
    const a = agreement();
    expect(() => validateEefiExecutionBinding(binding(a, { assetId: '0x01' }), a)).toThrow(/asset/);
  });

  it('rejects a mismatched program manifest', () => {
    const a = agreement();
    expect(() => validateEefiExecutionBinding(binding(a, { programManifestHash: H('9') }), a)).toThrow(/program manifest/);
  });

  it('rejects a missing nonce or mandate', () => {
    const a = agreement();
    expect(() => validateEefiExecutionBinding(binding(a, { nonce: '' }), a)).toThrow(/nonce/);
    expect(() => validateEefiExecutionBinding(binding(a, { mandateRef: '' }), a)).toThrow(/mandateRef/);
  });
});
