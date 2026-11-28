/**
 * vtxo/capital-transition.ts — RFC-086 capital lineage transition planner.
 *
 * A capital transition moves backing between representation kinds (L1, VTXO,
 * channel, pool-reserve) while preserving conservation. It is an *index of
 * independently verifiable claims*, not authority to spend: the planner
 * validates exact amounts, unique input nullifiers (no double-spend), and
 * conservation (inputs == outputs + fee). Spending an already-consumed
 * entitlement is rejected.
 */

import { hashCanonicalStrict } from '@totemsdk/core';

export type CapitalOutputKind = 'l1' | 'vtxo' | 'channel' | 'pool-reserve';

export type CapitalTransitionStatus =
  | 'proposed'
  | 'reserved'
  | 'signed'
  | 'pending'
  | 'enforceable'
  | 'retired'
  | 'unknown'
  | 'disputed'
  | 'reorged';

export interface CapitalInput {
  entitlementId: string;
  backingRef: string;
  amountAtoms: string;
}

export interface CapitalOutput {
  entitlementId: string;
  kind: CapitalOutputKind;
  ownerRoot: string;
  amountAtoms: string;
  exitPlanHash: string;
}

export interface CapitalTransitionV1 {
  version: 'capital-transition/v1';
  transitionId: string;
  networkId: string;
  assetId: string;
  epoch: string;
  inputs: CapitalInput[];
  outputs: CapitalOutput[];
  feeAtoms: string;
  authorizationDigest: string;
  expiryBlock: string;
}

const INT_DECIMAL = /^(0|[1-9][0-9]*)$/;

function toAtoms(value: string, field: string): bigint {
  if (!INT_DECIMAL.test(value)) {
    throw new Error(`capital-transition: ${field} must be a non-negative integer atom string`);
  }
  return BigInt(value);
}

/**
 * Unique input nullifier for a spend entitlement at an epoch. Spending the same
 * entitlement twice (same epoch) collides; a different epoch is a different
 * claim lineage.
 */
export function capitalNullifier(entitlementId: string, epoch: string): string {
  return hashCanonicalStrict('totem.vtxo.capital-nullifier.v1', { entitlementId, epoch });
}

/**
 * Plan a capital transition, validating:
 *  - unique entitlement ids within inputs and within outputs;
 *  - no input nullifier already consumed (double-spend);
 *  - exact conservation: sum(inputs) === sum(outputs) + fee.
 */
export function planCapitalTransition(params: {
  transitionId: string;
  networkId: string;
  assetId: string;
  epoch: string;
  inputs: readonly CapitalInput[];
  outputs: readonly CapitalOutput[];
  feeAtoms: string;
  authorizationDigest: string;
  expiryBlock: string;
  /** Nullifiers already consumed on-chain / by a prior enforceable transition. */
  consumedNullifiers?: ReadonlySet<string>;
}): CapitalTransitionV1 {
  const { inputs, outputs } = params;
  if (inputs.length === 0) throw new Error('capital-transition: at least one input is required');
  if (outputs.length === 0) throw new Error('capital-transition: at least one output is required');

  const seenInputs = new Set<string>();
  const consumed = params.consumedNullifiers ?? new Set<string>();
  let inputTotal = 0n;
  for (const input of inputs) {
    if (seenInputs.has(input.entitlementId)) {
      throw new Error(`capital-transition: duplicate input entitlement ${input.entitlementId}`);
    }
    seenInputs.add(input.entitlementId);
    const nullifier = capitalNullifier(input.entitlementId, params.epoch);
    if (consumed.has(nullifier)) {
      throw new Error(`capital-transition: entitlement ${input.entitlementId} already consumed (nullifier replay)`);
    }
    inputTotal += toAtoms(input.amountAtoms, `input ${input.entitlementId}`);
  }

  const seenOutputs = new Set<string>();
  let outputTotal = 0n;
  for (const output of outputs) {
    if (seenOutputs.has(output.entitlementId)) {
      throw new Error(`capital-transition: duplicate output entitlement ${output.entitlementId}`);
    }
    seenOutputs.add(output.entitlementId);
    outputTotal += toAtoms(output.amountAtoms, `output ${output.entitlementId}`);
  }

  const fee = toAtoms(params.feeAtoms, 'feeAtoms');
  if (inputTotal !== outputTotal + fee) {
    throw new Error(
      `capital-transition: conservation violated — inputs ${inputTotal} != outputs ${outputTotal} + fee ${fee}`,
    );
  }

  return {
    version: 'capital-transition/v1',
    transitionId: params.transitionId,
    networkId: params.networkId,
    assetId: params.assetId,
    epoch: params.epoch,
    inputs: inputs.map((i) => ({ ...i })),
    outputs: outputs.map((o) => ({ ...o })),
    feeAtoms: params.feeAtoms,
    authorizationDigest: params.authorizationDigest,
    expiryBlock: params.expiryBlock,
  };
}

/** The nullifiers this transition consumes (to be recorded when it becomes enforceable). */
export function consumedNullifiersOf(transition: CapitalTransitionV1): string[] {
  return transition.inputs.map((i) => capitalNullifier(i.entitlementId, transition.epoch));
}
