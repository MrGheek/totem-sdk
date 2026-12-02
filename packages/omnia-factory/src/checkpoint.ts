/**
 * OMN-058 checkpoint mode (RFC-079 §4).
 *
 * A checkpoint consumes the current factory coin and recreates it at the same
 * script with the new allocation, an advanced sequence and refreshed
 * commitments. The previous version becomes unspendable, so the unilateral
 * escape always pays the latest checkpointed shares instead of the original
 * funding split.
 *
 * This is the enforceable baseline: it costs one on-chain transaction per
 * allocation change. The contestable off-chain design in RFC-079 §3 remains the
 * target once its remaining preconditions are proven.
 */

import type { OmniaTxDraft, StateValue, TxOutputDraft } from '@totemsdk/omnia';
import { MINIMA_DECIMALS } from '@totemsdk/core';

import {
  computeFactoryBalanceRoot,
  computeFactoryPartyRoot,
  FACTORY_BALANCE_PORT_BASE,
  FACTORY_BALANCE_ROOT_PORT,
  FACTORY_CHECKPOINT_SEQUENCE_PORT,
  FACTORY_ESCAPE_PORT,
  FACTORY_PARTY_ROOT_PORT,
} from './script.js';
import type { FactoryParticipant } from './types.js';
import { toRawMinima } from '@totemsdk/omnia';

export interface FactoryCheckpointParams {
  participants: FactoryParticipant[];
  /** New per-party allocations in atoms. Must conserve `totalValue`. */
  allocations: Record<string, bigint>;
  tokenId: string;
  tokenScale: number;
  totalValue: bigint;
  /** Address and coin of the factory UTXO being consumed. */
  fundingAddress: string;
  fundingCoinId: string;
  /** Absolute escape block, carried forward from the committed state. */
  escapeBlock: bigint | number;
  /** New sequence; must be exactly `previousSequence + 1` when that is given. */
  sequence: bigint | number;
  previousSequence?: bigint | number;
  /** Previous state variables of the spent coin (for PREVSTATE continuity). */
  previousStateVariables?: StateValue[];
}

export interface FactoryCheckpoint {
  draft: OmniaTxDraft;
  output: TxOutputDraft;
  stateVariables: StateValue[];
  sequence: bigint;
  /** OMN-207: absolute escape block carried by the successor (STATE(103)). */
  escapeBlock: bigint;
  partyRoot: string;
  balanceRoot: string;
  /** R2-FAC-6: the token scale the balance root is expressed in. */
  tokenScale: number;
}

function toAtoms(value: bigint | number, label: string): bigint {
  const atoms = typeof value === 'bigint' ? value : BigInt(Math.trunc(value));
  if (atoms < 0n) throw new Error(`${label} must be non-negative`);
  return atoms;
}

/**
 * Build the state variables the successor factory coin must carry. Exported so
 * a verifier can recompute the commitment from a candidate transition.
 */
export function factoryCheckpointStateVariables(params: {
  participants: FactoryParticipant[];
  allocations: Record<string, bigint>;
  tokenId: string;
  tokenScale?: number;
  totalValue: bigint;
  escapeBlock: bigint | number;
  sequence: bigint | number;
}): StateValue[] {
  const { participants, allocations } = params;
  if (participants.length === 0) throw new Error('factory checkpoint requires at least one participant');

  const expected = new Set(participants.map((party) => party.partyId));
  const actual = Object.keys(allocations);
  if (actual.length !== expected.size || actual.some((id) => !expected.has(id))) {
    throw new Error('checkpoint allocations must name exactly the factory participants');
  }

  let sum = 0n;
  const balanceVariables: StateValue[] = participants.map((party, index) => {
    const amount = allocations[party.partyId] ?? 0n;
    if (amount < 0n) throw new Error(`allocation for ${party.partyId} must be non-negative`);
    sum += amount;
    return {
      port: FACTORY_BALANCE_PORT_BASE + index,
      // OMN-141: the covenant compares these ports with the coin's raw atoms.
      value: toRawMinima(amount, params.tokenScale ?? 0),
      type: 'number' as const,
      // Exact payout amounts read by the escape branch: scale 44, like a coin.
      scale: MINIMA_DECIMALS,
    };
  });
  if (sum !== params.totalValue) {
    throw new Error(`checkpoint allocations (${sum}) do not conserve the factory total (${params.totalValue})`);
  }

  return [
    ...balanceVariables,
    {
      port: FACTORY_CHECKPOINT_SEQUENCE_PORT,
      value: toAtoms(params.sequence, 'sequence'),
      type: 'number' as const,
    },
    {
      port: FACTORY_ESCAPE_PORT,
      value: toAtoms(params.escapeBlock, 'escapeBlock'),
      type: 'number' as const,
    },
    {
      port: FACTORY_PARTY_ROOT_PORT,
      value: computeFactoryPartyRoot(participants),
      type: 'hex' as const,
    },
    {
      port: FACTORY_BALANCE_ROOT_PORT,
      // R2-FAC-6: same unit as the balance ports above.
      value: computeFactoryBalanceRoot(allocations, params.tokenScale ?? 0),
      type: 'hex' as const,
    },
  ];
}

/**
 * Build the checkpoint transaction: one input (the factory coin), one successor
 * at the same script and value, carrying the new allocation and sequence.
 */
export function buildFactoryCheckpoint(params: FactoryCheckpointParams): FactoryCheckpoint {
  const sequence = toAtoms(params.sequence, 'sequence');
  // OMN-207: the covenant requires STATE(104) EQ INC(PREVSTATE(104)) — exactly
  // one step. Refuse to build a jump the funded script would reject.
  if (params.previousSequence !== undefined
    && sequence !== toAtoms(params.previousSequence, 'previousSequence') + 1n) {
    throw new Error(
      `checkpoint sequence ${sequence} must advance by exactly one from ${params.previousSequence}`,
    );
  }

  const stateVariables = factoryCheckpointStateVariables({
    participants: params.participants,
    allocations: params.allocations,
    tokenId: params.tokenId,
    tokenScale: params.tokenScale,
    totalValue: params.totalValue,
    escapeBlock: params.escapeBlock,
    sequence,
  });

  const rawTotal = toRawMinima(params.totalValue, params.tokenScale ?? 0);
  const output: TxOutputDraft = {
    address: params.fundingAddress,
    amount: rawTotal,
    tokenId: params.tokenId,
    storeState: true,
    stateVariables,
  };

  const draft: OmniaTxDraft = {
    type: 'update',
    inputs: [{
      coinId: params.fundingCoinId,
      address: params.fundingAddress,
      amount: rawTotal,
      tokenId: params.tokenId,
      scriptHex: '',
      storeState: true,
      ...(params.previousStateVariables ? { stateVariables: params.previousStateVariables } : {}),
    }],
    outputs: [output],
    storeState: true,
    stateVariables,
  };

  return {
    draft,
    output,
    stateVariables,
    sequence,
    escapeBlock: toAtoms(params.escapeBlock, 'escapeBlock'),
    partyRoot: computeFactoryPartyRoot(params.participants),
    balanceRoot: computeFactoryBalanceRoot(params.allocations, params.tokenScale ?? 0),
    tokenScale: params.tokenScale ?? 0,
  };
}

export interface FactoryCheckpointSnapshot {
  address: string;
  tokenId: string;
  totalValue: bigint;
  sequence: bigint;
  /** OMN-207: the escape clock the successor carries (STATE(103)). */
  escapeBlock: bigint;
  partyRoot: string;
  balanceRoot: string;
  /**
   * R2-FAC-6: allocations in **raw atoms**, the unit the checkpoint's state
   * ports carry. The snapshot is a coin-level view (`totalValue` is
   * `output.amount`, also raw), so it never mixes units with its root.
   */
  allocations: Record<string, bigint>;
}

/**
 * Validate a candidate checkpoint against the state it replaces. This is the
 * rule the covenant enforces on chain; running it here lets the SDK refuse to
 * build a transition the node would reject.
 */
export function assertFactoryCheckpointTransition(
  before: FactoryCheckpointSnapshot,
  after: FactoryCheckpointSnapshot,
): void {
  if (after.address !== before.address) {
    throw new Error('factory checkpoint must stay at the same script address');
  }
  if (after.tokenId !== before.tokenId) {
    throw new Error('factory checkpoint must preserve the token');
  }
  if (after.totalValue !== before.totalValue) {
    throw new Error('factory checkpoint must conserve the factory value');
  }
  // OMN-207: the covenant pins STATE(103) and requires the sequence to advance
  // by exactly one (`INC(PREVSTATE(104))`). Modelling a looser rule certified
  // checkpoints the funded script rejects — and hid a lowered escape clock.
  if (after.escapeBlock !== before.escapeBlock) {
    throw new Error(
      `factory checkpoint must preserve the escape clock (${before.escapeBlock} → ${after.escapeBlock})`,
    );
  }
  if (after.sequence !== before.sequence + 1n) {
    throw new Error(
      `factory checkpoint sequence ${after.sequence} must advance by exactly one from ${before.sequence}`,
    );
  }
  if (after.partyRoot !== before.partyRoot) {
    throw new Error('factory checkpoint must preserve the committed party set');
  }
  const beforeKeys = Object.keys(before.allocations).sort();
  const afterKeys = Object.keys(after.allocations).sort();
  if (beforeKeys.join(',') !== afterKeys.join(',')) {
    throw new Error('factory checkpoint must preserve the participant set');
  }
  let sum = 0n;
  for (const key of afterKeys) {
    if (after.allocations[key] < 0n) throw new Error(`allocation for ${key} must be non-negative`);
    sum += after.allocations[key];
  }
  if (sum !== after.totalValue) {
    throw new Error(`factory checkpoint allocations (${sum}) do not conserve ${after.totalValue}`);
  }
  if (after.balanceRoot !== computeFactoryBalanceRoot(after.allocations)) {
    throw new Error('factory checkpoint balance root does not commit the new allocations');
  }
}

/** Snapshot helper for the state a checkpoint would produce. */
export function factoryCheckpointSnapshot(
  checkpoint: FactoryCheckpoint,
  participants: FactoryParticipant[],
): FactoryCheckpointSnapshot {
  const allocations: Record<string, bigint> = {};
  participants.forEach((party, index) => {
    const variable = checkpoint.stateVariables.find(
      (entry) => entry.port === FACTORY_BALANCE_PORT_BASE + index,
    );
    // R2-FAC-6: the ports carry raw atoms, so the snapshot does too — and its
    // `totalValue` is the raw output amount, so the two conserve.
    allocations[party.partyId] = BigInt((variable?.value ?? 0n) as string | bigint);
  });
  return {
    address: checkpoint.output.address,
    tokenId: checkpoint.output.tokenId,
    totalValue: checkpoint.output.amount,
    sequence: checkpoint.sequence,
    escapeBlock: checkpoint.escapeBlock,
    partyRoot: checkpoint.partyRoot,
    balanceRoot: checkpoint.balanceRoot,
    allocations,
  };
}
