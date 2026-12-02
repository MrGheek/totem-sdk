/**
 * omnia/composition-planner.ts — RFC-085 P1 same-channel composition.
 *
 * A reference "meter + treasury + payment" composition: one program unit that
 * consumes a meter observation, validates a treasury spend cap, and applies a
 * debit/credit to the channel balances — all-or-nothing (no partial mutation).
 *
 * Pure: no chain I/O. The caller turns the returned effects + new state into a
 * program transaction and co-signs it; if any check fails this throws and
 * nothing is signed.
 */

import type { ProgramTransition, SignedChannelState, StateValue } from './types.js';
import {
  getStateBigInt,
  getStateString,
  programAmountState,
  programNumberState,
  programStringState,
} from './state-vars.js';

/**
 * R2-SIGN-10: state ports that make the composition's replay guard part of the
 * signed state. Before this, the guard (`lastObservationId`) lived only in a
 * caller-supplied object, so a replayed observation could only be caught by an
 * unsigned local value — the signature said nothing about which observations
 * had been consumed.
 *
 * 190–192 are outside every built-in program's reservation block.
 */
export const COMPOSITION_READING_PORT = 190;
export const COMPOSITION_OBSERVATION_PORT = 191;
export const COMPOSITION_CAP_PORT = 192;

/** Action carried by the composed transition inside the signed state. */
export const COMPOSITION_ACTION = 'compose_meter_treasury';

/** A single economic effect of the composed transition. */
export interface CompositionEffect {
  kind: 'debit' | 'credit';
  party: string;
  amount: bigint;
}

export interface MeterTreasuryConfig {
  /** Meter program id (manifest `id`) providing the reading + rate. */
  meterId: string;
  /** Treasury program id enforcing the remaining spend cap. */
  treasuryId: string;
  /** Charge per unit of meter reading delta. */
  rate: bigint;
  /** Party charged (meter payer) and credited (resource provider). */
  payerPartyId: string;
  payeePartyId: string;
}

export interface MeterTreasuryState {
  /** Last accepted meter reading (monotonic). */
  lastReading: bigint;
  /** Last accepted observation id (replay guard). */
  lastObservationId: string | null;
  /** Treasury remaining spend cap (in atoms). */
  remainingCap: bigint;
}

export interface MeterObservation {
  /** Stable observation identity — a repeated id is a replay, not a new charge. */
  observationId: string;
  reading: bigint;
}

export interface MeterTreasuryPlan {
  charge: bigint;
  effects: CompositionEffect[];
  newBalances: Record<string, bigint>;
  newState: MeterTreasuryState;
  /**
   * R2-SIGN-10: the composed transition, as a canonical `ProgramTransition`
   * (with an `action`). It can be carried by `SignedChannelState.programTransition`
   * and therefore covered by the update digest. The old shape had no action, so
   * `canonicalizeProgramTransition` rejected it and the plan could never be
   * bound into the signed state at all.
   */
  transition: ProgramTransition;
  /**
   * R2-SIGN-10: the state variables that commit `newState` — including the
   * observation id — so the replay guard is signed rather than local.
   */
  stateVariables: StateValue[];
}

/** An empty composition state, for a channel that has never composed. */
export function emptyMeterTreasuryState(): MeterTreasuryState {
  return { lastReading: 0n, lastObservationId: null, remainingCap: 0n };
}

/** The signed state variables for a composition state (R2-SIGN-10). */
export function compositionStateVariables(state: MeterTreasuryState): StateValue[] {
  return [
    programNumberState(COMPOSITION_READING_PORT, state.lastReading),
    programStringState(COMPOSITION_OBSERVATION_PORT, state.lastObservationId ?? ''),
    programAmountState(COMPOSITION_CAP_PORT, state.remainingCap),
  ];
}

/**
 * Recover the composition state — including the replay guard — from a signed
 * state's variables. A caller must plan against *this*, not against a local
 * copy, or a replay can be hidden behind an unsigned value.
 */
export function readCompositionState(
  state: Pick<SignedChannelState, 'stateVariables'> | null | undefined,
): MeterTreasuryState {
  const observation = getStateString(state, COMPOSITION_OBSERVATION_PORT, '');
  return {
    lastReading: getStateBigInt(state, COMPOSITION_READING_PORT, 0n),
    lastObservationId: observation === '' ? null : observation,
    remainingCap: getStateBigInt(state, COMPOSITION_CAP_PORT, 0n),
  };
}

/**
 * Verify a plan against the signed state before it is signed.
 *
 * R2-SIGN-10: the replay guard is only sound when it is checked against the
 * *committed* observation id and reading. Throws when the plan was computed from
 * a different state, when the observation was already accepted, or when the
 * variables it asks to sign are not the ones it returns.
 */
export function verifyCompositionPlan(
  plan: MeterTreasuryPlan,
  signedState: Pick<SignedChannelState, 'stateVariables'> | null | undefined,
): void {
  const committed = readCompositionState(signedState);
  const inputs = plan.transition.inputs ?? {};
  const fromReading = BigInt(String(inputs.fromReading ?? 0n));
  const observationId = String(inputs.observationId ?? '');
  if (observationId === '') throw new Error('composition: transition has no observation id');
  if (fromReading !== committed.lastReading) {
    throw new Error(
      `composition: plan starts at reading ${fromReading} but the signed state commits ${committed.lastReading}`,
    );
  }
  if (committed.lastObservationId === observationId) {
    throw new Error(`composition: observation ${observationId} was already committed (replay)`);
  }
  const expected = compositionStateVariables(plan.newState);
  if (!stateValuesMatch(expected, plan.stateVariables)) {
    throw new Error('composition: plan state variables do not describe its new state');
  }
}

function stateValuesMatch(a: StateValue[], b: StateValue[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((value, index) => {
    const other = b[index];
    return value.port === other.port
      && value.type === other.type
      && String(value.value) === String(other.value)
      && (value.scale ?? 0) === (other.scale ?? 0);
  });
}

/**
 * Plan a meter→treasury→payment composition.
 *
 * Replay guard: an observation id already accepted yields a zero charge with
 * unchanged balances/state. Otherwise the meter delta × rate is charged,
 * validated against the treasury cap, and applied atomically to the balances.
 * Any failure throws before returning — no partial mutation.
 */
export function planMeterTreasuryComposition(params: {
  config: MeterTreasuryConfig;
  state: MeterTreasuryState;
  observation: MeterObservation;
  balances: Record<string, bigint>;
}): MeterTreasuryPlan {
  const { config, state, observation, balances } = params;
  const transition: ProgramTransition = {
    action: COMPOSITION_ACTION,
    inputs: {
      meterId: config.meterId,
      treasuryId: config.treasuryId,
      observationId: observation.observationId,
      fromReading: state.lastReading,
      toReading: observation.reading,
    },
  };

  // Replay guard — an already-accepted observation is idempotent (no charge).
  if (state.lastObservationId === observation.observationId) {
    return {
      charge: 0n,
      effects: [],
      newBalances: { ...balances },
      newState: state,
      transition,
      stateVariables: compositionStateVariables(state),
    };
  }

  // Meter: monotonic reading; charge = delta × rate.
  const delta = observation.reading - state.lastReading;
  if (delta < 0n) {
    throw new Error('meter: reading decreased (monotonicity violation)');
  }
  const charge = delta * config.rate;

  // Treasury: the charge must not exceed the remaining cap.
  if (charge > state.remainingCap) {
    throw new Error(`treasury: charge ${charge} exceeds remaining cap ${state.remainingCap}`);
  }

  // Payment: apply the debit/credit to a COPY (never mutate caller state).
  if (!(config.payerPartyId in balances) || !(config.payeePartyId in balances)) {
    throw new Error('payment: unknown party');
  }
  if ((balances[config.payerPartyId] ?? 0n) < charge) {
    throw new Error(`payment: charge ${charge} exceeds the payer balance`);
  }
  const newBalances: Record<string, bigint> = { ...balances };
  newBalances[config.payerPartyId] -= charge;
  newBalances[config.payeePartyId] += charge;

  // Conservation: total balances are unchanged (debit == credit; no fee here).
  const totalBefore = Object.values(balances).reduce((sum, v) => sum + v, 0n);
  const totalAfter = Object.values(newBalances).reduce((sum, v) => sum + v, 0n);
  if (totalBefore !== totalAfter) {
    throw new Error('payment: conservation violated');
  }

  const newState: MeterTreasuryState = {
    lastReading: observation.reading,
    lastObservationId: observation.observationId,
    remainingCap: state.remainingCap - charge,
  };

  return {
    charge,
    effects: [
      { kind: 'debit', party: config.payerPartyId, amount: charge },
      { kind: 'credit', party: config.payeePartyId, amount: charge },
    ],
    newBalances,
    newState,
    transition: {
      ...transition,
      inputs: {
        ...transition.inputs,
        charge,
      },
    },
    stateVariables: compositionStateVariables(newState),
  };
}
