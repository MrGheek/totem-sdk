/**
 * eefi/escrow.ts — RFC-087 ESC-1 evidence-conditioned escrow.
 *
 * A pure, deterministic state machine for a bilateral service escrow: the buyer
 * funds `principal`, and each *verified* milestone releases `pricePerRelease`;
 * a disputed observation freezes the escrow, and at expiry the remaining
 * principal is refundable. Duplicate observations never double-release.
 *
 * No money movement here — the caller turns a decision into a settlement
 * instruction (RFC-083) and enforcement (kissvm/Omnia).
 */

export type EefiEscrowStatus = 'funded' | 'active' | 'settled' | 'refunded' | 'disputed';

export interface EefiEscrowStateV1 {
  version: 'eefi-escrow/v1';
  escrowId: string;
  /** Amount the buyer committed (atoms, decimal string). */
  principalAtoms: string;
  /** Amount released so far (atoms, decimal string). */
  releasedAtoms: string;
  /** Number of milestones released. */
  releasedCount: number;
  /** Release per verified milestone (atoms, decimal string). */
  pricePerReleaseAtoms: string;
  payerId: string;
  beneficiaryId: string;
  /** Block height after which the remaining principal may be refunded. */
  expiryBlock: string;
  /** The last observation id that released funds (replay guard). */
  lastAcceptedObservationId: string | null;
  status: EefiEscrowStatus;
}

export interface EefiMilestoneObservation {
  /** Stable observation identity (e.g. signed delivery receipt id). */
  observationId: string;
  /** True only when the evidence was independently verified. */
  accepted: boolean;
  /** True when the observation is contested (freezes only the affected amount). */
  disputed?: boolean;
}

export interface EefiEscrowPlan {
  /** The next state (a new object; the input is never mutated). */
  state: EefiEscrowStateV1;
  /** Atoms released by this observation. */
  releasedNowAtoms: string;
  /** Atoms still held by the escrow. */
  remainingAtoms: string;
  reasonCodes: string[];
}

function assertConservation(principal: bigint, released: bigint): void {
  if (released < 0n || released > principal) {
    throw new Error(`eefi-escrow: released ${released} must be within [0, ${principal}]`);
  }
}

/**
 * Apply one milestone observation to the escrow and return the next state.
 *
 * Precedence: terminal states are inert; a repeated observation id is a replay
 * (no release); a disputed observation freezes; expiry refunds the remainder;
 * otherwise an accepted, verified milestone releases `pricePerRelease` (capped
 * at the remaining principal).
 */
export function applyEefiEscrowObservation(params: {
  state: EefiEscrowStateV1;
  observation: EefiMilestoneObservation;
  currentBlock: bigint;
}): EefiEscrowPlan {
  const { state, observation, currentBlock } = params;
  const principal = BigInt(state.principalAtoms);
  const released = BigInt(state.releasedAtoms);
  const price = BigInt(state.pricePerReleaseAtoms);
  const remaining = principal - released;
  assertConservation(principal, released);

  if (state.status === 'settled' || state.status === 'refunded') {
    return { state, releasedNowAtoms: '0', remainingAtoms: remaining.toString(), reasonCodes: ['terminal'] };
  }

  // A repeated observation id never releases twice.
  if (state.lastAcceptedObservationId === observation.observationId) {
    return { state, releasedNowAtoms: '0', remainingAtoms: remaining.toString(), reasonCodes: ['duplicate-observation'] };
  }

  // A disputed observation freezes the escrow (no release).
  if (observation.disputed) {
    return {
      state: { ...state, status: 'disputed' },
      releasedNowAtoms: '0',
      remainingAtoms: remaining.toString(),
      reasonCodes: ['disputed-observation'],
    };
  }

  // At/after expiry the remaining principal is refundable.
  if (currentBlock >= BigInt(state.expiryBlock)) {
    return {
      state: { ...state, status: 'refunded' },
      releasedNowAtoms: '0',
      remainingAtoms: '0',
      reasonCodes: ['expired-refund'],
    };
  }

  // A verified, accepted milestone releases the next tranche (capped at remaining).
  if (observation.accepted) {
    const release = price < remaining ? price : remaining;
    const nextReleased = released + release;
    const nextRemaining = principal - nextReleased;
    assertConservation(principal, nextReleased);
    return {
      state: {
        ...state,
        releasedAtoms: nextReleased.toString(),
        releasedCount: state.releasedCount + 1,
        lastAcceptedObservationId: observation.observationId,
        status: nextRemaining === 0n ? 'settled' : 'active',
      },
      releasedNowAtoms: release.toString(),
      remainingAtoms: nextRemaining.toString(),
      reasonCodes: [],
    };
  }

  // Unaccepted / unverified observation: no release.
  return { state, releasedNowAtoms: '0', remainingAtoms: remaining.toString(), reasonCodes: ['not-accepted'] };
}

/** Create a funded escrow (the buyer has committed `principalAtoms`). */
export function createEefiEscrow(params: {
  escrowId: string;
  principalAtoms: string;
  pricePerReleaseAtoms: string;
  payerId: string;
  beneficiaryId: string;
  expiryBlock: string;
}): EefiEscrowStateV1 {
  const principal = BigInt(params.principalAtoms);
  if (principal <= 0n) throw new Error('eefi-escrow: principal must be positive');
  return {
    version: 'eefi-escrow/v1',
    escrowId: params.escrowId,
    principalAtoms: params.principalAtoms,
    releasedAtoms: '0',
    releasedCount: 0,
    pricePerReleaseAtoms: params.pricePerReleaseAtoms,
    payerId: params.payerId,
    beneficiaryId: params.beneficiaryId,
    expiryBlock: params.expiryBlock,
    lastAcceptedObservationId: null,
    status: 'funded',
  };
}
