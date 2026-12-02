/**
 * R2 audit round 2 — omnia witness / program / state-variable findings.
 *
 * Real modules, no chain I/O.
 *
 *   R2-WIT-5  — MembershipProgram dividends moved no value
 *   R2-WIT-6  — stateVariablesEqual ignored the MiniNumber scale
 *   R2-WIT-7  — closePackageSignatureBytes defaulted to object insertion order
 *   R2-WIT-8  — validateChannelStateWithKissvm paid publicKeyDigest (burn class)
 *   R2-WIT-9  — toEnhancedBuildParams put the script in coinProofHex
 *   R2-SIGN-11 — the registry-root port collided with the HTLC hashlock (140)
 */

import { wotsAddressData } from '@totemsdk/core';
import {
  HTLC_CLAIMED_PORT,
  HTLC_HASHLOCK_PORT,
  HTLC_LOCKED_AMOUNT_PORT,
  HTLC_PREIMAGE_PORT,
  HTLC_TIMEOUT_BLOCK_PORT,
  MEMBERSHIP_DIVIDEND_POOL_PORT,
  MEMBERSHIP_MEMBER_ROOT_PORT,
  MEMBERSHIP_PAYOUT_SEQUENCE_PORT,
  MembershipProgram,
} from '../program';
import { REGISTRY_ROOT_STATE_PORT } from '../registry-anchor';
import { programAmountState, programHexState, programNumberState } from '../state-vars';
import { stateVariablesEqual, toEnhancedBuildParams } from '../transactions';
import { validateChannelStateWithKissvm } from '../kissvm';
import { closePackageSignatureBytes } from '../witness';
import type {
  ChannelParticipant,
  OmniaChannel,
  SignedChannelState,
  StateValue,
} from '../types';

const ALICE_PKD = 'aabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccdd';
const BOB_PKD = '1122334411223344112233441122334411223344112233441122334411223344';
const alice: ChannelParticipant = { partyId: 'alice', publicKeyDigest: ALICE_PKD, addressIndex: 0 };
const bob: ChannelParticipant = { partyId: 'bob', publicKeyDigest: BOB_PKD, addressIndex: 1 };

function membershipState(
  balances: Record<string, bigint>,
  pool: bigint,
  payout: bigint,
): SignedChannelState {
  return {
    sequence: 1,
    balances,
    pendingHTLCs: [],
    stateVariables: [
      programHexState(MEMBERSHIP_MEMBER_ROOT_PORT, 'abcd'),
      programAmountState(MEMBERSHIP_DIVIDEND_POOL_PORT, pool),
      programNumberState(MEMBERSHIP_PAYOUT_SEQUENCE_PORT, payout),
    ],
    transactionHex: '0x00',
    signatures: {},
    signingIndices: {},
  } as SignedChannelState;
}

describe('R2-WIT-5 MembershipProgram dividends move value', () => {
  const unmoved = membershipState({ alice: 1000n, bob: 0n }, 0n, 0n);

  test('rejects a mint that only writes the pool port', () => {
    const verdict = MembershipProgram.validateTransition!({
      previousState: unmoved,
      nextState: membershipState({ alice: 1000n, bob: 0n }, 100n, 0n),
      transition: { action: 'mint_dividend', inputs: { amount: 100n } },
    });
    expect(verdict).toEqual({
      valid: false,
      error: expect.stringMatching(/must move the amount between parties/),
    });
  });

  test('accepts a mint that transfers the amount into the pool claim', () => {
    const verdict = MembershipProgram.validateTransition!({
      previousState: unmoved,
      nextState: membershipState({ alice: 900n, bob: 100n }, 100n, 0n),
      transition: { action: 'mint_dividend', inputs: { amount: 100n } },
    });
    expect(verdict.valid).toBe(true);
  });

  test('rejects a payout that empties the pool without paying anyone', () => {
    const pooled = membershipState({ alice: 900n, bob: 100n }, 100n, 0n);
    const verdict = MembershipProgram.validateTransition!({
      previousState: pooled,
      nextState: membershipState({ alice: 900n, bob: 100n }, 0n, 1n),
      transition: { action: 'pay_dividend', inputs: { payoutSequence: 1n } },
    });
    expect(verdict).toEqual({
      valid: false,
      error: expect.stringMatching(/must distribute the pool between parties/),
    });
  });

  test('accepts a payout that distributes exactly the recorded pool', () => {
    const pooled = membershipState({ alice: 900n, bob: 100n }, 100n, 0n);
    const verdict = MembershipProgram.validateTransition!({
      previousState: pooled,
      nextState: membershipState({ alice: 1000n, bob: 0n }, 0n, 1n),
      transition: { action: 'pay_dividend', inputs: { payoutSequence: 1n } },
    });
    expect(verdict.valid).toBe(true);
  });
});

describe('R2-WIT-6 state variable scale is part of equality', () => {
  test('two number variables with different MiniNumber scales are not equal', () => {
    const scaled: StateValue[] = [{ port: 130, value: 600n, type: 'number', scale: 44 }];
    const unscaled: StateValue[] = [{ port: 130, value: 600n, type: 'number' }];
    expect(stateVariablesEqual(scaled, scaled)).toBe(true);
    expect(stateVariablesEqual(scaled, unscaled)).toBe(false);
  });
});

describe('R2-WIT-7 close-package witness order', () => {
  const state = {
    closePackage: {
      update: {
        signatures: { bob: new Uint8Array([2]), alice: new Uint8Array([1]) },
      },
      settlement: {
        signatures: { bob: new Uint8Array([2]), alice: new Uint8Array([1]) },
      },
    },
  } as unknown as SignedChannelState;

  test('returns signatures in the channel party order, not insertion order', () => {
    expect(closePackageSignatureBytes(state, 'update', ['alice', 'bob'])).toEqual([
      new Uint8Array([1]),
      new Uint8Array([2]),
    ]);
  });

  test('refuses to guess an order when none is supplied', () => {
    expect(() => (closePackageSignatureBytes as unknown as (
      value: SignedChannelState,
      tx: 'update' | 'settlement',
      order?: string[],
    ) => Uint8Array[])(state, 'update')).toThrow(/party order/);
  });

  test('refuses to drop a party that has no signature', () => {
    expect(() => closePackageSignatureBytes(state, 'update', ['alice', 'carol']))
      .toThrow(/no update signature for party carol/);
  });
});

describe('R2-WIT-8 KISSVM settlement defaults to the agreed payout address', () => {
  test('pays the WOTS address data derived from the party key, not the digest', () => {
    const payout = wotsAddressData(alice.publicKeyDigest);
    const payoutLiteral = /^0x/i.test(payout) ? payout : `0x${payout}`;
    const fundingScript = `RETURN VERIFYOUT(0 ${payoutLiteral} 600 0x00 FALSE)`;
    const channel = {
      channelId: '0x' + 'ab'.repeat(32),
      fundingTxId: '0x' + 'ef'.repeat(32),
      fundingCoinId: '0x' + 'cc'.repeat(32),
      fundingScript,
      programId: 'eltoo-payment',
      programVersion: 1,
      fundingAddress: '0x' + 'dd'.repeat(32),
      tokenId: '0x00',
      tokenScale: 0,
      totalValue: 1000n,
      parties: [alice, bob],
      balances: { alice: 600n, bob: 400n },
      pendingHTLCs: [],
      currentSequence: 1,
      latestState: null,
      stateLog: [],
      status: 'active',
      channelType: 'direct',
      createdAt: 1,
      updatedAt: 1,
    } as unknown as OmniaChannel;
    const state = {
      sequence: 1,
      balances: { alice: 600n, bob: 400n },
      pendingHTLCs: [],
      stateVariables: [],
      transactionHex: '',
      signatures: {},
      signingIndices: {},
    } as unknown as SignedChannelState;

    expect(validateChannelStateWithKissvm(channel, state, { settlement: true, block: 1 }))
      .toEqual({ valid: true });
  });
});

describe('R2-WIT-9 EnhancedBuildParams bridge', () => {
  test('carries the spending script in the descriptor, never in coinProofHex', () => {
    const params = toEnhancedBuildParams({
      type: 'update',
      inputs: [{
        coinId: '0x' + 'cc'.repeat(32),
        address: '0x' + 'dd'.repeat(32),
        amount: 1000n,
        tokenId: '0x00',
        scriptHex: 'RETURN SIGNEDBY(0xabc)',
      }],
      outputs: [{
        address: '0x' + 'dd'.repeat(32),
        amount: 1000n,
        tokenId: '0x00',
        storeState: true,
        stateVariables: [],
      }],
      storeState: true,
      stateVariables: [],
    });
    const input = params.inputs[0] as unknown as {
      scriptDescriptor: { scriptType: string; script: string };
      coinProofHex?: string;
    };
    expect(input.scriptDescriptor.script).toBe('RETURN SIGNEDBY(0xabc)');
    expect(input.scriptDescriptor.scriptType).toBe('custom');
    expect(input.coinProofHex).toBeUndefined();
  });
});

describe('R2-SIGN-11 port ownership', () => {
  test('the registry root does not share a port with the HTLC hashlock', () => {
    const htlcPorts = [
      HTLC_HASHLOCK_PORT,
      HTLC_LOCKED_AMOUNT_PORT,
      HTLC_TIMEOUT_BLOCK_PORT,
      HTLC_CLAIMED_PORT,
      HTLC_PREIMAGE_PORT,
    ];
    expect(htlcPorts).toContain(140);
    expect(htlcPorts).not.toContain(REGISTRY_ROOT_STATE_PORT);
    const lowest = Math.min(...htlcPorts);
    const highest = Math.max(...htlcPorts);
    expect(REGISTRY_ROOT_STATE_PORT >= lowest && REGISTRY_ROOT_STATE_PORT <= highest).toBe(false);
  });
});
