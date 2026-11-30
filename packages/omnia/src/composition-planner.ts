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
  /** The composed transition reference to bind into the signed state. */
  transition: {
    meterId: string;
    treasuryId: string;
    observationId: string;
    fromReading: bigint;
    toReading: bigint;
  };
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
  const transition = {
    meterId: config.meterId,
    treasuryId: config.treasuryId,
    observationId: observation.observationId,
    fromReading: state.lastReading,
    toReading: observation.reading,
  };

  // Replay guard — an already-accepted observation is idempotent (no charge).
  if (state.lastObservationId === observation.observationId) {
    return { charge: 0n, effects: [], newBalances: { ...balances }, newState: state, transition };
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

  return {
    charge,
    effects: [
      { kind: 'debit', party: config.payerPartyId, amount: charge },
      { kind: 'credit', party: config.payeePartyId, amount: charge },
    ],
    newBalances,
    newState: {
      lastReading: observation.reading,
      lastObservationId: observation.observationId,
      remainingCap: state.remainingCap - charge,
    },
    transition,
  };
}
