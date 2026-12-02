/**
 * RFC-085 §5 composition fixture: meter (10→15 @ rate 3) + treasury (cap 20)
 * over parties A=50, B=0 → charge 15, A=35/B=15, cap 5.
 *
 * Also pins the rejections: replay (same observation id → no charge), reading
 * decrease, cap exceeded, unknown party, and no partial mutation on failure.
 */

import {
  COMPOSITION_ACTION,
  compositionStateVariables,
  planMeterTreasuryComposition,
  readCompositionState,
  verifyCompositionPlan,
} from '../composition-planner.js';
import { canonicalizeProgramTransition } from '../transition.js';
import type {
  MeterTreasuryConfig,
  MeterTreasuryState,
} from '../composition-planner.js';

const config: MeterTreasuryConfig = {
  meterId: 'meter',
  treasuryId: 'treasury',
  rate: 3n,
  payerPartyId: 'A',
  payeePartyId: 'B',
};

function state(overrides: Partial<MeterTreasuryState> = {}): MeterTreasuryState {
  return { lastReading: 10n, lastObservationId: null, remainingCap: 20n, ...overrides };
}

describe('planMeterTreasuryComposition — RFC-085 §5 fixture', () => {
  it('charges (15-10)*3 = 15 and updates balances/cap', () => {
    const plan = planMeterTreasuryComposition({
      config,
      state: state(),
      observation: { observationId: 'obs-1', reading: 15n },
      balances: { A: 50n, B: 0n },
    });
    expect(plan.charge).toBe(15n);
    expect(plan.newBalances).toEqual({ A: 35n, B: 15n });
    expect(plan.newState).toEqual({ lastReading: 15n, lastObservationId: 'obs-1', remainingCap: 5n });
    expect(plan.effects).toEqual([
      { kind: 'debit', party: 'A', amount: 15n },
      { kind: 'credit', party: 'B', amount: 15n },
    ]);
    expect(plan.transition).toEqual({
      action: COMPOSITION_ACTION,
      inputs: {
        meterId: 'meter',
        treasuryId: 'treasury',
        observationId: 'obs-1',
        fromReading: 10n,
        toReading: 15n,
        charge: 15n,
      },
    });
  });

  // R2-SIGN-10: the composed transition must be bindable into the signed state,
  // and the replay guard must be part of the signed state rather than a local
  // caller value.
  it('returns a canonical transition the signed state can carry (R2-SIGN-10)', () => {
    const plan = planMeterTreasuryComposition({
      config,
      state: state(),
      observation: { observationId: 'obs-1', reading: 15n },
      balances: { A: 50n, B: 0n },
    });
    const canonical = canonicalizeProgramTransition(plan.transition);
    expect(canonical?.action).toBe(COMPOSITION_ACTION);
    expect(canonical?.inputs?.observationId).toBe('obs-1');
  });

  it('commits the replay guard into signed state variables (R2-SIGN-10)', () => {
    const plan = planMeterTreasuryComposition({
      config,
      state: state(),
      observation: { observationId: 'obs-1', reading: 15n },
      balances: { A: 50n, B: 0n },
    });
    const signedState = { stateVariables: plan.stateVariables };
    // The variables round-trip the whole guard, including the observation id.
    expect(readCompositionState(signedState)).toEqual(plan.newState);
    // The plan is valid against the state it was planned from ...
    expect(() => verifyCompositionPlan(plan, { stateVariables: compositionStateVariables(state()) })).not.toThrow();
    // ... a replay of the committed observation is not (even though the
    // planner itself treats it as an idempotent zero charge).
    const replay = planMeterTreasuryComposition({
      config,
      state: readCompositionState(signedState),
      observation: { observationId: 'obs-1', reading: 15n },
      balances: plan.newBalances,
    });
    expect(replay.charge).toBe(0n);
    expect(() => verifyCompositionPlan(replay, signedState)).toThrow(/already committed/);

    const next = planMeterTreasuryComposition({
      config,
      state: readCompositionState(signedState),
      observation: { observationId: 'obs-2', reading: 16n },
      balances: plan.newBalances,
    });
    expect(() => verifyCompositionPlan(next, signedState)).not.toThrow();
  });

  it('rejects a plan computed from a different committed reading (R2-SIGN-10)', () => {
    const plan = planMeterTreasuryComposition({
      config,
      state: state(),
      observation: { observationId: 'obs-1', reading: 15n },
      balances: { A: 50n, B: 0n },
    });
    const stale = {
      stateVariables: [
        { port: 190, value: 12n, type: 'number' as const },
        { port: 191, value: 'obs-0', type: 'string' as const },
        { port: 192, value: 20n, type: 'number' as const, scale: 44 },
      ],
    };
    expect(() => verifyCompositionPlan(plan, stale)).toThrow(/signed state commits 12/);
  });

  it('is idempotent for a repeated observation id (no double charge)', () => {
    const initial = state({ lastReading: 15n, lastObservationId: 'obs-1', remainingCap: 5n });
    const plan = planMeterTreasuryComposition({
      config,
      state: initial,
      observation: { observationId: 'obs-1', reading: 15n },
      balances: { A: 35n, B: 15n },
    });
    expect(plan.charge).toBe(0n);
    expect(plan.effects).toEqual([]);
    expect(plan.newBalances).toEqual({ A: 35n, B: 15n });
    expect(plan.newState).toEqual(initial);
  });

  it('rejects a decreased meter reading', () => {
    expect(() => planMeterTreasuryComposition({
      config,
      state: state({ lastReading: 15n }),
      observation: { observationId: 'obs-2', reading: 14n },
      balances: { A: 35n, B: 15n },
    })).toThrow(/decreased/);
  });

  it('rejects a charge above the remaining cap', () => {
    expect(() => planMeterTreasuryComposition({
      config,
      state: state({ remainingCap: 14n }),
      observation: { observationId: 'obs-2', reading: 15n }, // charge 15 > cap 14
      balances: { A: 50n, B: 0n },
    })).toThrow(/exceeds remaining cap/);
  });

  it('rejects an unknown party', () => {
    expect(() => planMeterTreasuryComposition({
      config,
      state: state(),
      observation: { observationId: 'obs-2', reading: 12n },
      balances: { A: 50n }, // B missing
    })).toThrow(/unknown party/);
  });

  it('does not mutate caller state on failure (no partial mutation)', () => {
    const balances = { A: 50n, B: 0n };
    const s = state({ remainingCap: 14n });
    expect(() => planMeterTreasuryComposition({
      config,
      state: s,
      observation: { observationId: 'obs-2', reading: 15n },
      balances,
    })).toThrow();
    expect(balances).toEqual({ A: 50n, B: 0n });
    expect(s).toEqual({ lastReading: 10n, lastObservationId: null, remainingCap: 14n });
  });

  it('preserves conservation across a successful charge', () => {
    const plan = planMeterTreasuryComposition({
      config,
      state: state(),
      observation: { observationId: 'obs-1', reading: 15n },
      balances: { A: 50n, B: 0n },
    });
    const total = (m: Record<string, bigint>) => Object.values(m).reduce((s, v) => s + v, 0n);
    expect(total(plan.newBalances)).toBe(50n);
  });
});
