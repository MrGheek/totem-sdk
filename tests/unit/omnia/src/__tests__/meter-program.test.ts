/**
 * OMN-134 — a meter reading must not choose its own price.
 */

import {
  MeterProgram,
  METER_READING_PORT,
  METER_USAGE_DELTA_PORT,
  METER_UNIT_PRICE_PORT,
  METER_PAYMENT_PORT,
} from '../../../../../packages/omnia/src/program.js';

function state(
  balances: Record<string, bigint>,
  reading: bigint,
  usage: bigint,
  unitPrice: bigint,
  payment: bigint,
) {
  return {
    balances,
    stateVariables: [
      { port: METER_READING_PORT, value: reading, type: 'number' as const },
      { port: METER_USAGE_DELTA_PORT, value: usage, type: 'number' as const },
      { port: METER_UNIT_PRICE_PORT, value: unitPrice, type: 'number' as const, scale: 44 },
      { port: METER_PAYMENT_PORT, value: payment, type: 'number' as const, scale: 44 },
    ],
  };
}

const channel = { parties: [{ partyId: 'payer' }, { partyId: 'payee' }] } as never;

describe('meter program (OMN-134)', () => {
  test('accepts a reading at the agreed price', () => {
    const verdict = MeterProgram.validateTransition!({
      channel,
      previousState: state({ payer: 1000n, payee: 0n }, 100n, 0n, 2n, 0n) as never,
      nextState: state({ payer: 980n, payee: 20n }, 110n, 10n, 2n, 20n) as never,
      transition: { action: 'record_reading', inputs: { reading: '110' } } as never,
    });
    expect(verdict.valid).toBe(true);
  });

  test('rejects a reading that changes the price', () => {
    const verdict = MeterProgram.validateTransition!({
      channel,
      previousState: state({ payer: 1000n, payee: 0n }, 100n, 0n, 2n, 0n) as never,
      nextState: state({ payer: 970n, payee: 30n }, 110n, 10n, 3n, 30n) as never,
      transition: { action: 'record_reading', inputs: { reading: '110', unitPrice: '3' } } as never,
    });
    expect(verdict).toEqual({ valid: false, error: expect.stringMatching(/changed outside set_price/) });
  });

  test('rejects a negative price', () => {
    const verdict = MeterProgram.validateTransition!({
      channel,
      previousState: state({ payer: 1000n, payee: 0n }, 100n, 0n, 0n, 0n) as never,
      nextState: state({ payer: 1010n, payee: -10n }, 110n, 10n, -1n, -10n) as never,
      transition: { action: 'record_reading', inputs: { reading: '110', unitPrice: '-1' } } as never,
    });
    expect(verdict.valid).toBe(false);
  });

  test('allows an explicit price change that moves no value', () => {
    const verdict = MeterProgram.validateTransition!({
      channel,
      previousState: state({ payer: 1000n, payee: 0n }, 100n, 0n, 2n, 0n) as never,
      nextState: state({ payer: 1000n, payee: 0n }, 100n, 0n, 5n, 0n) as never,
      transition: { action: 'set_price', inputs: { unitPrice: '5' } } as never,
    });
    expect(verdict.valid).toBe(true);
  });

  test('rejects a price change that moves value', () => {
    const verdict = MeterProgram.validateTransition!({
      channel,
      previousState: state({ payer: 1000n, payee: 0n }, 100n, 0n, 2n, 0n) as never,
      nextState: state({ payer: 900n, payee: 100n }, 100n, 0n, 5n, 0n) as never,
      transition: { action: 'set_price', inputs: { unitPrice: '5' } } as never,
    });
    expect(verdict).toEqual({ valid: false, error: expect.stringMatching(/cannot move value/) });
  });
});
