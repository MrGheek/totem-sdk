/**
 * R2 audit round 2 — omnia signing / channel / program findings.
 *
 * Real modules, no mocks beyond the chain/lease ports.
 *
 *   R2-SIGN-4 / R2-CH-4 / R2-SPL-6 — acceptChannel never read the funding coin's
 *                                     STATE(103) domain (OMN-160)
 *   R2-SIGN-5 — the local signing path never ran the program validator;
 *               recordMeterReading charged at a caller-supplied price
 *   R2-CH-3  — a peer-chosen sequence jump consumed the whole WOTS budget
 *   R2-CH-5  — a post-broadcast opening failure was classified retryable
 *   R2-WIT-3 — Treasury `configure` skipped the `rotate_snapshot` guards
 *   R2-WIT-4 — injected programs discarded `contestDelayBlocks`
 */

import { atomsToAmount } from '@totemsdk/core';
import type { WotsLeaseProvider } from '@totemsdk/wots-lease';
import { acceptChannel, buildChannelOpening, finalizeChannelOpening } from '../channel';
import { _resetChannelWatermarks } from '../guards';
import { signState, validateStateForCoSign } from '../sign';
import { buildStateUpdate } from '../sign';
import { buildEltooScript, deriveChannelDomain, scriptAddress } from '../script';
import { STATE_DOMAIN_PORT, STATE_SEQUENCE_PORT } from '../transactions';
import { ChannelFundingPublishedError, SequenceJumpError } from '../errors';
import { recordMeterReading } from '../meter';
import {
  AssetProgram,
  CounterProgram,
  HTLCPaymentProgram,
  MembershipProgram,
  MeterProgram,
  METER_PROGRAM_ID,
  METER_READING_PORT,
  METER_UNIT_PRICE_PORT,
  TreasuryProgram,
  TREASURY_MEMBERSHIP_SNAPSHOT_HASH_PORT,
  TREASURY_OUTCOME_PROOF_ID_PORT,
  TREASURY_SPEND_CAP_PORT,
  TREASURY_SPENT_PORT,
  VaultProgram,
} from '../program';
import { programNumberState, programStringState } from '../state-vars';
import type { ChannelParticipant, ChannelProposal, ChannelSigner, OmniaChannel, SignedChannelState } from '../types';

const ALICE_PKD = 'aabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccdd';
const BOB_PKD = '1122334411223344112233441122334411223344112233441122334411223344';

const alice: ChannelParticipant = { partyId: 'alice', publicKeyDigest: ALICE_PKD, addressIndex: 0 };
const bob: ChannelParticipant = { partyId: 'bob', publicKeyDigest: BOB_PKD, addressIndex: 1 };

const FUNDING_COIN_ID = '0x' + 'cc'.repeat(32);
const FUNDING_COIN_ADDRESS = '0x' + 'dd'.repeat(32);

function makeLeaseProvider(): WotsLeaseProvider {
  let counter = 0;
  return {
    reserveKeyUse: async () => {
      counter += 1;
      return {
        reservationId: `res-${counter}`,
        indices: { addressIndex: 0, l1: 0, l2: counter % 64 },
        expiresAt: Date.now() + 60_000,
      };
    },
    commitKeyUse: async () => {},
    burnReservation: async () => {},
  } as unknown as WotsLeaseProvider;
}

function makeSigner(partyId: string, pkd: string): ChannelSigner {
  return {
    publicKeyDigest: pkd,
    sign: async () => {
      const signature = new Uint8Array(1088);
      signature.set(Buffer.from(partyId, 'utf8').subarray(0, 8));
      return signature;
    },
  };
}

function baseChannel(overrides: Partial<OmniaChannel> = {}): OmniaChannel {
  return {
    channelId: '0x' + 'ab'.repeat(32),
    fundingTxId: '0x' + 'ef'.repeat(32),
    fundingCoinId: FUNDING_COIN_ID,
    fundingScript: 'RETURN TRUE',
    programId: 'eltoo-payment',
    programVersion: 1,
    fundingAddress: FUNDING_COIN_ADDRESS,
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
    ...overrides,
  };
}

beforeEach(() => {
  _resetChannelWatermarks();
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-SIGN-4 / R2-CH-4 / R2-SPL-6 — funding coin domain
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-SIGN-4 funding coin STATE(103) domain (OMN-160)', () => {
  const channelId = 'chan-domain-r2';

  function proposal(): ChannelProposal {
    return {
      channelId,
      localParty: alice,
      remoteParty: bob,
      localAmount: 600n,
      remoteAmount: 400n,
      tokenId: '0x00',
      fundingScript: buildEltooScript([alice, bob], undefined, { domainId: channelId }),
      programId: 'eltoo-payment',
      programVersion: 1,
      fundingTxId: '0x' + 'ff'.repeat(32),
      fundingCoinId: FUNDING_COIN_ID,
    };
  }

  function providerWith(state: unknown[] | undefined) {
    const address = scriptAddress(buildEltooScript([alice, bob], undefined, { domainId: channelId }));
    return {
      getCoin: async (coinId: string) => (coinId === FUNDING_COIN_ID
        ? {
          coinid: coinId,
          amount: atomsToAmount(1000n),
          address,
          tokenid: '0x00',
          spent: false,
          created: '1',
          state,
        }
        : null),
      getTip: async () => ({ block: 5, hash: '0x05' }),
    };
  }

  const accept = (state: unknown[] | undefined) => acceptChannel(
    proposal(),
    providerWith(state) as never,
    1,
    { localPublicKeyDigest: BOB_PKD },
  );

  test('accepts a funding coin that carries this channel\'s domain and sequence 0', async () => {
    const channel = await accept([
      { port: 100, value: false },
      { port: STATE_SEQUENCE_PORT, value: '0' },
      { port: STATE_DOMAIN_PORT, value: deriveChannelDomain(channelId) },
    ]);
    expect(channel.status).toBe('active');
  });

  test('rejects a v2 funding coin with no domain state', async () => {
    await expect(accept([
      { port: STATE_SEQUENCE_PORT, value: '0' },
    ])).rejects.toThrow(/no channel domain state/);
  });

  test('rejects a funding coin carrying another channel\'s domain', async () => {
    await expect(accept([
      { port: STATE_SEQUENCE_PORT, value: '0' },
      { port: STATE_DOMAIN_PORT, value: deriveChannelDomain('some-other-channel') },
    ])).rejects.toThrow(/carries domain/);
  });

  test('rejects a continuation presented as the funding output', async () => {
    await expect(accept([
      { port: STATE_SEQUENCE_PORT, value: '7' },
      { port: STATE_DOMAIN_PORT, value: deriveChannelDomain(channelId) },
    ])).rejects.toThrow(/must be sequence 0/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-SIGN-5 — program validator on the local path; agreed meter price
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-SIGN-5 local program validation and the meter price', () => {
  function meterChannel(): OmniaChannel {
    const script = MeterProgram.buildScript([alice, bob]);
    return baseChannel({
      programId: METER_PROGRAM_ID,
      programVersion: 1,
      fundingScript: script,
      fundingAddress: scriptAddress(script),
      latestState: {
        sequence: 0,
        balances: { alice: 600n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [
          programNumberState(METER_READING_PORT, 100n),
          programNumberState(METER_UNIT_PRICE_PORT, 2n),
        ],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      } as SignedChannelState,
    });
  }

  test('refuses a reading charged at a caller-supplied price', async () => {
    await expect(recordMeterReading(
      meterChannel(),
      110n,
      3n,
      makeLeaseProvider(),
      makeSigner('alice', ALICE_PKD),
    )).rejects.toThrow(/does not match the agreed channel price/);
  });

  test('charges the agreed state price when no price is supplied', async () => {
    const result = await recordMeterReading(
      meterChannel(),
      110n,
      undefined,
      makeLeaseProvider(),
      makeSigner('alice', ALICE_PKD),
    );
    expect(result.signedState.balances).toEqual({ alice: 580n, bob: 420n });
  });

  test('refuses a transition the active program rejects before signing', async () => {
    const script = MeterProgram.buildScript([alice, bob]);
    const channel = baseChannel({
      programId: METER_PROGRAM_ID,
      programVersion: 1,
      fundingScript: script,
      fundingAddress: scriptAddress(script),
      latestState: meterChannel().latestState,
    });
    // 10 units at 2 = 20, but the balances claim a 10-atom transfer.
    expect(() => buildStateUpdate(
      channel,
      { newSequence: 1, newBalances: { alice: 590n, bob: 410n }, programTransition: { action: 'record_reading', inputs: { reading: 110n } } },
      { publicKeyDigest: ALICE_PKD },
    )).toThrow(/program validation failed: meter balance transfer mismatch/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-CH-3 — bounded sequence advance
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-CH-3 sequence jump bound', () => {
  test('refuses to sign a state that jumps to the capacity ceiling', async () => {
    const channel = baseChannel({ currentSequence: 1 });
    await expect(signState(
      channel,
      { newSequence: 1500, newBalances: { alice: 500n, bob: 500n } },
      makeLeaseProvider(),
      makeSigner('alice', ALICE_PKD),
    )).rejects.toBeInstanceOf(SequenceJumpError);
  });

  test('the co-signer rejects a jump before reserving a leaf', () => {
    const channel = baseChannel({ currentSequence: 1 });
    const state = {
      sequence: 1500,
      balances: { alice: 500n, bob: 500n },
      pendingHTLCs: [],
      stateVariables: [],
      transactionHex: '0x00',
      signatures: { alice: new Uint8Array([1]) },
      signingIndices: { alice: { addressIndex: 0, l1: 1, l2: 0 } },
    } as SignedChannelState;
    const result = validateStateForCoSign(channel, state);
    expect(result.valid).toBe(false);
    expect(result.errors.some((error) => /jumps 1499 ahead/.test(error))).toBe(true);
  });

  test('still signs an ordinary one-step update', async () => {
    const channel = baseChannel({ currentSequence: 1 });
    const partial = await signState(
      channel,
      { newSequence: 2, newBalances: { alice: 500n, bob: 500n } },
      makeLeaseProvider(),
      makeSigner('alice', ALICE_PKD),
    );
    expect(partial.sequence).toBe(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-CH-5 — post-broadcast failures are published, not retryable
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-CH-5 opening failure classification', () => {
  test('classifies a post-broadcast failure as published and not retryable', async () => {
    let submitted = false;
    const fundingCoin = {
      coinid: FUNDING_COIN_ID,
      amount: atomsToAmount(20n),
      address: FUNDING_COIN_ADDRESS,
      tokenid: '0x00',
      spent: false,
    };
    const provider = {
      getCoin: async (coinId: string) => {
        // Before the broadcast the funding input is visible; afterwards the node
        // is unreachable — the exact post-publish failure the host used to retry.
        if (!submitted) return fundingCoin;
        throw new Error(`node went away after the broadcast (${coinId})`);
      },
      submitTransaction: async () => {
        submitted = true;
        return { success: true, txpowid: '0xpublished' };
      },
    };
    const plan = await buildChannelOpening(
      {
        localParty: alice,
        remoteParty: bob,
        localAmount: 10n,
        remoteAmount: 10n,
        fundingCoinId: FUNDING_COIN_ID,
      },
      provider as never,
    );

    let caught: unknown;
    try {
      await finalizeChannelOpening(
        plan,
        {
          fundingWitnessBytes: new Uint8Array([1, 2, 3]),
          allowMissingInitialState: true,
          fundingCoinWaitMs: 0,
        },
        provider as never,
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ChannelFundingPublishedError);
    const published = caught as ChannelFundingPublishedError;
    expect(published.fundingTxId).toBe('0xpublished');
    expect(published.retryable).toBe(false);
    expect(published.published).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-WIT-3 — Treasury configure
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-WIT-3 treasury configure guards', () => {
  function treasuryState(cap: bigint, spent: bigint, proof: string) {
    return {
      balances: { alice: 1000n, bob: 0n },
      stateVariables: [
        programStringState(TREASURY_MEMBERSHIP_SNAPSHOT_HASH_PORT, 'snap-1'),
        programNumberState(TREASURY_SPEND_CAP_PORT, cap),
        programNumberState(TREASURY_SPENT_PORT, spent),
        programStringState(TREASURY_OUTCOME_PROOF_ID_PORT, proof),
      ],
    };
  }

  test('cannot raise the cap without an outcome proof', () => {
    const verdict = TreasuryProgram.validateTransition!({
      previousState: treasuryState(10n, 7n, 'gov-1') as never,
      nextState: treasuryState(50n, 0n, '') as never,
      transition: { action: 'configure', inputs: { spendCap: '50', outcomeProofId: '' } } as never,
    });
    expect(verdict).toEqual({ valid: false, error: expect.stringMatching(/cap increase requires/) });
  });

  test('cannot write a cap the transition did not ask for', () => {
    const verdict = TreasuryProgram.validateTransition!({
      previousState: treasuryState(10n, 7n, 'gov-1') as never,
      nextState: treasuryState(50n, 0n, 'gov-1') as never,
      transition: { action: 'configure', inputs: { spendCap: '10', outcomeProofId: 'gov-1' } } as never,
    });
    expect(verdict).toEqual({ valid: false, error: expect.stringMatching(/does not match the transition input/) });
  });

  test('accepts an outcome-proofed rotation', () => {
    const verdict = TreasuryProgram.validateTransition!({
      previousState: treasuryState(10n, 7n, 'gov-1') as never,
      nextState: treasuryState(50n, 0n, 'gov-2') as never,
      transition: { action: 'configure', inputs: { spendCap: '50', outcomeProofId: 'gov-2' } } as never,
    });
    expect(verdict.valid).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-WIT-4 — injected programs keep the caller's contest delay
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-WIT-4 contest delay in injected programs', () => {
  const programs = [
    ['counter', CounterProgram],
    ['meter', MeterProgram],
    ['htlc', HTLCPaymentProgram],
    ['vault', VaultProgram],
    ['treasury', TreasuryProgram],
    ['membership', MembershipProgram],
    ['asset', AssetProgram],
  ] as const;

  test.each(programs)('%s embeds the requested contest delay', (_name, program) => {
    const script = program.buildScript([alice, bob], { contestDelayBlocks: 500 });
    expect(script).toContain('@COINAGE GTE 500');
    expect(script).not.toContain('@COINAGE GTE 256');
  });
});
