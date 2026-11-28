/**
 * eefi/execution-binding.ts — RFC-087 execution binding.
 *
 * Ties a negotiated Eefi agreement to the exact enforcement profile that will
 * execute it: the capital terms hash, the program-manifest hash, the payout /
 * recovery policy, the asset and the mandate. A binding is only executable if
 * every reference matches the agreement — otherwise a caller could approve one
 * agreement and have a different effect executed.
 */

import { eefiCapitalTermsHash } from './digests.js';
import type { EefiCapitalAgreement } from './types.js';

export interface EefiExecutionBindingV1 {
  version: 'eefi-execution-binding/v1';
  /** Canonical digest of the governing agreement. */
  agreementHash: string;
  /** Must equal eefiCapitalTermsHash(agreement). */
  capitalTermsHash: string;
  /** Bound market quote, if any. */
  marketQuoteId?: string;
  networkId: string;
  assetId: string;
  /** Reference to the funded backing (reservation / channel / VTXO). */
  fundingRef: string;
  /** Must equal the agreement's allowed program hash. */
  programManifestHash: string;
  riskPolicyId: string;
  conditionPolicyId?: string;
  /** Must equal agreement.settlement.payoutPolicyHash. */
  payoutPolicyHash: string;
  /** Must equal agreement.settlement.recoveryPolicyHash. */
  recoveryPolicyHash: string;
  /** Bounded authority that authorised this execution. */
  mandateRef: string;
  expiryBlock: string;
  nonce: string;
}

/**
 * Validate that a binding is internally consistent with the agreement it
 * claims to execute. Rejects a mismatched terms hash, payout/recovery policy,
 * asset, program manifest, condition policy, or a missing nonce/expiry.
 */
export function validateEefiExecutionBinding(
  binding: EefiExecutionBindingV1,
  agreement: EefiCapitalAgreement,
): void {
  if (binding.version !== 'eefi-execution-binding/v1') {
    throw new Error(`execution-binding: unsupported version ${String(binding.version)}`);
  }

  if (binding.capitalTermsHash !== eefiCapitalTermsHash(agreement)) {
    throw new Error('execution-binding: capital terms hash mismatch');
  }
  if (binding.payoutPolicyHash !== agreement.settlement.payoutPolicyHash) {
    throw new Error('execution-binding: payout policy mismatch');
  }
  if (binding.recoveryPolicyHash !== agreement.settlement.recoveryPolicyHash) {
    throw new Error('execution-binding: recovery policy mismatch');
  }
  if (binding.assetId !== agreement.funding.assetId) {
    throw new Error('execution-binding: asset mismatch');
  }
  if (binding.programManifestHash !== agreement.funding.allowedProgramHash) {
    throw new Error('execution-binding: program manifest hash mismatch');
  }
  if (
    agreement.operation.conditionPolicyId !== undefined &&
    binding.conditionPolicyId !== agreement.operation.conditionPolicyId
  ) {
    throw new Error('execution-binding: condition policy mismatch');
  }
  if (!binding.nonce) {
    throw new Error('execution-binding: nonce is required');
  }
  if (!binding.expiryBlock) {
    throw new Error('execution-binding: expiryBlock is required');
  }
  if (!binding.mandateRef) {
    throw new Error('execution-binding: mandateRef is required');
  }
}
