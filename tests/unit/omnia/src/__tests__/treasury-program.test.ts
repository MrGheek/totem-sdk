/**
 * OMN-139 — the treasury spend cap must be bound to a real transfer.
 */

import {
  TreasuryProgram,
  TREASURY_SPEND_CAP_PORT,
  TREASURY_SPENT_PORT,
  TREASURY_OUTCOME_PROOF_ID_PORT,
} from '../../../../../packages/omnia/src/program.js';

function state(
  balances: Record<string, bigint>,
  cap: bigint,
  spent: bigint,
  proof = 'gov-1',
) {
  return {
    balances,
    stateVariables: [
      { port: TREASURY_SPEND_CAP_PORT, value: cap, type: 'number' as const, scale: 44 },
      { port: TREASURY_SPENT_PORT, value: spent, type: 'number' as const, scale: 44 },
      { port: TREASURY_OUTCOME_PROOF_ID_PORT, value: proof, type: 'string' as const },
    ],
  };
}

describe('treasury program (OMN-139)', () => {
  test('accepts a spend that moves exactly the counted amount', () => {
    const verdict = TreasuryProgram.validateTransition!({
      previousState: state({ a: 1000n, b: 0n }, 10n, 0n) as never,
      nextState: state({ a: 999n, b: 1n }, 10n, 1n) as never,
      transition: { action: 'spend', inputs: { amount: '1' } } as never,
    });
    expect(verdict.valid).toBe(true);
  });

  test('rejects a spend whose balance delta does not match the counter', () => {
    const verdict = TreasuryProgram.validateTransition!({
      previousState: state({ a: 1000n, b: 0n }, 10n, 0n) as never,
      // 1 counted, 998 actually moved.
      nextState: state({ a: 2n, b: 998n }, 10n, 1n) as never,
      transition: { action: 'spend', inputs: { amount: '1' } } as never,
    });
    expect(verdict).toEqual({ valid: false, error: expect.stringMatching(/move the amount/) });
  });

  test('rejects a spend that changes the cap', () => {
    const verdict = TreasuryProgram.validateTransition!({
      previousState: state({ a: 1000n, b: 0n }, 10n, 0n) as never,
      nextState: state({ a: 999n, b: 1n }, 100n, 1n) as never,
      transition: { action: 'spend', inputs: { amount: '1' } } as never,
    });
    expect(verdict.valid).toBe(false);
  });

  test('rejects a cap increase without an outcome proof', () => {
    const verdict = TreasuryProgram.validateTransition!({
      previousState: state({ a: 1000n, b: 0n }, 10n, 5n, 'gov-1') as never,
      nextState: state({ a: 1000n, b: 0n }, 50n, 0n, '') as never,
      transition: { action: 'rotate_snapshot', inputs: { spendCap: '50' } } as never,
    });
    expect(verdict).toEqual({ valid: false, error: expect.stringMatching(/cap increase requires/) });
  });
});
