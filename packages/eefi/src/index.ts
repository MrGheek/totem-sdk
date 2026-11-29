/**
 * `@totemsdk/eefi` — neutral Eefi generic contracts (RFC-050 §5).
 *
 * Data + canonical digests + validation only. Enforcement primitives live in
 * lower layers (`kissvm` covenants, `proof` oracle policy, `edge` negotiation,
 * `omnia` execution). Product-specific terms belong to the product layer.
 */
export type {
  EefiAtomAmount,
  EefiCapitalAgreement,
  EefiContract,
  EefiContractVersion,
  EefiExerciseCovenant,
  EefiExerciseKind,
  EefiFundingTerms,
  EefiHex,
  EefiMarketAgreement,
  EefiMarketSide,
  EefiOperationTerms,
  EefiRiskPolicyRef,
  EefiSettlementTerms,
} from './types.js';

export {
  EEFI_DIGEST_DOMAINS,
  eefiCapitalTermsHash,
  eefiExerciseCovenantHash,
  eefiMarketQuoteDigest,
  eefiRiskPolicyId,
} from './digests.js';

export {
  EefiValidationError,
  validateCapitalAgreement,
  validateEefiContract,
  validateExerciseCovenant,
  validateMarketAgreement,
  validateRiskPolicyRef,
} from './validate.js';

export { validateEefiExecutionBinding } from './execution-binding.js';
export type { EefiExecutionBindingV1 } from './execution-binding.js';

export { applyEefiEscrowObservation, createEefiEscrow } from './escrow.js';
export type {
  EefiEscrowStateV1,
  EefiEscrowStatus,
  EefiMilestoneObservation,
  EefiEscrowPlan,
} from './escrow.js';

// RFC-054 v1 — bilateral verified spot exchange (pure protocol core).
export {
  EefiSpotError,
  applyEefiSpotEvent,
  createEefiSpotAcceptance,
  createEefiSpotReservation,
  createEefiSpotSwap,
  eefiSpotHashlock,
} from './spot.js';
export type {
  EefiSpotAcceptanceV1,
  EefiSpotErrorCode,
  EefiSpotEvent,
  EefiSpotEvidenceState,
  EefiSpotEvidenceV1,
  EefiSpotLeg,
  EefiSpotLegStateV1,
  EefiSpotReservationV1,
  EefiSpotSwapV1,
  EefiSpotTermsV1,
} from './spot.js';

// RFC-088 §2/§4 — deterministic same-asset netting planner. A proposal only:
// it never moves money or fabricates a discharge receipt.
export { NettingError, pairPositions, planNetting } from './netting.js';
export type {
  Atom,
  ClearingObligation,
  NettingErrorCode,
  NettingInput,
  NettingPlan,
  NettingPosition,
  NettingTransfer,
} from './netting.js';
