/**
 * @totemsdk/omnia — Unit tests
 *
 * Uses deterministic WOTS test signers derived from fixed seeds.
 * Chain provider and lease provider are fully mocked.
 */
// Mock mineTxPoW so settlement tests run instantly without real PoW mining.
// jest.mock is hoisted by Jest/ts-jest so the mock is active before any imports.
jest.mock('@totemsdk/txpow', () => ({
  ...jest.requireActual('@totemsdk/txpow'),
  mineTxPoW: jest.fn(async (_txBody: Uint8Array, _target: Uint8Array) => ({
    minedHeaderBytes: new Uint8Array(100).fill(0x01),
    txpowId: new Uint8Array(32).fill(0xab),
    nonce: 42n,
    elapsedMs: 0,
    source: 'js' as const,
  })),
}));

jest.mock('@totemsdk/core', () => {
  const actual = jest.requireActual('@totemsdk/core');
  return {
    ...actual,
    // Tests use fake (non-cryptographic) signatures. Make both the retired flat
    // scheme and the RFC-037 tree verification accept them so logical structure
    // can be exercised without real WOTS material.
    wotsVerifyDigest: jest.fn(() => true),
    deserializeTreeSignature: jest.fn(() => ({ proofs: [] })),
    verifyTreeSignature: jest.fn(() => true),
  };
});

import {
  createChannel,
  buildChannelOpening,
  acceptChannel,
  updateState,
  applyProgramTransition,
  attachCounterpartySignature,
  getChannelReceipt,
  activateChannel,
  confirmUpdateBroadcast,
  _resetChannelWatermarks,
} from '../channel';
import { finalizeChannelOpening } from '../channel';
import { signInitialChannelState } from '../sign';
import { verifyClosePackage } from '../close-package';
import {
  addHTLC,
  fulfillHTLC,
  timeoutHTLC,
  buildHtlcFulfillmentReceipt,
  verifyHtlcFulfillmentReceipt,
  htlcTransitionEligibility,
} from '../htlc';
import { executeIntent } from '../intent';
import {
  proposeSettlement,
  startUnilateralClose,
  finalizeUnilateralClose,
  confirmUnilateralSettlement,
  replaceUnilateralCloseState,
  recordUnilateralUpdateCoin,
  advanceUnilateralClose,
  buildDisputePayload,
  buildSettlementSigningRequest,
  signSettlementRequest,
  markChannelClosed,
} from '../settlement';
import { buildEltooScript, buildAndHashEltooScript, deriveChannelDomain, scriptAddress, COINID_ELTOO, ELTOO_CONTEST_DELAY_BLOCKS } from '../script';
import {
  buildFundingTx,
  buildUpdateTx,
  buildSettlementTx,
  computeTxDraftDigest,
  computeOmniaTxDigest,
  computeStateCommitmentV2,
  minimaOutputCoinIdsForDraft,
  stateCommitmentV2Matches,
  STATE_COMMITMENT_V2_PORT,
  STATE_DOMAIN_PORT,
  serializeTxDraft,
  deserializeTxDraft,
  toRawMinima,
} from '../transactions';
import {
  BalanceConservationError,
  SequenceError,
  ChannelStatusError,
  ChannelCapacityError,
  DoubleSignError,
} from '../errors';
import { assessCapacity, WOTS_CAPACITY_TOTAL } from '../capacity';
import {
  buildUnsignedClosePackage,
  mergeClosePackages,
  verifyClosePackage,
} from '../close-package';
import {
  recoverChannel,
  recoverChannelSnapshot,
  serializeChannelSnapshot,
  snapshotChannel,
} from '../persistence';
import { validateChannelStateWithKissvm } from '../kissvm';
import { computeProgramUpdateDigestHex, CounterProgram, COUNTER_PROGRAM_ID, COUNTER_STATE_PORT, DefaultEltooPaymentProgram, MeterProgram, METER_PAYMENT_PORT, METER_PROGRAM_ID, METER_READING_PORT, METER_UNIT_PRICE_PORT, METER_USAGE_DELTA_PORT, resolveChannelProgram, HTLCPaymentProgram, HTLC_PROGRAM_ID, HTLC_HASHLOCK_PORT, HTLC_LOCKED_AMOUNT_PORT, HTLC_TIMEOUT_BLOCK_PORT, HTLC_CLAIMED_PORT, HTLC_PREIMAGE_PORT, VaultProgram, VAULT_PROGRAM_ID, VAULT_LOCKED_VALUE_PORT, VAULT_RELEASE_SEQUENCE_PORT, VAULT_SWEPT_PORT } from '../program';
import { canonicalizeProgramTransition, serializeProgramTransition } from '../transition';
import { getStateBigInt, programNumberState, programHexState, programBoolState } from '../state-vars';
import { atomsToAmount, sha3_256, bytesToHex } from '@totemsdk/core';
import { bindPeerIntegration, sendProgramTransitionStateUpdate } from '../integration';
import { OmniaPeerImpl } from '../peer';
import { createInMemoryPair } from '@totemsdk/stream-transport';
import { decrementCounter, incrementCounter, setCounter } from '../counter';
import { recordMeterReading } from '../meter';
import type { OmniaMessage } from '../messaging-types';
import type {
  OmniaChannel,
  ChannelParticipant,
  ChannelSigner,
  CreateChannelParams,
  AddHTLCParams,
  SignedChannelState,
  ChannelSignature,
} from '../types';

// ─────────────────────────────────────────────────
// Test fixtures
// ─────────────────────────────────────────────────

const ALICE_PKD = 'aabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccdd';
const BOB_PKD   = '1122334411223344112233441122334411223344112233441122334411223344';

const ALICE_SETTLEMENT = '0x' + 'aa'.repeat(32);
const BOB_SETTLEMENT = '0x' + 'bb'.repeat(32);

const alice: ChannelParticipant = {
  partyId: 'alice',
  publicKeyDigest: ALICE_PKD,
  addressIndex: 0,
  settlementAddress: ALICE_SETTLEMENT,
};
const bob: ChannelParticipant = {
  partyId: 'bob',
  publicKeyDigest: BOB_PKD,
  addressIndex: 1,
  settlementAddress: BOB_SETTLEMENT,
};

function waitNextTick(n = 1): Promise<void> {
  return new Promise(resolve => {
    let count = 0;
    const tick = () => { if (++count >= n) resolve(); else setImmediate(tick); };
    setImmediate(tick);
  });
}

// ─────────────────────────────────────────────────
// Mock: WotsLeaseProvider
// ─────────────────────────────────────────────────

function makeMockLeaseProvider(startL2 = 0) {
  let l2Counter = startL2;
  const reservations = new Map<string, { l1: number; l2: number }>();

  return {
    reserveKeyUse: jest.fn(async (params: { treeId: string; purpose?: string; payloadHash?: string }) => {
      const l2 = l2Counter++;
      const id = `res-${l2}`;
      const indices = { addressIndex: 0, l1: 0, l2 };
      reservations.set(id, { l1: 0, l2 });
      return {
        reservationId: id,
        indices,
        expiresAt: Date.now() + 60000,
      };
    }),
    commitKeyUse: jest.fn(async (_reservationId: string, _txId: string) => { /* noop */ }),
    burnReservation: jest.fn(async (_reservationId: string, _reason: string) => { /* noop */ }),
    _getCounter: () => l2Counter,
  };
}

// ─────────────────────────────────────────────────
// Mock: ChainStateProvider
// ─────────────────────────────────────────────────

function makeMockChainProvider() {
  let txCounter = 0;
  return {
    broadcastTxPoW: jest.fn(async (_txHex: string) => ({
      txpowid: `0xtxpow${txCounter++}`,
    })),
    getCoin: jest.fn(async (id: string) => ({
      coinId: id,
      address: '0x' + '11'.repeat(32),
      amount: '1000000',
      tokenid: '0x00',
      spent: false,
      created: '1',
    })),
    getToken: jest.fn(async (tokenId: string) => ({
      tokenId,
      name: { name: 'TestToken' },
      amount: '1000000',
      script: 'RETURN TRUE',
    })),
    getBalance: jest.fn(async (_address: string) => ({
      confirmed: 0n,
      unconfirmed: 0n,
    })),
    getTip: jest.fn(async () => ({ block: 10, hash: '0x01' })),
    getTokensByCreator: jest.fn(async (_address: string) => []),
  };
}

const MOCK_BROADCAST_PROOFS = {
  coinProofs: [new Uint8Array([0x01, 0x02, 0x03])],
  scriptProofs: [new Uint8Array([0x04, 0x05, 0x06])],
};

/** Minimal ChainStateProvider whose getTip() returns the given block height. */
function makeTipProvider(block: number) {
  return {
    getTip: jest.fn(async () => ({ block, hash: `0x${block.toString(16)}` })),
  };
}

/** Provider that confirms a funding coin (for acceptChannel). */
function makeConfirmingProvider(coinId: string, amount: bigint, tokenId: string, address: string) {
  return {
    getCoin: jest.fn(async (id: string) => {
      if (id !== coinId) return null;
      return { coinId, amount, tokenid: tokenId, address, spent: false, created: '1' };
    }),
    getTip: jest.fn(async () => ({ block: 2, hash: '0x02' })),
  };
}

// ─────────────────────────────────────────────────
// Mock: ChannelSigner
// Returns a deterministic fake signature (not cryptographically valid).
// Tests verify logical structure, not WOTS validity.
// ─────────────────────────────────────────────────

function makeMockSigner(partyId: string, pkDigest: string): ChannelSigner {
  return {
    publicKeyDigest: pkDigest,
    sign: jest.fn(async (payload: Uint8Array, _indices: any): Promise<ChannelSignature> => {
      // Return a deterministic 1088-byte fake signature (all zeros + partyId marker)
      const sig = new Uint8Array(1088);
      const marker = Buffer.from(partyId, 'utf8');
      sig.set(marker.subarray(0, Math.min(marker.length, 8)));
      return sig;
    }),
  };
}

// ─────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────

function makeTestChannel(overrides: Partial<OmniaChannel> = {}): OmniaChannel {
  const { script, address } = buildAndHashEltooScript([alice, bob]);
  const now = Date.now();
  const base: OmniaChannel = {
    channelId: '0xdeadbeef00000001',
    fundingTxId: '0xtxpow0',
    fundingCoinId: '0x' + 'aa'.repeat(32),
    fundingScript: script,
    programId: 'eltoo-payment',
    programVersion: 1,
    fundingAddress: address,
    tokenId: '0x00',
    tokenScale: 0,
    totalValue: 1000n,
    parties: [alice, bob],
    balances: { alice: 600n, bob: 400n },
    pendingHTLCs: [],
    currentSequence: 0,
    latestState: null,
    stateLog: [
      { sequence: 0, timestamp: now, balances: { alice: 600n, bob: 400n }, htlcCount: 0, event: 'open' },
    ],
    status: 'active',
    channelType: 'direct',
    createdAt: now,
    updatedAt: now,
  };
  return { ...base, ...overrides };
}

async function makeCompleteSignedState(
  channel: OmniaChannel,
  newBalances: Record<string, bigint>,
  startL2 = 0,
): Promise<{ channel: OmniaChannel; signedState: SignedChannelState }> {
  const aliceSigner = makeMockSigner('alice', ALICE_PKD);
  const bobSigner = makeMockSigner('bob', BOB_PKD);
  const aliceLeaseProvider = makeMockLeaseProvider(startL2);
  const bobLeaseProvider = makeMockLeaseProvider(startL2);
  const { channel: updatedChannel, signedState } = await updateState(
    channel,
    { newBalances },
    aliceLeaseProvider as any,
    aliceSigner,
  );
  const { signState } = await import('../sign');
  const bobPartialState = await signState(
    channel,
    { newSequence: signedState.sequence!, newBalances: signedState.balances! },
    bobLeaseProvider as any,
    bobSigner,
  );
  return attachCounterpartySignature(
    updatedChannel,
    signedState,
    'bob',
    bobPartialState.signatures!.bob,
    bobPartialState.signingIndices!.bob,
    bobPartialState.closePackage,
  );
}

/**
 * R2-SET-4: the chain-shaped outputs of the settlement both parties signed.
 * Confirmation compares the observed outputs against this draft, so fixtures
 * must describe the real settlement, not an empty list.
 */
function settlementChainOutputs(state: SignedChannelState) {
  const draft = deserializeTxDraft(state.closePackage!.settlement.txHex);
  return draft.outputs.map((output) => ({
    address: output.address,
    amount: atomsToAmount(output.amount),
    tokenId: output.tokenId,
  }));
}

// ─────────────────────────────────────────────────
// Test suite
// ─────────────────────────────────────────────────

describe('@totemsdk/omnia — eltoo script builder', () => {
  it('builds a deterministic 2-party eltoo script', () => {
    const script = buildEltooScript([alice, bob]);
    expect(script).toContain('MULTISIG(2');
    expect(script).toContain('STATE(100)');
    expect(script).toContain('STATE(101)');
    expect(script).toContain('PREVSTATE(101)');
    expect(script).toContain(`@COINAGE GTE ${ELTOO_CONTEST_DELAY_BLOCKS}`);
    // node-canonical: variables lowercase, hex a lowercase 0x prefix, no comments
    expect(script).not.toMatch(/0X|\/\//);
    for (const m of script.matchAll(/LET\s+([A-Za-z0-9_]+)/g)) expect(m[1]).toMatch(/^[a-z]+$/);
  });

  it('requires both signatures on update and settlement (no single-signer spend)', () => {
    const script = buildEltooScript([alice, bob]);
    expect(script).toContain('LET bothsigned=MULTISIG(2');
    expect(script).toContain('ASSERT sequence EQ prevsequence');
    expect(script).toContain('ASSERT sequence GT prevsequence');
    // Both branches require the 2-of-2 signatures — that is the settlement
    // output constraint; neither party can pay itself unilaterally.
    expect((script.match(/ASSERT bothsigned/g) ?? []).length).toBe(2);
    expect(script).not.toMatch(/IF SIGNEDBY\(/);
    expect(script).not.toMatch(/RETURN SIGNEDBY\(/);
  });

  it('script contains both party public key digests', () => {
    const script = buildEltooScript([alice, bob]);
    expect(script.toUpperCase()).toContain(ALICE_PKD.toUpperCase());
    expect(script.toUpperCase()).toContain(BOB_PKD.toUpperCase());
  });

  it('produces a deterministic address for the same parties', () => {
    const { address: addr1 } = buildAndHashEltooScript([alice, bob]);
    const { address: addr2 } = buildAndHashEltooScript([alice, bob]);
    expect(addr1).toBe(addr2);
    expect(typeof addr1).toBe('string');
    expect(addr1.length).toBeGreaterThan(0);
  });

  it('OMN-097: a v2 script pins an immutable channel domain', () => {
    const domainA = '0x' + '11'.repeat(16);
    const domainB = '0x' + '22'.repeat(16);
    const scriptA = buildEltooScript([alice, bob], 256, { domainId: domainA });
    const scriptB = buildEltooScript([alice, bob], 256, { domainId: domainB });
    expect(scriptA).toMatch(/STATE\(103\)/);
    expect(scriptA).toMatch(/PREVSTATE\(103\)/);
    expect(scriptA.toUpperCase()).toContain(deriveChannelDomain(domainA).toUpperCase());
    expect(scriptA).not.toBe(scriptB);
    expect(scriptAddress(scriptA)).not.toBe(scriptAddress(scriptB));
    // Both branches preserve the domain on every continuation.
    expect((scriptA.match(/ASSERT DOMAIN EQ PREVDOMAIN/gi) ?? []).length).toBe(2);
    expect(scriptA.toUpperCase()).toContain(`ASSERT DOMAIN EQ ${deriveChannelDomain(domainA).toUpperCase()}`);
  });

  it('OMN-097: rejects an empty domain id', () => {
    expect(() => buildEltooScript([alice, bob], 256, { domainId: '' })).toThrow(/domain id/);
  });

  it('OMN-097: a sibling channel with the same parties cannot execute the state', () => {
    const idA = '0x' + '11'.repeat(16);
    const idB = '0x' + '22'.repeat(16);
    const scriptA = buildEltooScript([alice, bob], 256, { domainId: idA });
    const scriptB = buildEltooScript([alice, bob], 256, { domainId: idB });
    const channelA = makeTestChannel({
      channelId: idA,
      fundingScript: scriptA,
      fundingAddress: scriptAddress(scriptA),
    });
    const channelB = makeTestChannel({
      channelId: idB,
      fundingScript: scriptB,
      fundingAddress: scriptAddress(scriptB),
    });
    const updateA = buildUpdateTx(channelA, 1, { alice: 500n, bob: 500n }, []);
    const updateB = buildUpdateTx(channelB, 1, { alice: 500n, bob: 500n }, []);
    // The signed payload commits to the channel's on-chain address and domain.
    expect(Buffer.from(computeOmniaTxDigest(updateA)).toString('hex'))
      .not.toBe(Buffer.from(computeOmniaTxDigest(updateB)).toString('hex'));
    expect(updateA.stateVariables.find((sv) => sv.port === 103)?.value)
      .not.toBe(updateB.stateVariables.find((sv) => sv.port === 103)?.value);
  });

  it('throws for party counts other than 2', () => {
    expect(() => buildEltooScript([alice])).toThrow();
    expect(() => buildEltooScript([alice, bob, alice])).toThrow();
  });

  it('rejects duplicate public-key digests (MULTISIG(2 A A) is 1-of-1)', () => {
    expect(() => buildEltooScript([alice, { ...bob, publicKeyDigest: ALICE_PKD }]))
      .toThrow(/distinct publicKeyDigest/);
  });

  it('rejects a non-array or malformed parties argument with a domain error', () => {
    expect(() => buildEltooScript(null as any)).toThrow(/must be an array/);
    expect(() => buildEltooScript([{} as any, {} as any])).toThrow(/publicKeyDigest/);
  });

  it('accepts a bigint contest delay and rejects unsafe values', () => {
    expect(buildEltooScript([alice, bob], 256n)).toContain('@COINAGE GTE 256');
    expect(() => buildEltooScript([alice, bob], 2n ** 60n)).toThrow(/safe non-negative integer/);
  });
});

describe('OMN-098 — initial state exists before funding', () => {
  it('both parties co-sign a sequence-0 state with a verifiable close package', async () => {
    const channel = makeTestChannel();
    const alicePartial = await signInitialChannelState(
      channel,
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    );
    const bobPartial = await signInitialChannelState(
      channel,
      makeMockLeaseProvider() as any,
      makeMockSigner('bob', BOB_PKD),
    );
    const merged = attachCounterpartySignature(
      channel,
      alicePartial,
      'bob',
      bobPartial.signatures!.bob,
      bobPartial.signingIndices!.bob,
      bobPartial.closePackage,
    );
    expect(merged.signedState.sequence).toBe(0);
    expect(merged.signedState.closePackage).toBeDefined();
    // Either party alone holds every signature needed to exit.
    expect(merged.signedState.closePackage!.update.signatures.alice).toBeDefined();
    expect(merged.signedState.closePackage!.update.signatures.bob).toBeDefined();
    expect(merged.signedState.closePackage!.settlement.signatures.alice).toBeDefined();
    expect(merged.signedState.closePackage!.settlement.signatures.bob).toBeDefined();
    expect(verifyClosePackage(merged.channel, merged.signedState).valid).toBe(true);
  });

  it('refuses to finalize funding without a co-signed initial state', async () => {
    const plan = { channel: makeTestChannel(), proposal: {} } as any;
    await expect(finalizeChannelOpening(plan, {} as any, {} as any))
      .rejects.toThrow(/co-signed initial state/);
  });

  it('refuses an initial state whose close package is missing or invalid', async () => {
    const channel = makeTestChannel();
    const partial = await signInitialChannelState(
      channel,
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    );
    const plan = { channel, proposal: {} } as any;
    await expect(finalizeChannelOpening(
      plan,
      { initialState: { ...partial, closePackage: undefined } as any },
      {} as any,
    )).rejects.toThrow(/close package is invalid/);
  });
});

describe('@totemsdk/omnia — transaction builders', () => {
  const channel = makeTestChannel();

  it('buildFundingTx: type=funding, storeState=true, STATE(100)=false, STATE(101)=0', () => {
    const { script, address } = buildAndHashEltooScript([alice, bob]);
    const draft = buildFundingTx(script, address, 1000n, '0x00', 0, ['coin-1'], [1000n], ['prevAddress']);
    expect(draft.type).toBe('funding');
    expect(draft.storeState).toBe(true);
    expect(draft.outputs).toHaveLength(1);
    expect(draft.outputs[0].storeState).toBe(true);
    const sv100 = draft.stateVariables.find(sv => sv.port === 100);
    const sv101 = draft.stateVariables.find(sv => sv.port === 101);
    expect(sv100?.value).toBe(false);
    expect(sv101?.value).toBe(0n);
  });

  it('buildFundingTx: returns the unspent input as change to the funding coin address', () => {
    const { script, address } = buildAndHashEltooScript([alice, bob]);
    const draft = buildFundingTx(script, address, 1000n, '0x00', 0, ['coin-1'], [1500n], ['MxFUNDER']);
    expect(draft.outputs).toHaveLength(2);
    expect(draft.outputs[0].address).toBe(address);
    expect(draft.outputs[0].amount).toBe(1000n);
    expect(draft.outputs[1].address).toBe('MxFUNDER');
    expect(draft.outputs[1].amount).toBe(500n);
    expect(draft.outputs[1].storeState).toBe(false);
    const inputSum = draft.inputs.reduce((sum, input) => sum + input.amount, 0n);
    const outputSum = draft.outputs.reduce((sum, output) => sum + output.amount, 0n);
    expect(inputSum).toBe(outputSum);
  });

  it('buildFundingTx: refuses to send change to one owner when inputs span addresses (CAN-017)', () => {
    const { script, address } = buildAndHashEltooScript([alice, bob]);
    expect(() =>
      buildFundingTx(script, address, 1000n, '0x00', 0, ['coin-1', 'coin-2'], [600n, 900n], ['MxOWNER_A', 'MxOWNER_B']),
    ).toThrow(/span 2 addresses/);
  });

  it('buildFundingTx: allows multi-address inputs when no change is due (CAN-017)', () => {
    const { script, address } = buildAndHashEltooScript([alice, bob]);
    const draft = buildFundingTx(
      script, address, 1000n, '0x00', 0, ['coin-1', 'coin-2'], [600n, 400n], ['MxOWNER_A', 'MxOWNER_B'],
    );
    expect(draft.outputs).toHaveLength(1);
  });

  it('buildFundingTx: rejects a negative input amount (CAN-017)', () => {
    const { script, address } = buildAndHashEltooScript([alice, bob]);
    expect(() => buildFundingTx(script, address, 1000n, '0x00', 0, ['coin-1'], [-500n], ['MxFUNDER']))
      .toThrow(/non-negative/);
  });

  it('buildFundingTx: rejects inputs that do not cover the channel value', () => {
    const { script, address } = buildAndHashEltooScript([alice, bob]);
    expect(() => buildFundingTx(script, address, 1000n, '0x00', 0, ['coin-1'], [900n], ['MxFUNDER']))
      .toThrow(/less than totalValue/);
  });

  it('buildFundingTx: keeps an exact-input draft byte-identical (single output)', () => {
    const { script, address } = buildAndHashEltooScript([alice, bob]);
    const draft = buildFundingTx(script, address, 1000n, '0x00', 0, ['coin-1'], [1000n], ['MxFUNDER']);
    expect(draft.outputs).toHaveLength(1);
    expect(draft.outputs[0].amount).toBe(1000n);
  });

  it('buildUpdateTx: type=update, storeState=true, uses floating eltoo coinId, STATE(100)=false', () => {
    const draft = buildUpdateTx(channel, 3, { alice: 500n, bob: 500n }, []);
    expect(draft.type).toBe('update');
    expect(draft.storeState).toBe(true);
    expect(draft.inputs[0].coinId).toBe(COINID_ELTOO);
    const sv100 = draft.stateVariables.find(sv => sv.port === 100);
    const sv101 = draft.stateVariables.find(sv => sv.port === 101);
    const sv102 = draft.stateVariables.find(sv => sv.port === STATE_COMMITMENT_V2_PORT);
    expect(sv100?.value).toBe(false);
    expect(sv101?.value).toBe(3n);
    expect(sv102?.type).toBe('hex');
    expect(draft.outputs[0].storeState).toBe(true);
  });

  it('buildUpdateTx: output amount equals totalValue', () => {
    const draft = buildUpdateTx(channel, 1, { alice: 600n, bob: 400n }, []);
    expect(draft.outputs[0].amount).toBe(1000n);
  });

  it('buildSettlementTx: type=settlement, STATE(100)=true, outputs per party', () => {
    const state: SignedChannelState = {
      sequence: 5,
      balances: { alice: 700n, bob: 300n },
      pendingHTLCs: [],
      stateVariables: [
        { port: 100, value: true, type: 'bool' },
        { port: 101, value: 5n, type: 'number' },
      ],
      transactionHex: '',
      signatures: {},
      signingIndices: {},
    };
    const partyAddresses = { alice: ALICE_SETTLEMENT, bob: BOB_SETTLEMENT };
    const draft = buildSettlementTx(channel, state, partyAddresses);
    expect(draft.type).toBe('settlement');
    const sv100 = draft.stateVariables.find(sv => sv.port === 100);
    const sv101 = draft.stateVariables.find(sv => sv.port === 101);
    expect(sv100?.value).toBe(true);
    expect(sv101?.value).toBe(5n);
    expect(draft.outputs).toHaveLength(2);
    const aliceAddr = '0x' + 'aa'.repeat(32);
    const bobAddr = '0x' + 'bb'.repeat(32);
    const aliceOut = draft.outputs.find(o => o.address === aliceAddr);
    const bobOut = draft.outputs.find(o => o.address === bobAddr);
    expect(aliceOut?.amount).toBe(700n);
    expect(bobOut?.amount).toBe(300n);
  });

  it('buildSettlementTx can use a floating Eltoo input for pre-signed close packages', () => {
    const updateDraft = buildUpdateTx(channel, 5, { alice: 700n, bob: 300n }, []);
    const state: SignedChannelState = {
      sequence: 5,
      balances: { alice: 700n, bob: 300n },
      pendingHTLCs: [],
      stateVariables: updateDraft.stateVariables,
      transactionHex: '',
      signatures: {},
      signingIndices: {},
    };
    const partyAddresses = { alice: ALICE_SETTLEMENT, bob: BOB_SETTLEMENT };
    const draft = buildSettlementTx(channel, state, partyAddresses, { floatingInput: true });
    expect(draft.inputs[0].coinId).toBe(COINID_ELTOO);
  });

  it('serializeTxDraft and deserializeTxDraft roundtrip', () => {
    const draft = buildUpdateTx(channel, 1, { alice: 500n, bob: 500n }, []);
    const hex = serializeTxDraft(draft);
    expect(typeof hex).toBe('string');
    expect(hex.length).toBeGreaterThan(0);
    const restored = deserializeTxDraft(hex);
    expect(restored.type).toBe(draft.type);
    expect(restored.storeState).toBe(draft.storeState);
  });

  it('computeTxDraftDigest produces a 32-byte hash', () => {
    const draft = buildUpdateTx(channel, 1, { alice: 500n, bob: 500n }, []);
    const digest = computeTxDraftDigest(draft);
    expect(digest).toBeInstanceOf(Uint8Array);
    expect(digest.length).toBe(32);
  });

  it('different sequences produce different digests', () => {
    const d1 = computeTxDraftDigest(buildUpdateTx(channel, 1, { alice: 500n, bob: 500n }, []));
    const d2 = computeTxDraftDigest(buildUpdateTx(channel, 2, { alice: 500n, bob: 500n }, []));
    expect(Buffer.from(d1).toString('hex')).not.toBe(Buffer.from(d2).toString('hex'));
  });

  it('canonical digest differs from legacy JSON draft digest', () => {
    const draft = buildUpdateTx(channel, 1, { alice: 500n, bob: 500n }, []);
    const legacy = computeTxDraftDigest(draft);
    const canonical = computeOmniaTxDigest(draft);
    expect(canonical).toBeInstanceOf(Uint8Array);
    expect(canonical).toHaveLength(32);
    expect(Buffer.from(canonical).toString('hex')).not.toBe(Buffer.from(legacy).toString('hex'));
  });

  it('eltoo floating update keeps Minima output coin IDs as COINID_OUTPUT', () => {
    const draft = buildUpdateTx(channel, 1, { alice: 500n, bob: 500n }, []);
    expect(minimaOutputCoinIdsForDraft(draft)).toEqual(['0x00']);
  });

  it('non-eltoo funding precomputes output coin IDs before canonical digest', () => {
    const { script, address } = buildAndHashEltooScript([alice, bob]);
    const draft = buildFundingTx(script, address, 1000n, '0x00', 0, ['0x' + '11'.repeat(32)], [1000n], ['0x' + '22'.repeat(32)]);
    const outputIds = minimaOutputCoinIdsForDraft(draft);
    expect(outputIds).toHaveLength(1);
    expect(outputIds[0]).toMatch(/^0x[0-9a-f]{64}$/);
    expect(outputIds[0]).not.toBe('0x00');
  });

  it('StateCommitmentV2 binds balances and channel metadata into STATE(102)', () => {
    const draft = buildUpdateTx(channel, 1, { alice: 500n, bob: 500n }, []);
    const state: SignedChannelState = {
      sequence: 1,
      balances: { alice: 500n, bob: 500n },
      pendingHTLCs: [],
      stateVariables: draft.stateVariables,
      transactionHex: '',
      signatures: {},
      signingIndices: {},
    };
    expect(stateCommitmentV2Matches(channel, state)).toBe(true);

    const tampered = computeStateCommitmentV2(channel, 1, { alice: 900n, bob: 100n }, []);
    const original = draft.stateVariables.find(sv => sv.port === STATE_COMMITMENT_V2_PORT)?.value;
    expect(original).not.toBe('0x' + Buffer.from(tampered).toString('hex'));
  });
});

describe('@totemsdk/omnia — capacity management', () => {
  it('returns no warning below 75%', () => {
    const { warning } = assessCapacity(100);
    expect(warning).toBeUndefined();
  });

  it('returns approaching warning at 75%', () => {
    const { warning } = assessCapacity(Math.floor(WOTS_CAPACITY_TOTAL * 0.80));
    expect(warning).toBe('approaching');
  });

  it('returns critical warning at 90%', () => {
    const { warning } = assessCapacity(Math.floor(WOTS_CAPACITY_TOTAL * 0.92));
    expect(warning).toBe('critical');
  });

  it('throws ChannelCapacityError at 100%', () => {
    expect(() => assessCapacity(WOTS_CAPACITY_TOTAL)).toThrow(ChannelCapacityError);
  });
});

describe('@totemsdk/omnia — acceptChannel', () => {
  it('returns active channel with correct totals', async () => {
    const { script, address } = buildAndHashEltooScript([alice, bob]);
    const proposal = {
      channelId: '0xchannelid',
      localParty: alice,
      remoteParty: bob,
      localAmount: 600n,
      remoteAmount: 400n,
      tokenId: '0x00',
      fundingScript: script,
      fundingTxId: '0xtxpow0',
      fundingCoinId: '0x' + 'aa'.repeat(32),
    };
    const provider = makeConfirmingProvider(proposal.fundingCoinId, 1000n, '0x00', address);
    const channel = await acceptChannel(proposal, provider as any, 1, { allowLegacyV1Proposal: true, localPublicKeyDigest: ALICE_PKD, localSettlementAddress: ALICE_SETTLEMENT });
    expect(channel.status).toBe('active');
    expect(channel.totalValue).toBe(1000n);
    expect(channel.balances.alice).toBe(600n);
    expect(channel.balances.bob).toBe(400n);
    expect(channel.currentSequence).toBe(0);
    expect(channel.fundingScript).toBe(script);
  });

  it('rejects a counterparty contest delay below the default floor', async () => {
    const script = buildEltooScript([alice, bob], 0);
    const proposal = {
      channelId: '0xchannelid',
      localParty: alice,
      remoteParty: bob,
      localAmount: 600n,
      remoteAmount: 400n,
      tokenId: '0x00',
      fundingScript: script,
      fundingTxId: '0xtxpow0',
      fundingCoinId: '0x' + 'aa'.repeat(32),
      contestDelayBlocks: 0,
    };
    await expect(acceptChannel(proposal as any, undefined, 1, { allowLegacyV1Proposal: true, localPublicKeyDigest: ALICE_PKD, localSettlementAddress: ALICE_SETTLEMENT }))
      .rejects.toThrow(/below the 256-block minimum/);
  });

  it('allows a short contest delay only with the explicit opt-in', async () => {
    const script = buildEltooScript([alice, bob], 0);
    const proposal = {
      channelId: '0xchannelid',
      localParty: alice,
      remoteParty: bob,
      localAmount: 600n,
      remoteAmount: 400n,
      tokenId: '0x00',
      fundingScript: script,
      fundingTxId: '0xtxpow0',
      fundingCoinId: '0x' + 'aa'.repeat(32),
      contestDelayBlocks: 0,
    };
    const channel = await acceptChannel(proposal as any, undefined, 1, { allowShortContestDelay: true, allowLegacyV1Proposal: true, localPublicKeyDigest: ALICE_PKD, localSettlementAddress: ALICE_SETTLEMENT });
    expect(channel.status).toBe('funding_pending');
  });

  it('throws if script is tampered', async () => {
    const proposal = {
      channelId: '0xchannelid',
      localParty: alice,
      remoteParty: bob,
      localAmount: 600n,
      remoteAmount: 400n,
      tokenId: '0x00',
      fundingScript: 'RETURN TRUE',
      fundingTxId: '0xtxpow0',
      fundingCoinId: '0x' + 'aa'.repeat(32),
    };
    await expect(acceptChannel(proposal, undefined, 1, { allowLegacyV1Proposal: true, localPublicKeyDigest: ALICE_PKD, localSettlementAddress: ALICE_SETTLEMENT })).rejects.toThrow('Script mismatch');
  });
});

describe('@totemsdk/omnia — createChannel', () => {
  it('calls broadcastTxPoW and returns channel in active status', async () => {
    const chainProvider = makeMockChainProvider();
    const params: CreateChannelParams = {
      localParty: alice,
      remoteParty: bob,
      localAmount: 600n,
      remoteAmount: 400n,
      tokenId: '0x00',
      fundingCoinId: '0x' + 'aa'.repeat(32),
      fundingWitnessBytes: new Uint8Array([0x09, 0x09]),
      allowMissingInitialState: true,
    };
    const { channel, proposal } = await createChannel(params, chainProvider as any);
    expect(chainProvider.broadcastTxPoW).toHaveBeenCalledTimes(1);
    expect(channel.status).toBe('active');
    expect(channel.totalValue).toBe(1000n);
    expect(channel.tokenId).toBe('0x00');
    expect(channel.programId).toBe('eltoo-payment');
    expect(channel.programVersion).toBe(1);
    expect(proposal.programId).toBe('eltoo-payment');
    expect(proposal.programVersion).toBe(1);
    expect(proposal.fundingTxId).toMatch(/^0xtxpow/);
    expect(channel.stateLog).toHaveLength(1);
    expect(channel.stateLog[0].event).toBe('open');
  });

  it('OMN-097/P0: the funding coin stores the derived channel domain, not the raw channel id', async () => {
    const chainProvider = makeMockChainProvider();
    const plan = await buildChannelOpening({
      localParty: alice,
      remoteParty: bob,
      localAmount: 600n,
      remoteAmount: 400n,
      tokenId: '0x00',
      fundingCoinId: '0x' + 'aa'.repeat(32),
    }, chainProvider as any);

    const domain = plan.fundingDraft.stateVariables.find((sv) => sv.port === STATE_DOMAIN_PORT);
    expect(domain).toBeDefined();
    const stored = String(domain!.value).toUpperCase();
    expect(stored).toBe(deriveChannelDomain(plan.channel.channelId).toUpperCase());
    expect(stored).not.toBe(plan.channel.channelId.toUpperCase());

    // The first on-chain spend must write the same value or the v2 script
    // fails `ASSERT DOMAIN EQ PREVDOMAIN` on settlement.
    const settlement = buildSettlementTx(
      plan.channel,
      {
        sequence: 0,
        balances: { alice: 600n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
      { alice: ALICE_SETTLEMENT, bob: BOB_SETTLEMENT },
    );
    const settlementDomain = settlement.stateVariables.find((sv) => sv.port === STATE_DOMAIN_PORT);
    expect(settlementDomain).toBeDefined();
    expect(String(settlementDomain!.value).toUpperCase()).toBe(stored);
  });

  it('fails closed without serialized funding witness bytes', async () => {
    const chainProvider = makeMockChainProvider();
    const params: CreateChannelParams = {
      localParty: alice,
      remoteParty: bob,
      localAmount: 600n,
      remoteAmount: 400n,
      tokenId: '0x00',
      fundingCoinId: '0x' + 'aa'.repeat(32),
    };
    await expect(createChannel(params, chainProvider as any)).rejects.toThrow('fundingWitnessBytes');
    expect(chainProvider.broadcastTxPoW).not.toHaveBeenCalled();
  });

  it('OMN-063: stays opening until the funding coin reaches the required depth', async () => {
    const shallow = makeMockChainProvider();
    (shallow as any).getTip = jest.fn(async () => ({ block: 1, hash: '0x01' }));
    const params: CreateChannelParams = {
      localParty: alice,
      remoteParty: bob,
      localAmount: 600n,
      remoteAmount: 400n,
      tokenId: '0x00',
      fundingCoinId: '0x' + 'aa'.repeat(32),
      fundingWitnessBytes: new Uint8Array([0x09, 0x09]),
      allowMissingInitialState: true,
      minConfirmations: 3,
    };
    await expect(createChannel(params, shallow as any)).resolves.toMatchObject({
      channel: { status: 'opening' },
    });

    const deep = makeMockChainProvider();
    (deep as any).getTip = jest.fn(async () => ({ block: 10, hash: '0x01' }));
    await expect(createChannel(params, deep as any)).resolves.toMatchObject({
      channel: { status: 'active' },
    });
  });

});

describe('@totemsdk/omnia — ChannelProgram', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  it('default Eltoo payment program owns the funding script', () => {
    expect(DefaultEltooPaymentProgram.id).toBe('eltoo-payment');
    expect(DefaultEltooPaymentProgram.buildScript([alice, bob])).toBe(buildEltooScript([alice, bob]));
  });

  it('includes custom program state variables in update state and V2 commitment', async () => {
    const channel = makeTestChannel({ programId: 'metered-payment', programVersion: 1 });
    const customProgram = {
      id: 'metered-payment',
      version: 1,
      buildScript: DefaultEltooPaymentProgram.buildScript,
      buildStateVariables: () => [{ port: 120, value: 42n, type: 'number' as const }],
    };
    const { registerChannelProgram } = await import('../program');
    registerChannelProgram(customProgram);

    const result = await updateState(
      channel,
      { newBalances: { alice: 500n, bob: 500n } },
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    );

    expect(result.signedState.stateVariables).toEqual(expect.arrayContaining([
      { port: 120, value: 42n, type: 'number' },
    ]));
    expect(stateCommitmentV2Matches(channel, result.signedState as SignedChannelState)).toBe(true);
  });

  it('derives funding address from custom program script', async () => {
    const customProgram = {
      id: 'custom-script-program',
      version: 1,
      buildScript: () => 'RETURN TRUE',
      buildStateVariables: () => [],
    };
    const chainProvider = makeMockChainProvider();

    const { channel, proposal } = await createChannel({
      localParty: alice,
      remoteParty: bob,
      localAmount: 600n,
      remoteAmount: 400n,
      fundingCoinId: '0x' + 'aa'.repeat(32),
      fundingWitnessBytes: new Uint8Array([0x09, 0x09]),
      allowMissingInitialState: true,
      program: customProgram,
    }, chainProvider as any);

    expect(channel.fundingScript).toBe('RETURN TRUE');
    expect(channel.fundingAddress).toBe(scriptAddress('RETURN TRUE'));
    expect(proposal.programId).toBe('custom-script-program');
    expect(proposal.programVersion).toBe(1);
  });

  it('runs program validation hooks during verifyState', async () => {
    const { registerChannelProgram } = await import('../program');
    registerChannelProgram({
      id: 'rejecting-program',
      version: 1,
      buildScript: DefaultEltooPaymentProgram.buildScript,
      buildStateVariables: () => [],
      validateTransition: () => ({ valid: false, error: 'blocked by program' }),
    });
    // The local signing path now runs the program validator too (R2-SIGN-5), so
    // a program that rejects every transition cannot produce a signed state at
    // all. The verifyState hook is exercised on a state signed under a normal
    // program and then presented to a channel running the rejecting one.
    const initial = makeTestChannel();
    const aliceSigner = makeMockSigner('alice', ALICE_PKD);
    const bobSigner = makeMockSigner('bob', BOB_PKD);
    const { signState, verifyState } = await import('../sign');

    await expect(updateState(
      makeTestChannel({ programId: 'rejecting-program', programVersion: 1 }),
      { newBalances: { alice: 500n, bob: 500n } },
      makeMockLeaseProvider() as any,
      aliceSigner,
    )).rejects.toThrow('program validation failed: blocked by program');

    const { signedState: aliceState } = await updateState(
      initial,
      { newBalances: { alice: 500n, bob: 500n } },
      makeMockLeaseProvider() as any,
      aliceSigner,
    );
    const bobState = await signState(
      initial,
      { newSequence: aliceState.sequence!, newBalances: aliceState.balances! },
      makeMockLeaseProvider() as any,
      bobSigner,
    );

    // Build the complete state directly: attachCounterpartySignature now rejects
    // a program-invalid state, so verifyState's own hook check is what is under
    // test here.
    const complete = {
      ...aliceState,
      signatures: { ...aliceState.signatures, bob: bobState.signatures!.bob },
      signingIndices: { ...aliceState.signingIndices, bob: bobState.signingIndices!.bob },
      closePackage: mergeClosePackages(aliceState.closePackage!, bobState.closePackage!),
    } as any;

    const result = await verifyState(
      { ...initial, programId: 'rejecting-program', programVersion: 1 },
      complete,
    );
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(expect.arrayContaining(['program validation failed: blocked by program']));
  });

  it('rejects unknown persisted program IDs instead of falling back to default', () => {
    expect(() => resolveChannelProgram({ id: 'missing-program', version: 1 })).toThrow('Unknown ChannelProgram');
  });

  it('uses program-owned state in update watermarks', async () => {
    const { registerChannelProgram } = await import('../program');
    registerChannelProgram({
      id: 'watermark-program-a',
      version: 1,
      buildScript: DefaultEltooPaymentProgram.buildScript,
      buildStateVariables: () => [{ port: 120, value: 1n, type: 'number' as const }],
    });
    registerChannelProgram({
      id: 'watermark-program-b',
      version: 1,
      buildScript: DefaultEltooPaymentProgram.buildScript,
      buildStateVariables: () => [{ port: 120, value: 2n, type: 'number' as const }],
    });
    const channelA = makeTestChannel({ programId: 'watermark-program-a', programVersion: 1 });
    const channelB = makeTestChannel({ programId: 'watermark-program-b', programVersion: 1 });

    expect(computeProgramUpdateDigestHex(channelA, 1, { alice: 500n, bob: 500n }, []))
      .not.toBe(computeProgramUpdateDigestHex(channelB, 1, { alice: 500n, bob: 500n }, []));
  });

  it('serializes ProgramTransition canonically regardless of key insertion order', () => {
    const a = serializeProgramTransition({
      action: 'meter_reading',
      inputs: { z: true, a: 7n, m: 'ok' },
      metadata: { z: 'last', a: 'first' },
    });
    const b = serializeProgramTransition({
      metadata: { a: 'first', z: 'last' },
      inputs: { m: 'ok', a: 7n, z: true },
      action: 'meter_reading',
    });

    expect(a).toBe(b);
    expect(a).toBe('{"action":"meter_reading","inputs":{"a":{"__bigint":"7"},"m":"ok","z":true},"metadata":{"a":"first","z":"last"}}');
  });

  it('rejects unsupported nested ProgramTransition input values', () => {
    expect(() => canonicalizeProgramTransition({
      action: 'bad',
      inputs: { nested: { value: 'not allowed' } as any },
    })).toThrow('Invalid ProgramTransition inputs.nested');
  });

  it('passes ProgramTransition into program state building and persists it on signed state', async () => {
    const { registerChannelProgram } = await import('../program');
    registerChannelProgram({
      id: 'transition-program',
      version: 1,
      buildScript: DefaultEltooPaymentProgram.buildScript,
      buildStateVariables: ({ transition }) => [{
        port: 121,
        value: BigInt(String(transition?.inputs?.meterReading ?? 0n)),
        type: 'number' as const,
      }],
    });
    const channel = makeTestChannel({ programId: 'transition-program', programVersion: 1 });
    const programTransition = {
      action: 'meter_reading',
      inputs: { meterReading: 77n },
      metadata: { source: 'test' },
    };

    const result = await updateState(
      channel,
      { newBalances: { alice: 500n, bob: 500n }, programTransition },
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    );

    expect(result.signedState.programTransition).toEqual(programTransition);
    expect(result.signedState.stateVariables).toEqual(expect.arrayContaining([
      { port: 121, value: 77n, type: 'number' },
    ]));
    expect(stateCommitmentV2Matches(channel, result.signedState as SignedChannelState)).toBe(true);
  });

  it('stores ProgramTransition with canonical key order after signing', async () => {
    const channel = makeTestChannel();
    const result = await updateState(
      channel,
      {
        newBalances: { alice: 500n, bob: 500n },
        programTransition: {
          action: 'meter_reading',
          inputs: { z: true, a: 7n, m: 'ok' },
          metadata: { z: 'last', a: 'first' },
        },
      },
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    );

    expect(Object.keys(result.signedState.programTransition!.inputs!)).toEqual(['a', 'm', 'z']);
    expect(Object.keys(result.signedState.programTransition!.metadata!)).toEqual(['a', 'z']);
  });

  it('applies non-payment ProgramTransition without changing balances', async () => {
    const { registerChannelProgram } = await import('../program');
    registerChannelProgram({
      id: 'counter-program',
      version: 1,
      buildScript: DefaultEltooPaymentProgram.buildScript,
      buildStateVariables: ({ previousState, transition }) => {
        const previousCounter = previousState?.stateVariables.find(v => v.port === 122)?.value;
        const delta = transition?.action === 'increment'
          ? BigInt(String(transition.inputs?.by ?? 1n))
          : 0n;
        return [{
          port: 122,
          value: BigInt(String(previousCounter ?? 0n)) + delta,
          type: 'number' as const,
        }];
      },
      validateTransition: ({ transition }) => transition?.action === 'increment'
        ? { valid: true }
        : { valid: false, error: 'expected increment action' },
    });
    const channel = makeTestChannel({
      programId: 'counter-program',
      programVersion: 1,
      latestState: {
        sequence: 0,
        balances: { alice: 600n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [{ port: 122, value: 40n, type: 'number' }],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
    });

    const result = await applyProgramTransition(
      channel,
      { transition: { action: 'increment', inputs: { by: 2n } } },
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    );

    expect(result.channel.balances).toEqual(channel.balances);
    expect(result.signedState.stateVariables).toEqual(expect.arrayContaining([
      { port: 122, value: 42n, type: 'number' },
    ]));
    expect(result.signedState.programTransition).toEqual({ action: 'increment', inputs: { by: 2n } });
  });

  it('passes previous state, next state, and transition into program validation', async () => {
    const { registerChannelProgram } = await import('../program');
    registerChannelProgram({
      id: 'validation-context-program',
      version: 1,
      buildScript: DefaultEltooPaymentProgram.buildScript,
      buildStateVariables: ({ previousState, transition }) => {
        const previousCounter = previousState?.stateVariables.find(v => v.port === 123)?.value;
        const delta = BigInt(String(transition?.inputs?.by ?? 0n));
        return [{
          port: 123,
          value: BigInt(String(previousCounter ?? 0n)) + delta,
          type: 'number' as const,
        }];
      },
      validateTransition: ({ previousState, nextState, transition }) => {
        const previousCounter = BigInt(String(previousState?.stateVariables.find(v => v.port === 123)?.value ?? 0n));
        const nextCounter = BigInt(String(nextState.stateVariables.find(v => v.port === 123)?.value ?? 0n));
        const delta = BigInt(String(transition?.inputs?.by ?? 0n));
        return nextCounter === previousCounter + delta
          ? { valid: true }
          : { valid: false, error: 'counter mismatch' };
      },
    });
    const channel = makeTestChannel({
      programId: 'validation-context-program',
      programVersion: 1,
      latestState: {
        sequence: 0,
        balances: { alice: 600n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [{ port: 123, value: 10n, type: 'number' }],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
    });
    const { signedState } = await applyProgramTransition(
      channel,
      { transition: { action: 'increment', inputs: { by: 5n } } },
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    );
    const completeState = {
      ...signedState,
      signatures: { alice: new Uint8Array(1088), bob: new Uint8Array(1088) },
      signingIndices: {
        alice: { addressIndex: 0, l1: 1, l2: 0 },
        bob: { addressIndex: 0, l1: 1, l2: 1 },
      },
    } as SignedChannelState;
    const { verifyState } = await import('../sign');

    expect((await verifyState(channel, completeState)).errors)
      .not.toEqual(expect.arrayContaining(['program validation failed: counter mismatch']));
    expect((await verifyState(channel, {
      ...completeState,
      stateVariables: completeState.stateVariables.map(v => v.port === 123
        ? { ...v, value: 14n }
        : v),
    })).errors).toEqual(expect.arrayContaining(['state commitment v2 mismatch', 'program validation failed: counter mismatch']));
  });

  it('built-in CounterProgram applies and validates a co-signed non-payment transition', async () => {
    const channel = makeTestChannel({
      programId: COUNTER_PROGRAM_ID,
      programVersion: 1,
      latestState: {
        sequence: 0,
        balances: { alice: 600n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [programNumberState(COUNTER_STATE_PORT, 10n)],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
    });
    const aliceSigner = makeMockSigner('alice', ALICE_PKD);
    const bobSigner = makeMockSigner('bob', BOB_PKD);
    const aliceLeaseProvider = makeMockLeaseProvider();
    const bobLeaseProvider = makeMockLeaseProvider();

    const { channel: updatedChannel, signedState } = await applyProgramTransition(
      channel,
      { transition: { action: 'increment', inputs: { by: 5n } } },
      aliceLeaseProvider as any,
      aliceSigner,
    );
    const { signState, verifyState } = await import('../sign');
    const bobPartialState = await signState(
      channel,
      {
        newSequence: signedState.sequence!,
        newBalances: signedState.balances!,
        programTransition: signedState.programTransition,
      },
      bobLeaseProvider as any,
      bobSigner,
    );
    const { signedState: fullState } = attachCounterpartySignature(
      updatedChannel,
      signedState,
      'bob',
      bobPartialState.signatures!.bob,
      bobPartialState.signingIndices!.bob,
      bobPartialState.closePackage,
    );

    expect(getStateBigInt(fullState, COUNTER_STATE_PORT)).toBe(15n);
    expect(fullState.balances).toEqual(channel.balances);
    expect(fullState.closePackage?.update.signatures.alice).toBeDefined();
    expect(fullState.closePackage?.update.signatures.bob).toBeDefined();
    expect((await verifyState(channel, fullState)).errors)
      .not.toEqual(expect.arrayContaining(['program validation failed: counter increment mismatch']));
  });

  it('CounterProgram rejects tampered counter state', async () => {
    const channel = makeTestChannel({
      programId: COUNTER_PROGRAM_ID,
      programVersion: 1,
      latestState: {
        sequence: 0,
        balances: { alice: 600n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [programNumberState(COUNTER_STATE_PORT, 10n)],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
    });
    const { signedState } = await applyProgramTransition(
      channel,
      { transition: { action: 'increment', inputs: { by: 5n } } },
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    );
    const tampered = {
      ...signedState,
      stateVariables: signedState.stateVariables!.map(v => v.port === COUNTER_STATE_PORT
        ? { ...v, value: 16n }
        : v),
      signatures: { alice: new Uint8Array(1088), bob: new Uint8Array(1088) },
      signingIndices: {
        alice: { addressIndex: 0, l1: 1, l2: 0 },
        bob: { addressIndex: 0, l1: 1, l2: 1 },
      },
    } as SignedChannelState;
    const { verifyState } = await import('../sign');

    expect((await verifyState(channel, tampered)).errors)
      .toEqual(expect.arrayContaining(['program validation failed: counter increment mismatch']));
  });

  it('resolves the built-in CounterProgram by id and version', () => {
    expect(resolveChannelProgram({ id: COUNTER_PROGRAM_ID, version: 1 })).toBe(CounterProgram);
  });

  it('counter helpers build standard ProgramTransition updates', async () => {
    const makeCounterChannel = (channelId: string) => makeTestChannel({
      channelId,
      programId: COUNTER_PROGRAM_ID,
      programVersion: 1,
      latestState: {
        sequence: 0,
        balances: { alice: 600n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [programNumberState(COUNTER_STATE_PORT, 10n)],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
    });
    const signer = makeMockSigner('alice', ALICE_PKD);

    const inc = await incrementCounter(makeCounterChannel('counter-helper-inc'), 2n, makeMockLeaseProvider() as any, signer);
    expect(inc.signedState.programTransition).toEqual({ action: 'increment', inputs: { by: 2n } });
    expect(getStateBigInt(inc.signedState as SignedChannelState, COUNTER_STATE_PORT)).toBe(12n);

    const dec = await decrementCounter(makeCounterChannel('counter-helper-dec'), 3n, makeMockLeaseProvider() as any, signer);
    expect(dec.signedState.programTransition).toEqual({ action: 'decrement', inputs: { by: 3n } });
    expect(getStateBigInt(dec.signedState as SignedChannelState, COUNTER_STATE_PORT)).toBe(7n);

    const set = await setCounter(makeCounterChannel('counter-helper-set'), 42n, makeMockLeaseProvider() as any, signer);
    expect(set.signedState.programTransition).toEqual({ action: 'set', inputs: { value: 42n } });
    expect(getStateBigInt(set.signedState as SignedChannelState, COUNTER_STATE_PORT)).toBe(42n);
  });

  it('exchanges CounterProgram transition over messaging and returns co-sign ACK', async () => {
    const [sideA, sideB] = createInMemoryPair();
    const peerA = new OmniaPeerImpl(sideA, { pubkey: '0xALICE' });
    const peerB = new OmniaPeerImpl(sideB, { pubkey: '0xBOB' });
    const initialState: SignedChannelState = {
      sequence: 0,
      balances: { alice: 600n, bob: 400n },
      pendingHTLCs: [],
      stateVariables: [programNumberState(COUNTER_STATE_PORT, 10n)],
      transactionHex: '',
      signatures: {},
      signingIndices: {},
    };
    const channel = makeTestChannel({
      programId: COUNTER_PROGRAM_ID,
      programVersion: 1,
      currentSequence: 0,
      latestState: initialState,
    });
    const aliceLeaseProvider = makeMockLeaseProvider();
    const bobLeaseProvider = makeMockLeaseProvider();
    const aliceSigner = makeMockSigner('alice', ALICE_PKD);
    const bobSigner = makeMockSigner('bob', BOB_PKD);
    const bobStore = new Map([[channel.channelId, channel]]);
    const acks: OmniaMessage[] = [];

    bindPeerIntegration(peerB, bobStore, { leaseProvider: bobLeaseProvider as any, signer: bobSigner });
    peerA.onMessage(msg => { if (msg.type === 'ACK') acks.push(msg); });

    const { channel: proposedChannel, signedState } = await applyProgramTransition(
      channel,
      { transition: { action: 'increment', inputs: { by: 5n } } },
      aliceLeaseProvider as any,
      aliceSigner,
    );
    await sendProgramTransitionStateUpdate(peerA, channel, signedState, 99);
    await waitNextTick(10);

    expect(acks).toHaveLength(1);
    const ackPayload = acks[0].payload as { counterpartyPartialState: Partial<SignedChannelState> };
    const bobPartialState = ackPayload.counterpartyPartialState;
    expect(bobPartialState.programTransition).toEqual({ action: 'increment', inputs: { by: 5n } });

    const { signedState: fullState } = attachCounterpartySignature(
      proposedChannel,
      signedState,
      'bob',
      bobPartialState.signatures!.bob,
      bobPartialState.signingIndices!.bob,
      bobPartialState.closePackage,
    );
    const { verifyState } = await import('../sign');

    expect(getStateBigInt(fullState, COUNTER_STATE_PORT)).toBe(15n);
    expect(fullState.closePackage?.update.signatures.bob).toBeDefined();
    expect((await verifyState(channel, fullState)).errors)
      .not.toEqual(expect.arrayContaining(['program validation failed: counter increment mismatch']));
    expect(bobStore.get(channel.channelId)?.latestState?.programTransition).toEqual({ action: 'increment', inputs: { by: 5n } });
    expect(bobStore.get(channel.channelId)?.latestState?.signatures.bob).toBeDefined();
    expect(bobStore.get(channel.channelId)?.currentSequence).toBe(1);

    peerA.disconnect();
    peerB.disconnect();
  });

  it('MeterProgram records usage and transfers payment between parties', async () => {
    const channel = makeTestChannel({
      programId: METER_PROGRAM_ID,
      programVersion: 1,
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
      },
    });

    const result = await recordMeterReading(
      channel,
      110n,
      2n,
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    );

    expect(result.signedState.programTransition).toEqual({ action: 'record_reading', inputs: { reading: 110n, unitPrice: 2n } });
    expect(result.signedState.balances).toEqual({ alice: 580n, bob: 420n });
    expect(getStateBigInt(result.signedState as SignedChannelState, METER_READING_PORT)).toBe(110n);
    expect(getStateBigInt(result.signedState as SignedChannelState, METER_USAGE_DELTA_PORT)).toBe(10n);
    expect(getStateBigInt(result.signedState as SignedChannelState, METER_PAYMENT_PORT)).toBe(20n);
  });

  it('MeterProgram rejects balance transfers that do not match usage payment', async () => {
    const { registerChannelProgram } = await import('../program');
    registerChannelProgram({
      ...MeterProgram,
      id: 'meter-tampered-balances',
    });
    const channel = makeTestChannel({
      programId: 'meter-tampered-balances',
      programVersion: 1,
      latestState: {
        sequence: 0,
        balances: { alice: 600n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [programNumberState(METER_READING_PORT, 100n)],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
    });
    // R2-SIGN-5: the local signing path runs the program validator, so the
    // tampered transfer is refused before any lease is reserved.
    await expect(applyProgramTransition(
      channel,
      {
        balances: { alice: 590n, bob: 410n },
        transition: { action: 'record_reading', inputs: { reading: 110n, unitPrice: 2n } },
      },
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    )).rejects.toThrow('program validation failed: meter balance transfer mismatch');
  });

  it('resolves the built-in MeterProgram by id and version', () => {
    expect(resolveChannelProgram({ id: METER_PROGRAM_ID, version: 1 })).toBe(MeterProgram);
  });
});

describe('@totemsdk/omnia — updateState (full lifecycle)', () => {
  let channel: OmniaChannel;
  let aliceSigner: ChannelSigner;
  let leaseProvider: ReturnType<typeof makeMockLeaseProvider>;

  beforeEach(() => {
    // Reset module-level watermarks so tests sharing channelId don't bleed state.
    _resetChannelWatermarks();
    channel = makeTestChannel();
    aliceSigner = makeMockSigner('alice', ALICE_PKD);
    leaseProvider = makeMockLeaseProvider();
  });

  it('single update: sequence increments, balances update', async () => {
    const result = await updateState(
      channel,
      { newBalances: { alice: 500n, bob: 500n } },
      leaseProvider as any,
      aliceSigner,
    );
    expect(result.channel.currentSequence).toBe(1);
    expect(result.channel.balances.alice).toBe(500n);
    expect(result.channel.balances.bob).toBe(500n);
    expect(result.signedState.sequence).toBe(1);
    expect(result.signedState.transactionHex).toBeTruthy();
  });

  it('full lifecycle: 5 consecutive updates succeed', async () => {
    let ch = channel;
    for (let i = 1; i <= 5; i++) {
      const newAlice = BigInt(600 - i * 10);
      const newBob = BigInt(400 + i * 10);
      const r = await updateState(
        ch,
        { newBalances: { alice: newAlice, bob: newBob } },
        leaseProvider as any,
        aliceSigner,
      );
      ch = r.channel;
      expect(ch.currentSequence).toBe(i);
      expect(ch.balances.alice).toBe(newAlice);
      expect(ch.balances.bob).toBe(newBob);
    }
    expect(ch.stateLog).toHaveLength(6); // open + 5 updates
    expect(ch.stateLog.map(e => e.event)).toEqual([
      'open', 'update', 'update', 'update', 'update', 'update',
    ]);
  });

  it('partial state has storeState=true flag via stateVariables', async () => {
    const r = await updateState(
      channel,
      { newBalances: { alice: 500n, bob: 500n } },
      leaseProvider as any,
      aliceSigner,
    );
    expect(r.signedState.stateVariables).toEqual(
      expect.arrayContaining([
        { port: 100, value: false, type: 'bool' },
        { port: 101, value: 1n, type: 'number' },
      ])
    );
    expect(r.signedState.stateVariables?.some(sv => sv.port === STATE_COMMITMENT_V2_PORT)).toBe(true);
  });

  it('updateState called on correctly returned channel succeeds (not stale)', async () => {
    const r = await updateState(
      channel,
      { newBalances: { alice: 500n, bob: 500n } },
      leaseProvider as any,
      aliceSigner,
    );
    await expect(
      updateState(r.channel, { newBalances: { alice: 500n, bob: 500n } }, leaseProvider as any, aliceSigner)
    ).resolves.toBeDefined();
  });

  it('releases the watermark after a signing failure so a retry can use the same sequence', async () => {
    const retryChannel = makeTestChannel({ channelId: '0xdeadbeef00000099' });
    const failingSigner: ChannelSigner = {
      publicKeyDigest: ALICE_PKD,
      sign: jest.fn()
        .mockRejectedValueOnce(new Error('wallet unavailable'))
        .mockImplementation(aliceSigner.sign as any),
    };

    await expect(
      updateState(
        retryChannel,
        { newBalances: { alice: 500n, bob: 500n } },
        leaseProvider as any,
        failingSigner,
      )
    ).rejects.toThrow('wallet unavailable');

    await expect(
      updateState(
        retryChannel,
        { newBalances: { alice: 500n, bob: 500n } },
        leaseProvider as any,
        aliceSigner,
      )
    ).resolves.toBeDefined();
  });

  it('DoubleSignError: stale channel copy signing different payload at same sequence', async () => {
    // Advance the authoritative watermark to sequence 1 by signing once.
    await updateState(
      channel,
      { newBalances: { alice: 500n, bob: 500n } },
      leaseProvider as any,
      aliceSigner,
    );
    // Now try to sign again at the same sequence (channel.currentSequence still 0,
    // so next proposed sequence is 1) but with a DIFFERENT payload (different balances).
    // The watermark is already at { sequence: 1, payloadHash: X }.
    // Different balances → different payloadHash → DoubleSignError.
    const { DoubleSignError } = await import('../errors');
    await expect(
      updateState(
        channel,  // stale copy: currentSequence=0, so it will attempt sequence 1 again
        { newBalances: { alice: 400n, bob: 600n } },  // different balances → different hash
        leaseProvider as any,
        aliceSigner,
      )
    ).rejects.toThrow(DoubleSignError);
  });

  it('SequenceError: stale channel copy trying to reuse sequence already passed', async () => {
    // Advance to sequence 2 by signing twice with the correctly updated channel.
    const r1 = await updateState(
      channel,
      { newBalances: { alice: 500n, bob: 500n } },
      leaseProvider as any,
      aliceSigner,
    );
    await updateState(
      r1.channel,  // correct updated channel (currentSequence=1)
      { newBalances: { alice: 480n, bob: 520n } },
      leaseProvider as any,
      aliceSigner,
    );
    // Watermark is now at sequence 2. The original stale channel copy (currentSequence=0)
    // would produce newSequence=1, which is < watermark.sequence(2) → SequenceError.
    await expect(
      updateState(
        channel,  // stale copy: currentSequence=0 → newSequence=1, but watermark is at 2
        { newBalances: { alice: 500n, bob: 500n } },
        leaseProvider as any,
        aliceSigner,
      )
    ).rejects.toThrow(SequenceError);
  });

  it('throws BalanceConservationError when balances do not sum to totalValue', async () => {
    await expect(
      updateState(
        channel,
        { newBalances: { alice: 600n, bob: 401n } },
        leaseProvider as any,
        aliceSigner,
      )
    ).rejects.toThrow(BalanceConservationError);
  });

  it('throws ChannelStatusError when channel is not active', async () => {
    const closedChannel = { ...channel, status: 'closed' as const };
    await expect(
      updateState(closedChannel, { newBalances: { alice: 500n, bob: 500n } }, leaseProvider as any, aliceSigner)
    ).rejects.toThrow(ChannelStatusError);
  });

  it('returns CAPACITY_NEAR_EXHAUSTION error at ≥95% of the WOTS leaves', async () => {
    const nearExhaustedChannel = makeTestChannel({
      currentSequence: 1945, // next state uses 2 leaves: (1945+1)*2 = 95% of 4096
    });
    const result = await updateState(
      nearExhaustedChannel,
      { newBalances: { alice: 500n, bob: 500n } },
      leaseProvider as any,
      aliceSigner,
    );
    expect(result.error).toBe('CAPACITY_NEAR_EXHAUSTION');
    expect(result.signedState).toBeDefined();
    expect(leaseProvider.reserveKeyUse).not.toHaveBeenCalled();
  });

  it('leaseProvider.reserveKeyUse and commitKeyUse called per update', async () => {
    await updateState(
      channel,
      { newBalances: { alice: 500n, bob: 500n } },
      leaseProvider as any,
      aliceSigner,
    );
    expect(leaseProvider.reserveKeyUse).toHaveBeenCalledTimes(2);
    expect(leaseProvider.commitKeyUse).toHaveBeenCalledTimes(2);
    expect(leaseProvider.reserveKeyUse.mock.calls.map(call => call[0].purpose)).toEqual([
      'channel-update-seq-1',
      'channel-settlement-seq-1',
    ]);
  });
});

describe('@totemsdk/omnia — attachCounterpartySignature', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  it('merges counterparty signature into signed state', async () => {
    const channel = makeTestChannel();
    const aliceSigner = makeMockSigner('alice', ALICE_PKD);
    const bobSigner = makeMockSigner('bob', BOB_PKD);
    const aliceLeaseProvider = makeMockLeaseProvider();
    const bobLeaseProvider = makeMockLeaseProvider();

    const { channel: ch1, signedState } = await updateState(
      channel,
      { newBalances: { alice: 500n, bob: 500n } },
      aliceLeaseProvider as any,
      aliceSigner,
    );

    const { signState } = await import('../sign');
    const bobPartialState = await signState(
      channel,
      { newSequence: signedState.sequence!, newBalances: signedState.balances! },
      bobLeaseProvider as any,
      bobSigner,
    );

    const { signedState: fullState } = attachCounterpartySignature(
      ch1,
      signedState,
      'bob',
      bobPartialState.signatures!.bob,
      bobPartialState.signingIndices!.bob,
      bobPartialState.closePackage,
    );

    expect(fullState.signatures['alice']).toBeDefined();
    expect(fullState.signatures['bob']).toBe(bobPartialState.signatures!.bob);
    expect(fullState.signingIndices['bob']).toBe(bobPartialState.signingIndices!.bob);
    expect(fullState.sequence).toBe(1);
    expect(fullState.closePackage?.update.signatures['bob']).toBeDefined();
    expect(fullState.closePackage?.settlement.signatures['bob']).toBeDefined();
  });

  it('preserves ProgramTransition when merging counterparty signature', async () => {
    const channel = makeTestChannel();
    const aliceSigner = makeMockSigner('alice', ALICE_PKD);
    const bobSigner = makeMockSigner('bob', BOB_PKD);
    const aliceLeaseProvider = makeMockLeaseProvider();
    const bobLeaseProvider = makeMockLeaseProvider();
    const programTransition = { action: 'meter_reading', inputs: { meterReading: 88n } };

    const { channel: ch1, signedState } = await updateState(
      channel,
      { newBalances: { alice: 500n, bob: 500n }, programTransition },
      aliceLeaseProvider as any,
      aliceSigner,
    );

    const { signState } = await import('../sign');
    const bobPartialState = await signState(
      channel,
      { newSequence: signedState.sequence!, newBalances: signedState.balances!, programTransition },
      bobLeaseProvider as any,
      bobSigner,
    );

    const { signedState: fullState } = attachCounterpartySignature(
      ch1,
      signedState,
      'bob',
      bobPartialState.signatures!.bob,
      bobPartialState.signingIndices!.bob,
      bobPartialState.closePackage,
    );

    expect(fullState.programTransition).toEqual(programTransition);
  });

  it('merges a complete counterparty close package into latest state', async () => {
    const channel = makeTestChannel();
    const aliceSigner = makeMockSigner('alice', ALICE_PKD);
    const bobSigner = makeMockSigner('bob', BOB_PKD);
    const aliceLeaseProvider = makeMockLeaseProvider();
    const bobLeaseProvider = makeMockLeaseProvider();

    const { channel: ch1, signedState } = await updateState(
      channel,
      { newBalances: { alice: 500n, bob: 500n } },
      aliceLeaseProvider as any,
      aliceSigner,
    );
    const { signState } = await import('../sign');
    const bobPartialState = await signState(
      channel,
      { newSequence: signedState.sequence!, newBalances: signedState.balances! },
      bobLeaseProvider as any,
      bobSigner,
    );

    const { signedState: fullState } = attachCounterpartySignature(
      ch1,
      signedState,
      'bob',
      bobPartialState.signatures!.bob,
      bobPartialState.signingIndices!.bob,
      bobPartialState.closePackage,
    );

    expect(fullState.closePackage?.update.signatures.alice).toBeDefined();
    expect(fullState.closePackage?.update.signatures.bob).toBeDefined();
    expect(fullState.closePackage?.settlement.signatures.alice).toBeDefined();
    expect(fullState.closePackage?.settlement.signatures.bob).toBeDefined();
    expect(fullState.closePackage?.settlement.txDigest).not.toBe(fullState.closePackage?.update.txDigest);
    expect(deserializeTxDraft(fullState.closePackage!.settlement.txHex).inputs[0].coinId).toBe(COINID_ELTOO);
  });
});

describe('@totemsdk/omnia — close packages', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  it('builds unsigned update and settlement artifacts bound to STATE(102)', () => {
    const channel = makeTestChannel();
    const updateDraft = buildUpdateTx(channel, 1, { alice: 500n, bob: 500n }, []);
    const closePackage = buildUnsignedClosePackage(channel, {
      sequence: 1,
      balances: { alice: 500n, bob: 500n },
      pendingHTLCs: [],
      stateVariables: updateDraft.stateVariables,
    });

    expect(closePackage.version).toBe(1);
    expect(closePackage.channelId).toBe(channel.channelId);
    expect(closePackage.update.txDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(closePackage.settlement.txDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(closePackage.update.txDigest).not.toBe(closePackage.settlement.txDigest);
    expect(deserializeTxDraft(closePackage.update.txHex).inputs[0].coinId).toBe(COINID_ELTOO);
    expect(deserializeTxDraft(closePackage.settlement.txHex).inputs[0].coinId).toBe(COINID_ELTOO);
  });

  it('detects incomplete close packages', async () => {
    const channel = makeTestChannel();
    const leaseProvider = makeMockLeaseProvider();
    const aliceSigner = makeMockSigner('alice', ALICE_PKD);
    const { signedState } = await updateState(
      channel,
      { newBalances: { alice: 500n, bob: 500n } },
      leaseProvider as any,
      aliceSigner,
    );

    const result = verifyClosePackage(channel, signedState as SignedChannelState);
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(expect.arrayContaining([
      'missing update close artifact signature for bob',
      'missing settlement close artifact signature for bob',
    ]));
  });

  it('verifies a close package after the signed state becomes latestState (exit path 5/5)', async () => {
    const initial = makeTestChannel({
      programId: COUNTER_PROGRAM_ID,
      programVersion: 1,
      fundingScript: CounterProgram.buildScript([alice, bob]),
      latestState: {
        sequence: 0,
        balances: { alice: 600n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [programNumberState(COUNTER_STATE_PORT, 10n)],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
    });
    const { signedState } = await incrementCounter(
      initial,
      5n,
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    );

    // CounterProgram derives STATE(120) from the previous state. Once the update
    // is co-signed it *is* `latestState`, so a verifier that recomputes with
    // `latestState` as the previous state describes the next value and reports a
    // tx mismatch — the channel can never close unilaterally.
    const advanced = { ...initial, latestState: signedState } as OmniaChannel;
    const result = verifyClosePackage(advanced, signedState);

    expect(result.errors).not.toEqual(expect.arrayContaining(['close package update tx mismatch']));
    expect(result.errors).not.toEqual(expect.arrayContaining(['close package settlement tx mismatch']));
    // Only the counterparty co-signatures are outstanding.
    expect(result.errors.every((error) => error.startsWith('missing '))).toBe(true);
  });

  it('refuses to merge close packages with different artifacts', () => {
    const channel = makeTestChannel();
    const updateDraftA = buildUpdateTx(channel, 1, { alice: 500n, bob: 500n }, []);
    const updateDraftB = buildUpdateTx(channel, 1, { alice: 700n, bob: 300n }, []);
    const closePackageA = buildUnsignedClosePackage(channel, {
      sequence: 1,
      balances: { alice: 500n, bob: 500n },
      pendingHTLCs: [],
      stateVariables: updateDraftA.stateVariables,
    });
    const closePackageB = buildUnsignedClosePackage(channel, {
      sequence: 1,
      balances: { alice: 700n, bob: 300n },
      pendingHTLCs: [],
      stateVariables: updateDraftB.stateVariables,
    });

    expect(() => mergeClosePackages(closePackageA, closePackageB)).toThrow('different artifacts');
  });
});

describe('@totemsdk/omnia — channel persistence and recovery', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  it('serializes durable channel snapshots without runtime signers', async () => {
    const channel = makeTestChannel({ localSigner: makeMockSigner('alice', ALICE_PKD) });
    const { channel: signedChannel } = await makeCompleteSignedState(channel, { alice: 550n, bob: 450n });

    const recovered = recoverChannel(serializeChannelSnapshot(signedChannel));

    expect(recovered.localSigner).toBeUndefined();
    expect(recovered.latestState?.signatures.alice).toBeInstanceOf(Uint8Array);
    expect(recovered.latestState?.signatures.bob).toBeInstanceOf(Uint8Array);
    expect(recovered.latestState?.closePackage?.update.signatures.alice).toBeInstanceOf(Uint8Array);
    expect(recovered.latestState?.closePackage?.settlement.signatures.bob).toBeInstanceOf(Uint8Array);
    expect(recovered.totalValue).toBe(1000n);
    expect(recovered.balances).toEqual({ alice: 550n, bob: 450n });
  });

  it('recovers latest signed state and unilateral close progress', async () => {
    const channel = makeTestChannel();
    const { channel: signedChannel } = await makeCompleteSignedState(channel, { alice: 500n, bob: 500n });
    const closingChannel = {
      ...signedChannel,
      status: 'closing_unilateral' as const,
      unilateralClose: {
        channelId: signedChannel.channelId,
        sequence: signedChannel.currentSequence,
        updateTxHex: signedChannel.latestState!.closePackage!.update.txHex,
        settlementTxHex: signedChannel.latestState!.closePackage!.settlement.txHex,
        contestStartBlock: 10,
        contestDeadlineBlock: 70,
        status: 'update_broadcast' as const,
        updateTxpowId: '0xupdate',
      },
    };

    const recovered = recoverChannelSnapshot(serializeChannelSnapshot(closingChannel));

    expect(recovered.warnings).toEqual([]);
    expect(recovered.latestSignedState?.sequence).toBe(1);
    expect(recovered.channel.unilateralClose?.settlementTxHex).toBe(closingChannel.unilateralClose.settlementTxHex);
    expect(recovered.channel.status).toBe('closing_unilateral');
  });

  it('keeps pendingProposal durable to block conflicting retry after restart', async () => {
    const channel = makeTestChannel();
    const leaseProvider = makeMockLeaseProvider();
    const aliceSigner = makeMockSigner('alice', ALICE_PKD);
    const { channel: partialChannel } = await updateState(
      channel,
      { newBalances: { alice: 590n, bob: 410n } },
      leaseProvider as any,
      aliceSigner,
    );

    _resetChannelWatermarks();
    const recovered = recoverChannel(serializeChannelSnapshot(partialChannel));

    await expect(updateState(
      { ...recovered, currentSequence: 0 },
      { newBalances: { alice: 580n, bob: 420n } },
      makeMockLeaseProvider() as any,
      aliceSigner,
    )).rejects.toThrow(DoubleSignError);
  });

  it('rejects snapshots that violate balance conservation', () => {
    const snapshot = snapshotChannel(makeTestChannel({ balances: { alice: 999n, bob: 999n } }));

    expect(() => recoverChannelSnapshot(snapshot)).toThrow('balance conservation failed');
  });

  it('recovers legacy raw channel JSON rows', () => {
    const channel = makeTestChannel({
      localSigner: makeMockSigner('alice', ALICE_PKD),
      latestState: {
        sequence: 1,
        balances: { alice: 600n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [],
        transactionHex: '0x1234',
        signatures: { alice: new Uint8Array([9, 8, 7]) },
        signingIndices: { alice: { addressIndex: 0, l1: 0, l2: 1 } },
      },
      currentSequence: 1,
    });
    const legacyJson = JSON.stringify(channel, (_key, value) => typeof value === 'bigint' ? { __omniaBigInt: value.toString() } : value);

    const recovered = recoverChannel(legacyJson);

    expect(recovered.localSigner).toBeUndefined();
    expect(recovered.programId).toBe('eltoo-payment');
    expect(recovered.latestState?.signatures.alice).toBeInstanceOf(Uint8Array);
    expect(Array.from(recovered.latestState!.signatures.alice)).toEqual([9, 8, 7]);
  });
});

describe('@totemsdk/omnia — getChannelReceipt', () => {
  it('returns receipt with correct capacityUsed and sequence', () => {
    const channel = makeTestChannel({ currentSequence: 3 });
    const state: SignedChannelState = {
      sequence: 3,
      balances: { alice: 600n, bob: 400n },
      pendingHTLCs: [],
      stateVariables: [],
      transactionHex: '',
      signatures: {},
      signingIndices: {},
    };
    const receipt = getChannelReceipt(channel, state);
    expect(receipt.sequence).toBe(3);
    expect(receipt.capacityUsed).toBe(6);
    expect(receipt.capacityTotal).toBe(WOTS_CAPACITY_TOTAL);
    expect(receipt.channelId).toBe(channel.channelId);
  });
});

describe('@totemsdk/omnia — HTLC lifecycle', () => {
  let channel: OmniaChannel;
  let aliceSigner: ChannelSigner;
  let leaseProvider: ReturnType<typeof makeMockLeaseProvider>;

  beforeEach(() => {
    _resetChannelWatermarks();
    channel = makeTestChannel();
    aliceSigner = makeMockSigner('alice', ALICE_PKD);
    leaseProvider = makeMockLeaseProvider();
  });

  it('addHTLC: deducts from sender, creates HTLC record with pending status', async () => {
    const params: AddHTLCParams = {
      amount: 100n,
      hashlock: 'aabbcc00'.repeat(8),
      timeoutBlock: 1000n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    };
    const result = await addHTLC(channel, params, leaseProvider as any, aliceSigner);
    expect(result.channel.balances.alice).toBe(500n);
    expect(result.channel.balances.bob).toBe(400n);
    expect(result.channel.pendingHTLCs).toHaveLength(1);
    expect(result.channel.pendingHTLCs[0].status).toBe('pending');
    expect(result.channel.pendingHTLCs[0].amount).toBe(100n);
    expect(result.htlcId).toBeTruthy();
    expect(result.partialState.stateVariables).toEqual(
      expect.arrayContaining([{ port: 100, value: false, type: 'bool' }])
    );
  });

  it('addHTLC: throws if sender has insufficient balance', async () => {
    const params: AddHTLCParams = {
      amount: 700n, // alice only has 600n
      hashlock: 'aabbcc00'.repeat(8),
      timeoutBlock: 1000n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    };
    await expect(addHTLC(channel, params, leaseProvider as any, aliceSigner))
      .rejects.toThrow('Insufficient balance');
  });

  it('fulfillHTLC: restores amount to recipient, marks HTLC as fulfilled', async () => {
    const { preimage, hash } = require('@totemsdk/core').HTLCHelper.generateSecret();
    const params: AddHTLCParams = {
      amount: 100n,
      hashlock: hash,
      timeoutBlock: 1000n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    };
    const { channel: ch1, htlcId } = await addHTLC(channel, params, leaseProvider as any, aliceSigner);
    const bobSigner = makeMockSigner('bob', BOB_PKD);
    const { channel: ch2 } = await fulfillHTLC(ch1, htlcId, preimage, leaseProvider as any, makeTipProvider(0) as any, bobSigner);

    expect(ch2.pendingHTLCs[0].status).toBe('fulfilled');
    expect(ch2.balances.bob).toBe(400n + 100n);
    expect(ch2.balances.alice).toBe(500n);
  });

  // R2-CH-1: the transition out of `pending` is where the value moves. The
  // terms that were locked must be the terms that are released, and the credit
  // must be the locked amount — not whatever the terminal record claims.
  it('rejects a fulfilment whose locked amount was shrunk (R2-CH-1)', async () => {
    const { preimage, hash } = require('@totemsdk/core').HTLCHelper.generateSecret();
    const { channel: ch1, htlcId } = await addHTLC(channel, {
      amount: 100n,
      hashlock: hash,
      timeoutBlock: 1000n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    }, leaseProvider as any, aliceSigner);

    // Payer claims fulfilment of 10 atoms and credits bob only 10, moving the
    // other 90 back to itself. Conservation holds, so only the terms check
    // stands between the recipient and a 90-atom loss.
    const tampered = {
      sequence: ch1.currentSequence + 1,
      balances: { alice: 590n, bob: 410n },
      pendingHTLCs: [{ ...ch1.pendingHTLCs[0], status: 'fulfilled' as const, amount: 10n }],
      stateVariables: [],
      transactionHex: '',
      signatures: {},
      signingIndices: {},
    } as SignedChannelState;

    const { verifyState } = await import('../sign');
    const errors = (await verifyState(ch1, tampered, { preimage })).errors;

    expect(errors).toEqual(expect.arrayContaining([
      `HTLC ${htlcId} terms changed when it became 'fulfilled'`,
      `HTLC ${htlcId} fulfilment does not credit its recipient`,
    ]));
  });

  it('rejects a timeout whose locked amount was shrunk (R2-CH-1)', async () => {
    const { hash } = require('@totemsdk/core').HTLCHelper.generateSecret();
    const { channel: ch1, htlcId } = await addHTLC(channel, {
      amount: 100n,
      hashlock: hash,
      timeoutBlock: 1000n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    }, leaseProvider as any, aliceSigner);

    // Sender times out only 10 of the 100 it locked and keeps the rest.
    const tampered = {
      sequence: ch1.currentSequence + 1,
      balances: { alice: 510n, bob: 490n },
      pendingHTLCs: [{ ...ch1.pendingHTLCs[0], status: 'timed_out' as const, amount: 10n }],
      stateVariables: [],
      transactionHex: '',
      signatures: {},
      signingIndices: {},
    } as SignedChannelState;

    const { verifyState } = await import('../sign');
    const errors = (await verifyState(ch1, tampered, { chainHeight: 1001 })).errors;

    expect(errors).toEqual(expect.arrayContaining([
      `HTLC ${htlcId} terms changed when it became 'timed_out'`,
      `HTLC ${htlcId} timeout does not refund its sender`,
    ]));
  });

  // R2-WIT-1: the co-signer requires every prior HTLC record in the state, but
  // the update builder filtered to pending — so every ordinary update after the
  // first settled HTLC was rejected as "terminal HTLC … was removed from
  // history", and the host could only hide it by patching the payload after
  // signing.
  it('keeps terminal HTLC history in the next update (R2-WIT-1)', async () => {
    const { preimage, hash } = require('@totemsdk/core').HTLCHelper.generateSecret();
    const { channel: ch1, htlcId } = await addHTLC(channel, {
      amount: 100n,
      hashlock: hash,
      timeoutBlock: 1000n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    }, leaseProvider as any, aliceSigner);
    const bobSigner = makeMockSigner('bob', BOB_PKD);
    const { channel: ch2 } = await fulfillHTLC(
      ch1, htlcId, preimage, leaseProvider as any, makeTipProvider(0) as any, bobSigner,
    );

    const { signedState } = await updateState(
      ch2,
      { newBalances: { alice: 500n, bob: 500n } },
      makeMockLeaseProvider() as any,
      aliceSigner,
    );

    expect(signedState.pendingHTLCs).toEqual([
      expect.objectContaining({ htlcId, status: 'fulfilled' }),
    ]);

    const { verifyState } = await import('../sign');
    const errors = (await verifyState(ch2, signedState as SignedChannelState, { preimage })).errors;
    expect(errors).not.toEqual(
      expect.arrayContaining([`terminal HTLC ${htlcId} was removed from history`]),
    );
  });

  it('fulfillHTLC: throws on wrong preimage', async () => {
    const { hash } = require('@totemsdk/core').HTLCHelper.generateSecret();
    const params: AddHTLCParams = {
      amount: 100n,
      hashlock: hash,
      timeoutBlock: 1000n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    };
    const { channel: ch1, htlcId } = await addHTLC(channel, params, leaseProvider as any, aliceSigner);
    const wrongPreimage = 'ff'.repeat(32);
    await expect(fulfillHTLC(ch1, htlcId, wrongPreimage, leaseProvider as any, makeTipProvider(0) as any, aliceSigner))
      .rejects.toThrow('Preimage does not match');
  });

  it('addHTLC: rejects a counterparty that is not the channel counterparty', async () => {
    const { hash } = require('@totemsdk/core').HTLCHelper.generateSecret();
    await expect(addHTLC(channel, {
      amount: 100n,
      hashlock: hash,
      timeoutBlock: 1000n,
      direction: 'offered',
      counterpartPublicKeyDigest: '0x' + 'ff'.repeat(32),
    }, leaseProvider as any, aliceSigner)).rejects.toThrow(/not the channel counterparty/);
  });

  it('addHTLC: rejects a malformed hashlock', async () => {
    await expect(addHTLC(channel, {
      amount: 100n,
      hashlock: 'abcd',
      timeoutBlock: 1000n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    }, leaseProvider as any, aliceSigner)).rejects.toThrow(/32-byte hex/);
  });

  it('fulfillHTLC: rejects a fulfil after the timeout', async () => {
    const { preimage, hash } = require('@totemsdk/core').HTLCHelper.generateSecret();
    const { channel: ch1, htlcId } = await addHTLC(channel, {
      amount: 100n,
      hashlock: hash,
      timeoutBlock: 1000n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    }, leaseProvider as any, aliceSigner);

    await expect(fulfillHTLC(ch1, htlcId, preimage, leaseProvider as any, makeTipProvider(1001) as any, makeMockSigner('bob', BOB_PKD)))
      .rejects.toThrow(/expired/);
  });

  it('fulfilment receipt is bound to a signed state', async () => {
    const { preimage, hash } = require('@totemsdk/core').HTLCHelper.generateSecret();
    const bobSigner = makeMockSigner('bob', BOB_PKD);
    const added = await addHTLC(channel, {
      amount: 100n,
      hashlock: hash,
      timeoutBlock: 1000n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    }, leaseProvider as any, aliceSigner);
    const ch1 = added.channel;
    const htlcId = added.htlcId;
    const { channel: ch2, partialState } = await fulfillHTLC(ch1, htlcId, preimage, leaseProvider as any, makeTipProvider(0) as any, bobSigner);

    const transition = { previous: added.partialState as any, next: partialState as any };
    const receipt = buildHtlcFulfillmentReceipt(ch2, transition, htlcId, 1234);
    expect(verifyHtlcFulfillmentReceipt(ch2, transition, receipt)).toBe(true);
    expect(verifyHtlcFulfillmentReceipt(ch2, transition, { ...receipt, amount: 999n })).toBe(false);
  });

  // ── OMN-093: one canonical boundary ────────────────────────────────────────
  it('OMN-093: refuses a fulfil at exactly the timeout block', async () => {
    const { preimage, hash } = require('@totemsdk/core').HTLCHelper.generateSecret();
    const added = await addHTLC(channel, {
      amount: 100n,
      hashlock: hash,
      timeoutBlock: 1000n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    }, leaseProvider as any, aliceSigner);

    await expect(fulfillHTLC(
      added.channel,
      added.htlcId,
      preimage,
      leaseProvider as any,
      makeTipProvider(1000) as any,
      makeMockSigner('bob', BOB_PKD),
    )).rejects.toThrow(/expired/);
  });

  it('OMN-093: the refund path owns the exact timeout block', async () => {
    const { channel: ch1, htlcId } = await addHTLC(channel, {
      amount: 100n,
      hashlock: 'aabbcc00'.repeat(8),
      timeoutBlock: 500n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    }, leaseProvider as any, aliceSigner);

    const { channel: ch2 } = await timeoutHTLC(ch1, htlcId, leaseProvider as any, makeTipProvider(500) as any, aliceSigner);
    expect(ch2.pendingHTLCs[0].status).toBe('timed_out');
  });

  it('OMN-093: one exported predicate decides the boundary', () => {
    const htlc = { timeoutBlock: 1000n } as any;
    expect(htlcTransitionEligibility(htlc, 999n)).toBe('claim');
    expect(htlcTransitionEligibility(htlc, 1000n)).toBe('refund');
    expect(htlcTransitionEligibility(htlc, 1001n)).toBe('refund');
  });

  // ── OMN-094: receipts bind the authenticated transition ────────────────────
  async function fulfilledTransition() {
    const { preimage, hash } = require('@totemsdk/core').HTLCHelper.generateSecret();
    const added = await addHTLC(channel, {
      amount: 100n,
      hashlock: hash,
      timeoutBlock: 1000n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    }, leaseProvider as any, aliceSigner);
    const { channel: ch2, partialState } = await fulfillHTLC(
      added.channel,
      added.htlcId,
      preimage,
      leaseProvider as any,
      makeTipProvider(0) as any,
      makeMockSigner('bob', BOB_PKD),
    );
    return { channel: ch2, htlcId: added.htlcId, transition: { previous: added.partialState as any, next: partialState as any } };
  }

  it('OMN-094: refuses a receipt whose states do not move the HTLC amount', async () => {
    const { channel: ch2, htlcId, transition } = await fulfilledTransition();
    const noDelta = { ...transition, next: { ...transition.next, balances: { ...transition.previous.balances } } };
    expect(() => buildHtlcFulfillmentReceipt(ch2, noDelta, htlcId)).toThrow(/not the HTLC amount/);
  });

  it('OMN-094: the receipt binds both state commitments', async () => {
    const { channel: ch2, htlcId, transition } = await fulfilledTransition();
    const receipt = buildHtlcFulfillmentReceipt(ch2, transition, htlcId, 99);
    expect(verifyHtlcFulfillmentReceipt(ch2, transition, receipt)).toBe(true);
    expect(verifyHtlcFulfillmentReceipt(ch2, transition, {
      ...receipt,
      previousStateCommitmentV2: '0'.repeat(64),
    })).toBe(false);
  });

  it('OMN-094: a predecessor that never held the HTLC is rejected', async () => {
    const { channel: ch2, htlcId, transition } = await fulfilledTransition();
    const wrongPrevious = { ...transition, previous: { ...transition.previous, pendingHTLCs: [] } };
    expect(() => buildHtlcFulfillmentReceipt(ch2, wrongPrevious, htlcId))
      .toThrow(/not pending in the predecessor/);
  });

  // The receipt exists so a *pool* can consume it as a fee earn-proof. A pool
  // never has the builder's module internals: it must be able to import the
  // verifier from the package entry and check a receipt it did not build.
  it('the receipt verifier is reachable from the package entry (public API)', async () => {
    const fromEntry = require('../index') as typeof import('../index');
    const { channel: ch2, htlcId, transition } = await fulfilledTransition();
    const receipt = fromEntry.buildHtlcFulfillmentReceipt(ch2, transition, htlcId, 4242);

    expect(fromEntry.verifyHtlcFulfillmentReceipt(ch2, transition, receipt)).toBe(true);
    // A receipt re-hashed to a different successor commitment is not the
    // transition it claims to describe.
    expect(fromEntry.verifyHtlcFulfillmentReceipt(ch2, transition, {
      ...receipt,
      stateCommitmentV2: '0'.repeat(64),
    })).toBe(false);
  });

  it('timeoutHTLC: reclaims amount to sender when block >= timeoutBlock', async () => {
    const params: AddHTLCParams = {
      amount: 100n,
      hashlock: 'aabbcc00'.repeat(8),
      timeoutBlock: 500n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    };
    const { channel: ch1, htlcId } = await addHTLC(channel, params, leaseProvider as any, aliceSigner);
    const { channel: ch2 } = await timeoutHTLC(ch1, htlcId, leaseProvider as any, makeTipProvider(501) as any, aliceSigner);
    expect(ch2.pendingHTLCs[0].status).toBe('timed_out');
    expect(ch2.balances.alice).toBe(600n);
  });

  it('timeoutHTLC: throws if block < timeoutBlock', async () => {
    const params: AddHTLCParams = {
      amount: 100n,
      hashlock: 'aabbcc00'.repeat(8),
      timeoutBlock: 500n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    };
    const { channel: ch1, htlcId } = await addHTLC(channel, params, leaseProvider as any, aliceSigner);
    await expect(timeoutHTLC(ch1, htlcId, leaseProvider as any, makeTipProvider(499) as any, aliceSigner))
      .rejects.toThrow('has not yet timed out');
  });

  it('total value conserved after add+fulfill cycle', async () => {
    const { preimage, hash } = require('@totemsdk/core').HTLCHelper.generateSecret();
    const params: AddHTLCParams = {
      amount: 200n,
      hashlock: hash,
      timeoutBlock: 1000n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    };
    const { channel: ch1 } = await addHTLC(channel, params, leaseProvider as any, aliceSigner);
    const htlcId = ch1.pendingHTLCs[0].htlcId;
    const bobSigner = makeMockSigner('bob', BOB_PKD);
    const { channel: ch2 } = await fulfillHTLC(ch1, htlcId, preimage, leaseProvider as any, makeTipProvider(0) as any, bobSigner);

    const totalAfter = ch2.balances.alice + ch2.balances.bob;
    expect(totalAfter).toBe(channel.totalValue);
  });

  it('addHTLC: returns CAPACITY_NEAR_EXHAUSTION error at ≥95% capacity without mutating channel', async () => {
    const nearExhausted = makeTestChannel({ currentSequence: Math.ceil(WOTS_CAPACITY_TOTAL * 0.95 / 2) });
    const params: AddHTLCParams = {
      amount: 100n,
      hashlock: 'aabbcc00'.repeat(8),
      timeoutBlock: 1000n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    };
    const result = await addHTLC(nearExhausted, params, leaseProvider as any, aliceSigner);
    expect(result.error).toBe('CAPACITY_NEAR_EXHAUSTION');
    expect(result.channel.currentSequence).toBe(nearExhausted.currentSequence);
  });

  it('addHTLC: DoubleSignError — stale copy trying to sign a different payload at same sequence', async () => {
    const params: AddHTLCParams = {
      amount: 100n,
      hashlock: 'aabbcc00'.repeat(8),
      timeoutBlock: 1000n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    };
    await addHTLC(channel, params, leaseProvider as any, aliceSigner);
    const params2: AddHTLCParams = { ...params, amount: 150n };
    await expect(addHTLC(channel, params2, leaseProvider as any, aliceSigner))
      .rejects.toThrow(DoubleSignError);
  });

  it('fulfillHTLC: returns CAPACITY_NEAR_EXHAUSTION error at ≥95% capacity without mutating channel', async () => {
    const { preimage, hash } = require('@totemsdk/core').HTLCHelper.generateSecret();
    const params: AddHTLCParams = {
      amount: 100n,
      hashlock: hash,
      timeoutBlock: 1000n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    };
    const { channel: ch1, htlcId } = await addHTLC(channel, params, leaseProvider as any, aliceSigner);
    const nearExhausted: OmniaChannel = { ...ch1, currentSequence: Math.ceil(WOTS_CAPACITY_TOTAL * 0.95 / 2) };
    const bobSigner = makeMockSigner('bob', BOB_PKD);
    const result = await fulfillHTLC(nearExhausted, htlcId, preimage, leaseProvider as any, makeTipProvider(0) as any, bobSigner);
    expect(result.error).toBe('CAPACITY_NEAR_EXHAUSTION');
    expect(result.channel.currentSequence).toBe(nearExhausted.currentSequence);
  });

  it('timeoutHTLC: returns CAPACITY_NEAR_EXHAUSTION error at ≥95% capacity without mutating channel', async () => {
    const params: AddHTLCParams = {
      amount: 100n,
      hashlock: 'aabbcc00'.repeat(8),
      timeoutBlock: 500n,
      direction: 'offered',
      counterpartPublicKeyDigest: BOB_PKD,
    };
    const { channel: ch1, htlcId } = await addHTLC(channel, params, leaseProvider as any, aliceSigner);
    const nearExhausted: OmniaChannel = { ...ch1, currentSequence: Math.ceil(WOTS_CAPACITY_TOTAL * 0.95 / 2) };
    const result = await timeoutHTLC(nearExhausted, htlcId, leaseProvider as any, makeTipProvider(500) as any, aliceSigner);
    expect(result.error).toBe('CAPACITY_NEAR_EXHAUSTION');
    expect(result.channel.currentSequence).toBe(nearExhausted.currentSequence);
  });
});

describe('@totemsdk/omnia — settlement', () => {
  let channel: OmniaChannel;
  let aliceSigner: ChannelSigner;
  let leaseProvider: ReturnType<typeof makeMockLeaseProvider>;

  beforeEach(() => {
    _resetChannelWatermarks();
    channel = makeTestChannel({ currentSequence: 5 });
    aliceSigner = makeMockSigner('alice', ALICE_PKD);
    leaseProvider = makeMockLeaseProvider();
  });

  it('proposeSettlement: returns settlementPayload with correct channelId and sequence', async () => {
    channel.onChainSequence = 5;
    const partyAddresses = { alice: ALICE_SETTLEMENT, bob: BOB_SETTLEMENT };
    const { settlementPayload, partialState } = await proposeSettlement(channel, leaseProvider as any, { partyAddresses: partyAddresses, signer: aliceSigner });
    expect(settlementPayload.channelId).toBe(channel.channelId);
    expect(settlementPayload.sequence).toBe(5);
    expect(settlementPayload.settlementTxHex).toBeTruthy();
    expect(settlementPayload.balances.alice).toBe(600n);
    expect(settlementPayload.balances.bob).toBe(400n);
  });

  it('rejects a settlement request whose transaction does not match the channel', async () => {
    channel.onChainSequence = 5;
    const request = buildSettlementSigningRequest(channel);
    const tampered = { ...request, settlementTxHex: request.settlementTxHex.replace(/^../, 'ff') };
    await expect(signSettlementRequest(channel, tampered, leaseProvider as any, aliceSigner))
      .rejects.toThrow(/does not match the channel state/);
  });

  it('rejects a settlement address override that disagrees with the channel', async () => {
    channel.onChainSequence = 5;
    const request = {
      ...buildSettlementSigningRequest(channel),
      partyAddresses: { alice: ALICE_SETTLEMENT, bob: '0x' + 'dd'.repeat(32) },
    };
    await expect(signSettlementRequest(channel, request, leaseProvider as any, aliceSigner))
      .rejects.toThrow(/does not match the channel's agreed address/);
  });

  it('rejects a settlement request for a different sequence', async () => {
    channel.onChainSequence = 5;
    const request = { ...buildSettlementSigningRequest(channel), sequence: 4 };
    await expect(signSettlementRequest(channel, request, leaseProvider as any, aliceSigner))
      .rejects.toThrow(/does not match the channel sequence/);
  });

  it('settlement partialState has STATE(100)=true', async () => {
    const partyAddresses = { alice: ALICE_SETTLEMENT, bob: BOB_SETTLEMENT };
    const { partialState } = await proposeSettlement(channel, leaseProvider as any, { partyAddresses: partyAddresses, signer: aliceSigner });
    const sv100 = partialState.stateVariables?.find(sv => sv.port === 100);
    expect(sv100?.value).toBe(true);
  });

  it('buildDisputePayload: requires latestState to exist', () => {
    expect(() => buildDisputePayload({ ...channel, latestState: null }))
      .toThrow('no signed state');
  });

  it('buildDisputePayload: includes latest sequence and updateTxHex', () => {
    const latestState: SignedChannelState = {
      sequence: 5,
      balances: { alice: 600n, bob: 400n },
      pendingHTLCs: [],
      stateVariables: [],
      transactionHex: 'deadbeef01',
      signatures: {},
      signingIndices: {},
    };
    const payload = buildDisputePayload({ ...channel, latestState });
    expect(payload.latestSequence).toBe(5);
    expect(payload.updateTxHex).toBe('deadbeef01');
    expect(payload.channelId).toBe(channel.channelId);
  });

  it('markChannelClosed: transitions status to closed', () => {
    const closed = markChannelClosed(channel);
    expect(closed.status).toBe('closed');
    expect(closed.stateLog.at(-1)?.event).toBe('settle');
  });

  it('verifyState fails when balances are tampered after signing', async () => {
    // Sign a state update and then mutate the balances in the SignedChannelState.
    // verifyState must reject the tampered state because signatures bind to balances.
    const { verifyState } = await import('../sign');
    const ch = makeTestChannel();

    const { channel: updatedCh, signedState } = await updateState(
      ch,
      { newBalances: { alice: 500n, bob: 500n } },
      leaseProvider as any,
      aliceSigner,
    );

    // The genuine signed state should report valid: false because the mock signer
    // produces fake signatures that do NOT pass wotsVerifyDigest. The important
    // property is that a TAMPERED state must also not pass — and more importantly
    // must produce a different commitment so a real signature would fail.
    // Here we verify that balances are part of the signed commitment by checking
    // that computeStateCommitment produces different values for different balances.
    const { computeStateCommitmentV2 } = await import('../transactions');
    const orig = computeStateCommitmentV2(
      updatedCh,
      signedState.sequence!,
      signedState.balances!,
      signedState.pendingHTLCs ?? [],
    );
    const tampered = computeStateCommitmentV2(
      updatedCh,
      signedState.sequence!,
      { alice: 900n, bob: 100n },  // tampered balances
      signedState.pendingHTLCs ?? [],
    );

    expect(Buffer.from(orig).toString('hex')).not.toBe(Buffer.from(tampered).toString('hex'));
  });

  it('proposeSettlement with chainProvider: mines TxPoW and broadcasts to chain', async () => {
    const partyAddresses = { alice: ALICE_SETTLEMENT, bob: BOB_SETTLEMENT };
    const chainProvider = makeMockChainProvider();

    const { settlementPayload } = await proposeSettlement(
      channel,
      leaseProvider as any,
      { partyAddresses, signer: aliceSigner, chainProvider: chainProvider as any, broadcastProofs: MOCK_BROADCAST_PROOFS },
    );

    // broadcastTxPoW must be called exactly once with the full TxPoW hex
    expect(chainProvider.broadcastTxPoW).toHaveBeenCalledTimes(1);
    const broadcastArg = (chainProvider.broadcastTxPoW as jest.Mock).mock.calls[0][0];
    expect(typeof broadcastArg).toBe('string');
    expect(broadcastArg.length).toBeGreaterThan(0);

    // txpowId must be populated in the settlement payload
    expect(settlementPayload.txpowId).toBeDefined();
    expect(typeof settlementPayload.txpowId).toBe('string');
    // Mocked txpowId is 32 bytes of 0xAB → 64-char hex string
    expect(settlementPayload.txpowId).toHaveLength(64);
  });

  it('proposeSettlement with chainProvider fails closed without serialized broadcast proofs', async () => {
    const partyAddresses = { alice: ALICE_SETTLEMENT, bob: BOB_SETTLEMENT };
    const chainProvider = makeMockChainProvider();

    await expect(proposeSettlement(
      channel,
      leaseProvider as any,
      { partyAddresses, signer: aliceSigner, chainProvider: chainProvider as any },
    )).rejects.toThrow('Missing serialized Minima coin proofs');
    expect(chainProvider.broadcastTxPoW).not.toHaveBeenCalled();
  });
});

describe('@totemsdk/omnia — unilateral close lifecycle', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  const UPDATE_COIN = '0x' + 'cc'.repeat(32);

  /** OMN-100: the update coin must carry the signed state's sequence/commitment. */
  const makeUnilateralProvider = (
    fundingAddress: string,
    state?: { sequence: number; stateVariables: Array<{ port: number; value: unknown }> },
    opts: { amount?: bigint; tokenId?: string } = {},
  ) => {
    const commitment = state?.stateVariables.find(sv => sv.port === 102);
    const atoms = opts.amount ?? 1000n;
    const tokenId = opts.tokenId ?? '0x00';
    return {
      ...makeMockChainProvider(),
      getTip: jest.fn(async () => ({ block: 100, hash: '0x64' })),
      // A real update body carries the eltoo floating placeholder for its spent
      // input and no concrete output coin ids, so lineage must be matched on the
      // output's terms and on the predecessor actually being spent.
      getTransaction: jest.fn(async (txpowid: string) => ({
        txpowid,
        inputs: [{ coinId: '0x01' }],
        outputs: [{
          coinId: UPDATE_COIN,
          address: fundingAddress,
          // `txpow` reports output amounts as decimal MINIMA text.
          amount: atomsToAmount(atoms),
          tokenId,
        }],
      })),
      // Coin listing is the fallback when a node omits output coin ids.
      getCoins: jest.fn(async () => []),
      getCoin: jest.fn(async (id: string) => {
        if (id.toLowerCase() !== UPDATE_COIN.toLowerCase()) {
          // The channel's live coin: spent by the recorded update transaction.
          return {
            coinId: id,
            address: fundingAddress,
            amount: atomsToAmount(atoms),
            tokenid: tokenId,
            spent: true,
            created: '99',
            state: [],
          };
        }
        return {
          coinId: id,
          address: fundingAddress,
          // Node amounts are decimal MINIMA text; 1000 atoms is 1e-15 MINIMA.
          amount: atomsToAmount(atoms),
          tokenid: tokenId,
          spent: false,
          created: '100',
          state: [
            { port: 101, value: String(state?.sequence ?? 1) },
            { port: 102, value: commitment ? String(commitment.value) : '0x' + '00'.repeat(32) },
          ],
        };
      }),
    };
  };

  it('broadcasts latest signed update and records contest deadline', async () => {
    const { channel: updatedChannel, signedState } = await makeCompleteSignedState(
      makeTestChannel(),
      { alice: 500n, bob: 500n },
    );
    const chainProvider = makeUnilateralProvider(updatedChannel.fundingAddress, signedState);
    const result = await startUnilateralClose(
      { ...updatedChannel, latestState: signedState },
      chainProvider as any,
      MOCK_BROADCAST_PROOFS,
    );

    expect(result.channel.status).toBe('closing_unilateral');
    expect(result.contestStartBlock).toBe(100);
    expect(result.contestDeadlineBlock).toBe(100 + ELTOO_CONTEST_DELAY_BLOCKS);
    expect(result.channel.unilateralClose?.updateTxHex).toBe(signedState.closePackage!.update.txHex);
    expect(result.disputePayload.latestSequence).toBe(signedState.sequence);
    expect(chainProvider.broadcastTxPoW).toHaveBeenCalledTimes(1);
  });

  it('rejects unilateral start without serialized broadcast proofs', async () => {
    const { channel: updatedChannel, signedState } = await makeCompleteSignedState(
      makeTestChannel(),
      { alice: 500n, bob: 500n },
    );
    const chainProvider = makeUnilateralProvider(updatedChannel.fundingAddress, signedState);

    await expect(startUnilateralClose(
      { ...updatedChannel, latestState: signedState },
      chainProvider as any,
    )).rejects.toThrow('Missing serialized Minima coin proofs');
    expect(chainProvider.broadcastTxPoW).not.toHaveBeenCalled();
  });

  it('rejects unilateral finalize before contest delay and broadcasts settlement after deadline', async () => {
    const { channel: updatedChannel, signedState } = await makeCompleteSignedState(
      makeTestChannel(),
      { alice: 500n, bob: 500n },
    );
    const chainProvider = makeUnilateralProvider(updatedChannel.fundingAddress, signedState);
    const started = await startUnilateralClose(
      { ...updatedChannel, latestState: signedState },
      chainProvider as any,
      MOCK_BROADCAST_PROOFS,
    );

    // The update output coin must be recorded from the chain before finalising.
    // One block later, the coin created at 100 has one confirmation.
    chainProvider.getTip.mockResolvedValueOnce({ block: 101, hash: '0x65' });
    const recorded = await recordUnilateralUpdateCoin(started.channel, UPDATE_COIN, chainProvider as any);
    expect(recorded.unilateralClose?.contestStartBlock).toBe(100);
    expect(recorded.unilateralClose?.contestDeadlineBlock).toBe(started.contestDeadlineBlock);

    chainProvider.getTip.mockResolvedValueOnce({ block: started.contestDeadlineBlock - 1, hash: '0xearly' });
    await expect(finalizeUnilateralClose(recorded, chainProvider as any)).rejects.toThrow('Contest delay not elapsed');

    chainProvider.getTip.mockResolvedValueOnce({ block: started.contestDeadlineBlock, hash: '0xready' });
    const finalized = await finalizeUnilateralClose(recorded, chainProvider as any, MOCK_BROADCAST_PROOFS);

    // OMN-101: a broadcast is not a closure.
    expect(finalized.channel.status).toBe('closing_unilateral');
    expect(finalized.channel.unilateralClose?.status).toBe('settlement_broadcast');
    expect(finalized.channel.unilateralClose?.settlementTxpowId).toBeTruthy();
    expect(finalized.settlementPayload.sequence).toBe(signedState.sequence);
    expect(finalized.settlementPayload.settlementTxHex).toBe(signedState.closePackage!.settlement.txHex);
    expect(chainProvider.broadcastTxPoW).toHaveBeenCalledTimes(2);

    chainProvider.getTip.mockResolvedValueOnce({ block: started.contestDeadlineBlock + 1, hash: '0xconf' });
    chainProvider.getTransaction.mockResolvedValueOnce({
      txpowid: '0xsettle',
      block: 100,
      inputs: [{ coinId: UPDATE_COIN }],
      outputs: settlementChainOutputs(signedState),
    });
    const confirmed = await confirmUnilateralSettlement(finalized.channel, chainProvider as any, 1);
    expect(confirmed.status).toBe('closed');
    expect(confirmed.unilateralClose?.status).toBe('settlement_confirmed');
  });

  it('records a token-scale update coin using its raw atom amount (OMN-138)', async () => {
    const tokenId = '0x' + '77'.repeat(32);
    const tokenChannel = makeTestChannel({
      tokenId,
      tokenScale: 2,
      totalValue: 10_000n,
      balances: { alice: 6_000n, bob: 4_000n },
    });
    const { channel: updatedChannel, signedState } = await makeCompleteSignedState(
      tokenChannel,
      { alice: 6_000n, bob: 4_000n },
    );
    const chainProvider = makeUnilateralProvider(
      updatedChannel.fundingAddress,
      signedState,
      { amount: 100n, tokenId },
    );
    const started = await startUnilateralClose(
      { ...updatedChannel, latestState: signedState },
      chainProvider as any,
      MOCK_BROADCAST_PROOFS,
    );

    chainProvider.getTip.mockResolvedValueOnce({ block: 101, hash: '0x65' });
    const recorded = await recordUnilateralUpdateCoin(started.channel, UPDATE_COIN, chainProvider as any);
    expect(recorded.unilateralClose?.updateCoinId).toBe(UPDATE_COIN);
  });

  it('rejects an update coin that does not carry the signed state sequence (OMN-100)', async () => {
    const { channel: updatedChannel, signedState } = await makeCompleteSignedState(
      makeTestChannel(),
      { alice: 500n, bob: 500n },
    );
    const stale = { ...signedState, sequence: signedState.sequence + 5 };
    const chainProvider = makeUnilateralProvider(updatedChannel.fundingAddress, stale);
    const started = await startUnilateralClose(
      { ...updatedChannel, latestState: signedState },
      chainProvider as any,
      MOCK_BROADCAST_PROOFS,
    );

    chainProvider.getTip.mockResolvedValueOnce({ block: 101, hash: '0x65' });
    await expect(recordUnilateralUpdateCoin(started.channel, UPDATE_COIN, chainProvider as any))
      .rejects.toThrow(/carries sequence/);
  });

  it('rejects an update coin whose commitment differs from the signed state (OMN-100)', async () => {
    const { channel: updatedChannel, signedState } = await makeCompleteSignedState(
      makeTestChannel(),
      { alice: 500n, bob: 500n },
    );
    const wrong = {
      ...signedState,
      stateVariables: signedState.stateVariables.map((sv) =>
        sv.port === 102 ? { ...sv, value: '0x' + '99'.repeat(32) } : sv),
    };
    const chainProvider = makeUnilateralProvider(updatedChannel.fundingAddress, wrong);
    const started = await startUnilateralClose(
      { ...updatedChannel, latestState: signedState },
      chainProvider as any,
      MOCK_BROADCAST_PROOFS,
    );

    chainProvider.getTip.mockResolvedValueOnce({ block: 101, hash: '0x65' });
    await expect(recordUnilateralUpdateCoin(started.channel, UPDATE_COIN, chainProvider as any))
      .rejects.toThrow(/commitment does not match the signed state/);
  });

  it('does not report a channel closed when the settlement is not on chain (OMN-101)', async () => {
    const { channel: updatedChannel, signedState } = await makeCompleteSignedState(
      makeTestChannel(),
      { alice: 500n, bob: 500n },
    );
    const chainProvider = makeUnilateralProvider(updatedChannel.fundingAddress, signedState);
    const started = await startUnilateralClose(
      { ...updatedChannel, latestState: signedState },
      chainProvider as any,
      MOCK_BROADCAST_PROOFS,
    );
    chainProvider.getTip.mockResolvedValueOnce({ block: 101, hash: '0x65' });
    const recorded = await recordUnilateralUpdateCoin(started.channel, UPDATE_COIN, chainProvider as any);
    // The settlement transaction is not visible to the confirmation step.
    chainProvider.getTransaction.mockResolvedValue(null);
    chainProvider.getTip.mockResolvedValueOnce({ block: started.contestDeadlineBlock, hash: '0xready' });
    const broadcast = await finalizeUnilateralClose(recorded, chainProvider as any, MOCK_BROADCAST_PROOFS);

    await expect(confirmUnilateralSettlement(broadcast.channel, chainProvider as any, 1))
      .rejects.toThrow(/not visible on chain/);
    expect(broadcast.channel.status).toBe('closing_unilateral');
  });

  it('rejects a settlement that does not spend the update coin or is in the tip block (OMN-140)', async () => {
    const { channel: updatedChannel, signedState } = await makeCompleteSignedState(
      makeTestChannel(),
      { alice: 500n, bob: 500n },
    );
    const chainProvider = makeUnilateralProvider(updatedChannel.fundingAddress, signedState);
    const started = await startUnilateralClose(
      { ...updatedChannel, latestState: signedState },
      chainProvider as any,
      MOCK_BROADCAST_PROOFS,
    );
    chainProvider.getTip.mockResolvedValueOnce({ block: 101, hash: '0x65' });
    const recorded = await recordUnilateralUpdateCoin(started.channel, UPDATE_COIN, chainProvider as any);
    chainProvider.getTip.mockResolvedValueOnce({ block: started.contestDeadlineBlock, hash: '0xready' });
    const broadcast = await finalizeUnilateralClose(recorded, chainProvider as any, MOCK_BROADCAST_PROOFS);
    const outputs = settlementChainOutputs(signedState);

    chainProvider.getTip.mockResolvedValue({ block: started.contestDeadlineBlock + 1, hash: '0xconf' });
    chainProvider.getTransaction.mockResolvedValue({
      txpowid: '0xsettle', block: 100, inputs: [{ coinId: '0xother' }], outputs,
    });
    await expect(confirmUnilateralSettlement(broadcast.channel, chainProvider as any, 1))
      .rejects.toThrow(/does not spend update coin/);

    chainProvider.getTransaction.mockResolvedValue({
      txpowid: '0xsettle', block: started.contestDeadlineBlock + 1, inputs: [{ coinId: UPDATE_COIN }], outputs,
    });
    await expect(confirmUnilateralSettlement(broadcast.channel, chainProvider as any, 1))
      .rejects.toThrow(/0 confirmation/);

    chainProvider.getTransaction.mockResolvedValue({
      txpowid: '0xsettle', block: started.contestDeadlineBlock, inputs: [{ coinId: UPDATE_COIN }], outputs,
    });
    const closed = await confirmUnilateralSettlement(broadcast.channel, chainProvider as any, 1);
    expect(closed.status).toBe('closed');
  });

  it('rejects a confirmed settlement whose outputs are not the signed settlement (R2-SET-4)', async () => {
    const { channel: updatedChannel, signedState } = await makeCompleteSignedState(
      makeTestChannel(),
      { alice: 500n, bob: 500n },
    );
    const chainProvider = makeUnilateralProvider(updatedChannel.fundingAddress, signedState);
    const started = await startUnilateralClose(
      { ...updatedChannel, latestState: signedState },
      chainProvider as any,
      MOCK_BROADCAST_PROOFS,
    );
    chainProvider.getTip.mockResolvedValueOnce({ block: 101, hash: '0x65' });
    const recorded = await recordUnilateralUpdateCoin(started.channel, UPDATE_COIN, chainProvider as any);
    chainProvider.getTip.mockResolvedValueOnce({ block: started.contestDeadlineBlock, hash: '0xready' });
    const broadcast = await finalizeUnilateralClose(recorded, chainProvider as any, MOCK_BROADCAST_PROOFS);

    // Correct input, wrong payee: every output goes to one address. The old
    // confirmation only checked the input and would have marked this closed.
    const signed = signedState.closePackage!.settlement.txHex;
    const total = deserializeTxDraft(signed).outputs.reduce((sum, output) => sum + output.amount, 0n);
    chainProvider.getTip.mockResolvedValue({ block: started.contestDeadlineBlock + 2, hash: '0xconf' });
    chainProvider.getTransaction.mockResolvedValue({
      txpowid: '0xsettle',
      block: started.contestDeadlineBlock,
      inputs: [{ coinId: UPDATE_COIN }],
      outputs: [{ address: '0x' + 'ee'.repeat(32), amount: atomsToAmount(total), tokenId: '0x00' }],
    });

    await expect(confirmUnilateralSettlement(broadcast.channel, chainProvider as any, 1))
      .rejects.toThrow(/does not match the signed settlement/);
  });

  it('rejects an update coin whose transaction does not spend the channel coin (OMN-100)', async () => {
    const { channel: updatedChannel, signedState } = await makeCompleteSignedState(
      makeTestChannel(),
      { alice: 500n, bob: 500n },
    );
    const chainProvider = makeUnilateralProvider(updatedChannel.fundingAddress, signedState);
    // A body that does produce the successor, but names a different concrete
    // input: the output check passes, so the predecessor check is what fires.
    chainProvider.getTransaction.mockResolvedValueOnce({
      txpowid: '0xother',
      block: 99,
      inputs: [{ coinId: '0x' + 'de'.repeat(32) }],
      outputs: [{
        coinId: UPDATE_COIN,
        address: updatedChannel.fundingAddress,
        amount: atomsToAmount(1000n),
        tokenId: '0x00',
      }],
    });
    const started = await startUnilateralClose(
      { ...updatedChannel, latestState: signedState },
      chainProvider as any,
      MOCK_BROADCAST_PROOFS,
    );

    chainProvider.getTip.mockResolvedValueOnce({ block: 101, hash: '0x65' });
    await expect(recordUnilateralUpdateCoin(started.channel, UPDATE_COIN, chainProvider as any))
      .rejects.toThrow(/not produced by a transaction spending the channel coin/);
  });

  // OMN-166 (round 2): lineage is attested by the chain, not by the coin ids in
  // the draft body. Update/settlement drafts serialise the floating
  // `COINID_ELTOO` placeholder (0x01) for the spent input and no concrete output
  // coin ids, so comparing body ids against real coin ids could never pass — and
  // the guard was skipped entirely when the provider had no `getTransaction`.
  describe('OMN-166 lineage matching against what the SDK emits', () => {
    const startClosing = async (
      chainProvider: ReturnType<typeof makeUnilateralProvider>,
      state: SignedChannelState,
      channel: OmniaChannel,
    ) => startUnilateralClose(
      { ...channel, latestState: state },
      chainProvider as any,
      MOCK_BROADCAST_PROOFS,
    );

    const signedChannel = async () => {
      const { channel, signedState } = await makeCompleteSignedState(
        makeTestChannel(),
        { alice: 500n, bob: 500n },
      );
      return { channel, signedState };
    };

    it('accepts a real body: decimal MINIMA amounts, placeholder input, no output coin ids', async () => {
      const { channel, signedState } = await signedChannel();
      const chainProvider = makeUnilateralProvider(channel.fundingAddress, signedState);
      chainProvider.getTransaction.mockResolvedValueOnce({
        txpowid: '0xupdate',
        inputs: [{ coinId: COINID_ELTOO }],
        outputs: [{
          address: channel.fundingAddress,
          amount: atomsToAmount(1000n),
          tokenId: '0x00',
        }],
      });
      const started = await startClosing(chainProvider, signedState, channel);

      chainProvider.getTip.mockResolvedValueOnce({ block: 101, hash: '0x65' });
      const recorded = await recordUnilateralUpdateCoin(started.channel, UPDATE_COIN, chainProvider as any);

      expect(recorded.unilateralClose?.updateCoinId).toBe(UPDATE_COIN);
    });

    it('rejects when no output pays the channel script for the channel total', async () => {
      const { channel, signedState } = await signedChannel();
      const chainProvider = makeUnilateralProvider(channel.fundingAddress, signedState);
      chainProvider.getTransaction.mockResolvedValueOnce({
        txpowid: '0xupdate',
        inputs: [{ coinId: COINID_ELTOO }],
        outputs: [{
          // Right address, wrong amount: a decoy must not satisfy lineage.
          address: channel.fundingAddress,
          amount: atomsToAmount(999n),
          tokenId: '0x00',
        }],
      });
      const started = await startClosing(chainProvider, signedState, channel);

      chainProvider.getTip.mockResolvedValueOnce({ block: 101, hash: '0x65' });
      await expect(recordUnilateralUpdateCoin(started.channel, UPDATE_COIN, chainProvider as any))
        .rejects.toThrow(/has 0 outputs paying the channel script/);
    });

    it('rejects when more than one output matches the channel terms', async () => {
      const { channel, signedState } = await signedChannel();
      const chainProvider = makeUnilateralProvider(channel.fundingAddress, signedState);
      const output = {
        address: channel.fundingAddress,
        amount: atomsToAmount(1000n),
        tokenId: '0x00',
      };
      chainProvider.getTransaction.mockResolvedValueOnce({
        txpowid: '0xupdate',
        inputs: [{ coinId: COINID_ELTOO }],
        outputs: [output, { ...output }],
      });
      const started = await startClosing(chainProvider, signedState, channel);

      chainProvider.getTip.mockResolvedValueOnce({ block: 101, hash: '0x65' });
      await expect(recordUnilateralUpdateCoin(started.channel, UPDATE_COIN, chainProvider as any))
        .rejects.toThrow(/has 2 outputs paying the channel script/);
    });

    it('rejects when the matched output names a different coin than the one recorded', async () => {
      const { channel, signedState } = await signedChannel();
      const chainProvider = makeUnilateralProvider(channel.fundingAddress, signedState);
      chainProvider.getTransaction.mockResolvedValueOnce({
        txpowid: '0xupdate',
        inputs: [{ coinId: COINID_ELTOO }],
        outputs: [{
          coinId: '0x' + 'dd'.repeat(32),
          address: channel.fundingAddress,
          amount: atomsToAmount(1000n),
          tokenId: '0x00',
        }],
      });
      const started = await startClosing(chainProvider, signedState, channel);

      chainProvider.getTip.mockResolvedValueOnce({ block: 101, hash: '0x65' });
      await expect(recordUnilateralUpdateCoin(started.channel, UPDATE_COIN, chainProvider as any))
        .rejects.toThrow(/is not the channel output of transaction/);
    });

    it('rejects when the predecessor coin is still unspent', async () => {
      const { channel, signedState } = await signedChannel();
      const chainProvider = makeUnilateralProvider(channel.fundingAddress, signedState);
      const baseGetCoin = chainProvider.getCoin.getMockImplementation()!;
      chainProvider.getCoin.mockImplementation(async (id: string) => {
        const view = await baseGetCoin(id);
        if (id.toLowerCase() === UPDATE_COIN.toLowerCase()) return view;
        // The update transaction claims to spend it, but the chain disagrees.
        return { ...view, spent: false };
      });
      const started = await startClosing(chainProvider, signedState, channel);

      chainProvider.getTip.mockResolvedValueOnce({ block: 101, hash: '0x65' });
      await expect(recordUnilateralUpdateCoin(started.channel, UPDATE_COIN, chainProvider as any))
        .rejects.toThrow(/is still unspent/);
    });

    it('rejects when the predecessor coin is not visible', async () => {
      const { channel, signedState } = await signedChannel();
      const chainProvider = makeUnilateralProvider(channel.fundingAddress, signedState);
      const baseGetCoin = chainProvider.getCoin.getMockImplementation()!;
      chainProvider.getCoin.mockImplementation(async (id: string) => {
        if (id.toLowerCase() === UPDATE_COIN.toLowerCase()) return baseGetCoin(id);
        return null;
      });
      const started = await startClosing(chainProvider, signedState, channel);

      chainProvider.getTip.mockResolvedValueOnce({ block: 101, hash: '0x65' });
      await expect(recordUnilateralUpdateCoin(started.channel, UPDATE_COIN, chainProvider as any))
        .rejects.toThrow(/predecessor coin .* is not visible/);
    });

    it('fails closed when the provider cannot look up transactions', async () => {
      const { channel, signedState } = await signedChannel();
      const chainProvider = makeUnilateralProvider(channel.fundingAddress, signedState);
      const started = await startClosing(chainProvider, signedState, channel);
      const { getTransaction: _omitted, ...withoutTransaction } = chainProvider as any;

      chainProvider.getTip.mockResolvedValueOnce({ block: 101, hash: '0x65' });
      await expect(recordUnilateralUpdateCoin(started.channel, UPDATE_COIN, withoutTransaction))
        .rejects.toThrow(/cannot look up transactions/);
    });
  });

  // Exit path 3/5: `closing_unilateral` used to be terminal because nothing in
  // the host ever called record/finalize/confirm. `advanceUnilateralClose` takes
  // exactly one legal step per call so a watcher can drive the close.
  describe('exit path 3/5 — advancing a unilateral close', () => {
    const startClosing = async () => {
      const { channel, signedState } = await makeCompleteSignedState(
        makeTestChannel(),
        { alice: 500n, bob: 500n },
      );
      const chainProvider = makeUnilateralProvider(channel.fundingAddress, signedState);
      const started = await startUnilateralClose(
        { ...channel, latestState: signedState },
        chainProvider as any,
        MOCK_BROADCAST_PROOFS,
      );
      return { chainProvider, started, signedState };
    };

    const recordStep = async () => {
      const { chainProvider, started, signedState } = await startClosing();
      chainProvider.getTip.mockResolvedValueOnce({ block: 101, hash: '0x65' });
      const recorded = await advanceUnilateralClose(started.channel, chainProvider as any);
      return { chainProvider, recorded, signedState };
    };

    it('records the update coin when the body names it', async () => {
      const { recorded } = await recordStep();
      expect(recorded.step).toBe('record');
      expect(recorded.channel.unilateralClose?.updateCoinId).toBe(UPDATE_COIN);
    });

    it('finds the update coin when the node omits output coin ids', async () => {
      const { channel, signedState } = await makeCompleteSignedState(
        makeTestChannel(),
        { alice: 500n, bob: 500n },
      );
      const chainProvider = makeUnilateralProvider(channel.fundingAddress, signedState);
      const commitment = signedState.stateVariables.find(sv => sv.port === 102)!;
      chainProvider.getTransaction.mockResolvedValueOnce({
        txpowid: '0xupdate',
        inputs: [{ coinId: COINID_ELTOO }],
        outputs: [{
          address: channel.fundingAddress,
          amount: atomsToAmount(1000n),
          tokenId: '0x00',
        }],
      });
      chainProvider.getCoins.mockResolvedValueOnce([{
        coinid: UPDATE_COIN,
        address: channel.fundingAddress,
        amount: atomsToAmount(1000n),
        tokenid: '0x00',
        spent: false,
        created: '100',
        state: [
          { port: 101, value: String(signedState.sequence) },
          { port: 102, value: String(commitment.value) },
        ],
      }] as any);
      const started = await startUnilateralClose(
        { ...channel, latestState: signedState },
        chainProvider as any,
        MOCK_BROADCAST_PROOFS,
      );

      chainProvider.getTip.mockResolvedValueOnce({ block: 101, hash: '0x65' });
      const recorded = await advanceUnilateralClose(started.channel, chainProvider as any);

      expect(recorded.step).toBe('record');
      expect(recorded.channel.unilateralClose?.updateCoinId).toBe(UPDATE_COIN);
    });

    it('does nothing while the update is not visible, or the window is open', async () => {
      const { chainProvider, started } = await startClosing();
      // The update has not been mined: neither the body nor a coin resolves it.
      chainProvider.getTransaction.mockResolvedValueOnce(null);
      const pendingUpdate = await advanceUnilateralClose(started.channel, chainProvider as any);
      expect(pendingUpdate.step).toBe('none');

      const { chainProvider: p2, recorded } = await recordStep();
      const proofs = jest.fn(async () => MOCK_BROADCAST_PROOFS);
      p2.getTip.mockResolvedValueOnce({
        block: recorded.channel.unilateralClose!.contestDeadlineBlock - 1,
        hash: '0xearly',
      });
      const pendingWindow = await advanceUnilateralClose(recorded.channel, p2 as any, {
        broadcastProofs: proofs,
      });
      expect(pendingWindow.step).toBe('none');
      // The witness material is not exported until finalisation is actually due.
      expect(proofs).not.toHaveBeenCalled();
    });

    it('finalizes after the contest window and confirms once the settlement is mined', async () => {
      const { chainProvider, recorded, signedState } = await recordStep();
      const deadline = recorded.channel.unilateralClose!.contestDeadlineBlock;

      chainProvider.getTip.mockResolvedValue({ block: deadline, hash: '0xready' });
      const finalized = await advanceUnilateralClose(recorded.channel, chainProvider as any, {
        broadcastProofs: MOCK_BROADCAST_PROOFS,
      });
      expect(finalized.step).toBe('finalize');
      expect(finalized.channel.status).toBe('closing_unilateral');
      expect(finalized.channel.unilateralClose?.status).toBe('settlement_broadcast');

      // Broadcast is not a closure: nothing happens until the chain shows it.
      chainProvider.getTransaction.mockResolvedValueOnce(null);
      const unseen = await advanceUnilateralClose(finalized.channel, chainProvider as any);
      expect(unseen.step).toBe('none');

      // Persistent: the step probes the body, then `confirmUnilateralSettlement`
      // reads it again to prove the settlement spends the update coin.
      chainProvider.getTransaction.mockResolvedValue({
        txpowid: '0xsettle',
        block: deadline,
        inputs: [{ coinId: UPDATE_COIN }],
        outputs: settlementChainOutputs(signedState),
      });
      chainProvider.getTip.mockResolvedValue({ block: deadline + 1, hash: '0xconf' });
      const confirmed = await advanceUnilateralClose(finalized.channel, chainProvider as any);

      expect(confirmed.step).toBe('confirm');
      expect(confirmed.channel.status).toBe('closed');
      expect(confirmed.channel.unilateralClose?.status).toBe('settlement_confirmed');
    });

    it('leaves a channel that is not closing alone', async () => {
      const channel = makeTestChannel();
      const chainProvider = makeUnilateralProvider(channel.fundingAddress);
      const result = await advanceUnilateralClose(channel, chainProvider as any);
      expect(result.step).toBe('none');
      expect(result.channel).toBe(channel);
    });
  });

  it('replaces stale unilateral state with a newer signed state during dispute', async () => {
    const first = await makeCompleteSignedState(makeTestChannel(), { alice: 500n, bob: 500n });
    const chainProvider = makeUnilateralProvider(first.channel.fundingAddress, first.signedState);
    const started = await startUnilateralClose(
      { ...first.channel, latestState: first.signedState },
      chainProvider as any,
      MOCK_BROADCAST_PROOFS,
    );
    const secondBase = {
      ...started.channel,
      status: 'active' as const,
      currentSequence: 1,
      latestState: first.signedState,
      balances: first.signedState.balances,
    };
    const second = await makeCompleteSignedState(secondBase, { alice: 450n, bob: 550n }, 10);

    const replaced = await replaceUnilateralCloseState(
      started.channel,
      second.signedState,
      chainProvider as any,
      MOCK_BROADCAST_PROOFS,
    );

    expect(replaced.status).toBe('disputing');
    expect(replaced.unilateralClose?.sequence).toBe(2);
    expect(replaced.unilateralClose?.updateTxHex).toBe(second.signedState.closePackage!.update.txHex);
    expect(replaced.unilateralClose?.settlementTxHex).toBe(second.signedState.closePackage!.settlement.txHex);
    // The replacement update is rebroadcast (start + replace) and gets a fresh window.
    expect(chainProvider.broadcastTxPoW).toHaveBeenCalledTimes(2);
    expect(replaced.unilateralClose?.contestDeadlineBlock).toBe(100 + ELTOO_CONTEST_DELAY_BLOCKS);
    // The previous update's coin no longer applies; record the new one before finalising.
    expect(replaced.unilateralClose?.updateCoinId).toBeUndefined();
  });
});

describe('@totemsdk/omnia — KISSVM validation', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  it('validates a complete update state with real txDigest context', async () => {
    const initial = makeTestChannel();
    const { channel, signedState } = await makeCompleteSignedState(initial, { alice: 500n, bob: 500n });
    const { verifyState } = await import('../sign');

    const result = await verifyState(initial, signedState, { kissvm: { block: 1, previousCreatedBlock: 0 } });
    expect(result.errors).not.toEqual(expect.arrayContaining([expect.stringContaining('kissvm pre-validation failed')]));
    expect(validateChannelStateWithKissvm(initial, signedState, { block: 1, previousCreatedBlock: 0 })).toEqual({ valid: true });
    expect(channel.latestState?.sequence).toBe(1);
  });

  it('converts KISSVM limit errors into validation failures', () => {
    const channel = makeTestChannel({ fundingScript: 'RETURN 1 LSHIFT 257' });
    const updateDraft = buildUpdateTx(channel, 1, { alice: 500n, bob: 500n }, []);
    const state: SignedChannelState = {
      sequence: 1,
      balances: { alice: 500n, bob: 500n },
      pendingHTLCs: [],
      stateVariables: updateDraft.stateVariables,
      transactionHex: serializeTxDraft(updateDraft),
      signatures: { alice: new Uint8Array(1088), bob: new Uint8Array(1088) },
      signingIndices: { alice: { addressIndex: 0, l1: 0, l2: 0 }, bob: { addressIndex: 0, l1: 0, l2: 1 } },
    };

    const result = validateChannelStateWithKissvm(channel, state, { block: 1 });
    expect(result.valid).toBe(false);
    expect(result.error).toContain('kissvm limit');
  });

  it('validates CounterProgram state arithmetic with KISSVM', async () => {
    const initial = makeTestChannel({
      programId: COUNTER_PROGRAM_ID,
      programVersion: 1,
      fundingScript: CounterProgram.buildScript([alice, bob]),
      latestState: {
        sequence: 0,
        balances: { alice: 600n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [programNumberState(COUNTER_STATE_PORT, 10n)],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
    });
    const { signedState } = await incrementCounter(
      initial,
      5n,
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    );
    const state = {
      ...signedState,
      signatures: { alice: new Uint8Array(1088), bob: new Uint8Array(1088) },
      signingIndices: {
        alice: { addressIndex: 0, l1: 1, l2: 0 },
        bob: { addressIndex: 0, l1: 1, l2: 1 },
      },
    } as SignedChannelState;

    expect(validateChannelStateWithKissvm(initial, state, { block: 1 })).toEqual({ valid: true });
  });

  it('rejects tampered CounterProgram STATE(120) with KISSVM', async () => {
    const initial = makeTestChannel({
      programId: COUNTER_PROGRAM_ID,
      programVersion: 1,
      fundingScript: CounterProgram.buildScript([alice, bob]),
      latestState: {
        sequence: 0,
        balances: { alice: 600n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [programNumberState(COUNTER_STATE_PORT, 10n)],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
    });
    const { signedState } = await incrementCounter(
      initial,
      5n,
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    );
    const state = {
      ...signedState,
      stateVariables: signedState.stateVariables!.map(v => v.port === COUNTER_STATE_PORT
        ? { ...v, value: 16n }
        : v),
      signatures: { alice: new Uint8Array(1088), bob: new Uint8Array(1088) },
      signingIndices: {
        alice: { addressIndex: 0, l1: 1, l2: 0 },
        bob: { addressIndex: 0, l1: 1, l2: 1 },
      },
    } as SignedChannelState;
    state.transactionHex = serializeTxDraft({
      ...deserializeTxDraft(state.transactionHex),
      stateVariables: state.stateVariables,
    });

    const result = validateChannelStateWithKissvm(initial, state, { block: 1 });
    expect(result.valid).toBe(false);
    expect(result.error).toContain('ASSERT failed');
  });

  it('validates MeterProgram arithmetic with KISSVM', async () => {
    const initial = makeTestChannel({
      programId: METER_PROGRAM_ID,
      programVersion: 1,
      fundingScript: MeterProgram.buildScript([alice, bob]),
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
      },
    });
    const { signedState } = await recordMeterReading(
      initial,
      110n,
      2n,
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    );
    const state = {
      ...signedState,
      signatures: { alice: new Uint8Array(1088), bob: new Uint8Array(1088) },
      signingIndices: {
        alice: { addressIndex: 0, l1: 1, l2: 0 },
        bob: { addressIndex: 0, l1: 1, l2: 1 },
      },
    } as SignedChannelState;

    expect(validateChannelStateWithKissvm(initial, state, { block: 1 })).toEqual({ valid: true });
  });

  it('rejects tampered MeterProgram payment with KISSVM', async () => {
    const initial = makeTestChannel({
      programId: METER_PROGRAM_ID,
      programVersion: 1,
      fundingScript: MeterProgram.buildScript([alice, bob]),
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
      },
    });
    const { signedState } = await recordMeterReading(
      initial,
      110n,
      2n,
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    );
    const state = {
      ...signedState,
      stateVariables: signedState.stateVariables!.map(v => v.port === METER_PAYMENT_PORT
        ? { ...v, value: 19n }
        : v),
      signatures: { alice: new Uint8Array(1088), bob: new Uint8Array(1088) },
      signingIndices: {
        alice: { addressIndex: 0, l1: 1, l2: 0 },
        bob: { addressIndex: 0, l1: 1, l2: 1 },
      },
    } as SignedChannelState;
    state.transactionHex = serializeTxDraft({
      ...deserializeTxDraft(state.transactionHex),
      stateVariables: state.stateVariables,
    });

    const result = validateChannelStateWithKissvm(initial, state, { block: 1 });
    expect(result.valid).toBe(false);
    expect(result.error).toContain('ASSERT failed');
  });

  it('validates HTLC claim with the revealed preimage via KISSVM', async () => {
    const preimage = 'secret-totem-preimage';
    const lockHex = bytesToHex(sha3_256(new TextEncoder().encode(preimage)));
    const initial = makeTestChannel({
      programId: HTLC_PROGRAM_ID,
      programVersion: 1,
      fundingScript: HTLCPaymentProgram.buildScript([alice, bob]),
      latestState: {
        sequence: 0,
        balances: { alice: 500n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [
          programHexState(HTLC_HASHLOCK_PORT, `0x${lockHex}`),
          programNumberState(HTLC_LOCKED_AMOUNT_PORT, 100n),
          programNumberState(HTLC_TIMEOUT_BLOCK_PORT, 1000n),
          programBoolState(HTLC_CLAIMED_PORT, false),
          programHexState(HTLC_PREIMAGE_PORT, ''),
        ],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
    });
    const { signedState } = await applyProgramTransition(
      initial,
      { transition: { action: 'claim', inputs: { preimage } }, balances: { alice: 500n, bob: 500n } },
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    );
    const state = {
      ...signedState,
      signatures: { alice: new Uint8Array(1088), bob: new Uint8Array(1088) },
      signingIndices: {
        alice: { addressIndex: 0, l1: 1, l2: 0 },
        bob: { addressIndex: 0, l1: 1, l2: 1 },
      },
    } as SignedChannelState;

    expect(validateChannelStateWithKissvm(initial, state, { block: 1 })).toEqual({ valid: true });
  });

  it('rejects HTLC claim with a wrong preimage via KISSVM', async () => {
    const preimage = 'secret-totem-preimage';
    const lockHex = bytesToHex(sha3_256(new TextEncoder().encode(preimage)));
    const initial = makeTestChannel({
      programId: HTLC_PROGRAM_ID,
      programVersion: 1,
      fundingScript: HTLCPaymentProgram.buildScript([alice, bob]),
      latestState: {
        sequence: 0,
        balances: { alice: 500n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [
          programHexState(HTLC_HASHLOCK_PORT, `0x${lockHex}`),
          programNumberState(HTLC_LOCKED_AMOUNT_PORT, 100n),
          programNumberState(HTLC_TIMEOUT_BLOCK_PORT, 1000n),
          programBoolState(HTLC_CLAIMED_PORT, false),
          programHexState(HTLC_PREIMAGE_PORT, ''),
        ],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
    });
    // A tampered claimed state: claimed=true and lock released, but the stored
    // preimage does not hash to the hashlock and the timeout block is far away.
    const wrongPreimageHex = bytesToHex(new TextEncoder().encode('wrong-preimage'));
    const draft = buildUpdateTx(initial, 1, { alice: 500n, bob: 500n }, [], [
      programHexState(HTLC_HASHLOCK_PORT, `0x${lockHex}`),
      programNumberState(HTLC_LOCKED_AMOUNT_PORT, 0n),
      programNumberState(HTLC_TIMEOUT_BLOCK_PORT, 1000n),
      programBoolState(HTLC_CLAIMED_PORT, true),
      programHexState(HTLC_PREIMAGE_PORT, `0x${wrongPreimageHex}`),
    ]);
    const state: SignedChannelState = {
      sequence: 1,
      balances: { alice: 500n, bob: 500n },
      pendingHTLCs: [],
      stateVariables: draft.stateVariables,
      transactionHex: serializeTxDraft(draft),
      signatures: { alice: new Uint8Array(1088), bob: new Uint8Array(1088) },
      signingIndices: {
        alice: { addressIndex: 0, l1: 1, l2: 0 },
        bob: { addressIndex: 0, l1: 1, l2: 1 },
      },
    };

    const result = validateChannelStateWithKissvm(initial, state, { block: 1 });
    expect(result.valid).toBe(false);
  });

  it('validates HTLC timeout after the timeout block via KISSVM', async () => {
    const initial = makeTestChannel({
      programId: HTLC_PROGRAM_ID,
      programVersion: 1,
      fundingScript: HTLCPaymentProgram.buildScript([alice, bob]),
      latestState: {
        sequence: 0,
        balances: { alice: 500n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [
          programHexState(HTLC_HASHLOCK_PORT, '0x' + 'ab'.repeat(32)),
          programNumberState(HTLC_LOCKED_AMOUNT_PORT, 100n),
          programNumberState(HTLC_TIMEOUT_BLOCK_PORT, 1000n),
          programBoolState(HTLC_CLAIMED_PORT, false),
          programHexState(HTLC_PREIMAGE_PORT, ''),
        ],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
    });
    const { signedState } = await applyProgramTransition(
      initial,
      { transition: { action: 'timeout', inputs: { currentBlock: '1001' } }, balances: { alice: 600n, bob: 400n } },
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    );
    const state = {
      ...signedState,
      signatures: { alice: new Uint8Array(1088), bob: new Uint8Array(1088) },
      signingIndices: {
        alice: { addressIndex: 0, l1: 1, l2: 0 },
        bob: { addressIndex: 0, l1: 1, l2: 1 },
      },
    } as SignedChannelState;

    expect(validateChannelStateWithKissvm(initial, state, { block: 1001 })).toEqual({ valid: true });
  });

  it('rejects HTLC timeout before the timeout block via KISSVM', async () => {
    const initial = makeTestChannel({
      programId: HTLC_PROGRAM_ID,
      programVersion: 1,
      fundingScript: HTLCPaymentProgram.buildScript([alice, bob]),
      latestState: {
        sequence: 0,
        balances: { alice: 500n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [
          programHexState(HTLC_HASHLOCK_PORT, '0x' + 'ab'.repeat(32)),
          programNumberState(HTLC_LOCKED_AMOUNT_PORT, 100n),
          programNumberState(HTLC_TIMEOUT_BLOCK_PORT, 1000n),
          programBoolState(HTLC_CLAIMED_PORT, false),
          programHexState(HTLC_PREIMAGE_PORT, ''),
        ],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
    });
    // R2-SIGN-5: a timeout before TIMEOUTBLOCK is refused at signing, so sign a
    // state whose transition is valid at block 1000 and present it to the script
    // at block 999 (the KISSVM gate is what is under test).
    const { signedState } = await applyProgramTransition(
      initial,
      { transition: { action: 'timeout', inputs: { currentBlock: '1000' } }, balances: { alice: 600n, bob: 400n } },
      makeMockLeaseProvider() as any,
      makeMockSigner('alice', ALICE_PKD),
    );
    const state = {
      ...signedState,
      signatures: { alice: new Uint8Array(1088), bob: new Uint8Array(1088) },
      signingIndices: {
        alice: { addressIndex: 0, l1: 1, l2: 0 },
        bob: { addressIndex: 0, l1: 1, l2: 1 },
      },
    } as SignedChannelState;

    const result = validateChannelStateWithKissvm(initial, state, { block: 999 });
    expect(result.valid).toBe(false);
  });

  it('validates vault release after the release sequence via KISSVM', async () => {
    const initial = makeTestChannel({
      programId: VAULT_PROGRAM_ID,
      programVersion: 1,
      fundingScript: VaultProgram.buildScript([alice, bob]),
      latestState: {
        sequence: 0,
        balances: { alice: 600n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [
          programNumberState(VAULT_LOCKED_VALUE_PORT, 800n),
          programNumberState(VAULT_RELEASE_SEQUENCE_PORT, 50n),
          programBoolState(VAULT_SWEPT_PORT, false),
        ],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
    });
    const draft = buildUpdateTx(initial, 51, { alice: 600n, bob: 400n }, [], [
      programNumberState(VAULT_LOCKED_VALUE_PORT, 0n),
      programNumberState(VAULT_RELEASE_SEQUENCE_PORT, 50n),
      programBoolState(VAULT_SWEPT_PORT, true),
    ]);
    const state: SignedChannelState = {
      sequence: 51,
      balances: { alice: 600n, bob: 400n },
      pendingHTLCs: [],
      stateVariables: draft.stateVariables,
      transactionHex: serializeTxDraft(draft),
      signatures: { alice: new Uint8Array(1088), bob: new Uint8Array(1088) },
      signingIndices: {
        alice: { addressIndex: 0, l1: 1, l2: 0 },
        bob: { addressIndex: 0, l1: 1, l2: 1 },
      },
    };

    expect(validateChannelStateWithKissvm(initial, state, { block: 1 })).toEqual({ valid: true });
  });

  it('rejects vault release before the release sequence via KISSVM', async () => {
    const initial = makeTestChannel({
      programId: VAULT_PROGRAM_ID,
      programVersion: 1,
      fundingScript: VaultProgram.buildScript([alice, bob]),
      latestState: {
        sequence: 0,
        balances: { alice: 600n, bob: 400n },
        pendingHTLCs: [],
        stateVariables: [
          programNumberState(VAULT_LOCKED_VALUE_PORT, 800n),
          programNumberState(VAULT_RELEASE_SEQUENCE_PORT, 50n),
          programBoolState(VAULT_SWEPT_PORT, false),
        ],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
    });
    const draft = buildUpdateTx(initial, 10, { alice: 600n, bob: 400n }, [], [
      programNumberState(VAULT_LOCKED_VALUE_PORT, 0n),
      programNumberState(VAULT_RELEASE_SEQUENCE_PORT, 50n),
      programBoolState(VAULT_SWEPT_PORT, true),
    ]);
    const state: SignedChannelState = {
      sequence: 10,
      balances: { alice: 600n, bob: 400n },
      pendingHTLCs: [],
      stateVariables: draft.stateVariables,
      transactionHex: serializeTxDraft(draft),
      signatures: { alice: new Uint8Array(1088), bob: new Uint8Array(1088) },
      signingIndices: {
        alice: { addressIndex: 0, l1: 1, l2: 0 },
        bob: { addressIndex: 0, l1: 1, l2: 1 },
      },
    };

    const result = validateChannelStateWithKissvm(initial, state, { block: 1 });
    expect(result.valid).toBe(false);
  });
});

describe('@totemsdk/omnia — integration: fund → N updates → cooperative settle', () => {
  it('full cooperative close lifecycle produces correct state log', async () => {
    const chain = makeMockChainProvider();
    const aliceSigner = makeMockSigner('alice', ALICE_PKD);
    const leaseProvider = makeMockLeaseProvider();

    // 1. Alice creates the channel
    const { channel: openChannel } = await createChannel(
      {
        localParty: alice,
        remoteParty: bob,
        localAmount: 600n,
        remoteAmount: 400n,
        tokenId: '0x00',
        fundingCoinId: '0x' + 'aa'.repeat(32),
        fundingWitnessBytes: new Uint8Array([0x09, 0x09]),
        allowMissingInitialState: true,
      },
      chain as any,
    );

    let ch = openChannel.status === 'active' ? openChannel : activateChannel(openChannel);
    expect(ch.status).toBe('active');

    // 2. 5 updates
    for (let i = 1; i <= 5; i++) {
      const r = await updateState(
        ch,
        { newBalances: { alice: BigInt(600 - i * 20), bob: BigInt(400 + i * 20) } },
        leaseProvider as any,
        aliceSigner,
      );
      ch = r.channel;
    }
    expect(ch.currentSequence).toBe(5);
    expect(ch.balances.alice).toBe(500n);
    expect(ch.balances.bob).toBe(500n);

    // 3. Propose settlement
    const partyAddresses = { alice: ALICE_SETTLEMENT, bob: BOB_SETTLEMENT };
    const { settlementPayload } = await proposeSettlement(ch, leaseProvider as any, { partyAddresses: partyAddresses, signer: aliceSigner });
    expect(settlementPayload.balances.alice).toBe(500n);
    expect(settlementPayload.balances.bob).toBe(500n);

    // 4. Close the channel
    const closed = markChannelClosed(ch);
    expect(closed.status).toBe('closed');
    expect(closed.stateLog.at(-1)?.event).toBe('settle');

    // Total value conserved throughout
    expect(ch.totalValue).toBe(1000n);
  });
});

describe('@totemsdk/omnia — token scale: funding TX unit consistency', () => {
  it('rejects fractional raw token amounts instead of truncating', () => {
    expect(() => toRawMinima(15n, 1)).toThrow('not divisible');
  });

  it('rejects invalid token scales', () => {
    expect(() => toRawMinima(10n, -1)).toThrow('non-negative integer');
  });

  it('buildFundingTx with tokenScale>0: input and output amounts are both in raw units', () => {
    const { script, address } = buildAndHashEltooScript([alice, bob]);
    // tokenScale=2 → raw = scaled / 100. Scaled 1000n → raw 10n.
    const draft = buildFundingTx(script, address, 1000n, '0xMYTOKEN', 2, ['coin-1'], [1000n], [address]);
    expect(draft.outputs[0].amount).toBe(10n);  // 1000 / 100 = 10 raw
    expect(draft.inputs[0].amount).toBe(10n);   // input must also be in raw units
  });

  it('buildFundingTx with tokenScale=0: amounts unchanged (raw = scaled)', () => {
    const { script, address } = buildAndHashEltooScript([alice, bob]);
    const draft = buildFundingTx(script, address, 1000n, '0x00', 0, ['coin-1'], [1000n], [address]);
    expect(draft.outputs[0].amount).toBe(1000n);
    expect(draft.inputs[0].amount).toBe(1000n);
  });
});

describe('@totemsdk/omnia — executeIntent', () => {
  let channel: OmniaChannel;
  let aliceSigner: ChannelSigner;
  let leaseProvider: ReturnType<typeof makeMockLeaseProvider>;

  const makeAutoApprovePolicy = () => ({
    canAutoApprove: async () => true,
  });
  const makeRejectPolicy = () => ({
    canAutoApprove: async () => false,
  });

  beforeEach(() => {
    _resetChannelWatermarks();
    aliceSigner = makeMockSigner('alice', ALICE_PKD);
    leaseProvider = makeMockLeaseProvider();
    channel = {
      ...makeTestChannel(),
      parties: [
        { partyId: 'alice', publicKeyDigest: ALICE_PKD, addressIndex: 0, settlementAddress: ALICE_SETTLEMENT },
        { partyId: 'bob', publicKeyDigest: BOB_PKD, addressIndex: 1, settlementAddress: BOB_SETTLEMENT },
      ],
      localSigner: aliceSigner,
    };
  });

  it('approved path: recipient matched by settlementAddress, returns approved with updated channel', async () => {
    const intent = { type: 'channel_update' as const, amount: '100', recipient: BOB_SETTLEMENT };
    const result = await executeIntent(channel, intent as any, makeAutoApprovePolicy() as any, leaseProvider as any, aliceSigner);
    expect(result.status).toBe('approved');
    expect(result.channel?.balances.alice).toBe(500n);
    expect(result.channel?.balances.bob).toBe(500n);
  });

  it('approved path: recipient matched by publicKeyDigest fallback', async () => {
    const intent = { type: 'channel_update' as const, amount: '100', recipient: BOB_PKD };
    const result = await executeIntent(channel, intent as any, makeAutoApprovePolicy() as any, leaseProvider as any, aliceSigner);
    expect(result.status).toBe('approved');
  });

  it('pending_user when policy rejects auto-approve', async () => {
    const intent = { type: 'channel_update' as const, amount: '100', recipient: BOB_SETTLEMENT };
    const result = await executeIntent(channel, intent as any, makeRejectPolicy() as any, leaseProvider as any, aliceSigner);
    expect(result.status).toBe('pending_user');
  });

  it('rejected when recipient address not found in channel', async () => {
    const intent = { type: 'channel_update' as const, amount: '100', recipient: '0x' + 'cc'.repeat(32) };
    const result = await executeIntent(channel, intent as any, makeAutoApprovePolicy() as any, leaseProvider as any, aliceSigner);
    expect(result.status).toBe('rejected');
  });

  it('never returns approved when updateState.error is present (CAPACITY_NEAR_EXHAUSTION)', async () => {
    const nearExhausted: OmniaChannel = { ...channel, currentSequence: Math.ceil(WOTS_CAPACITY_TOTAL * 0.95 / 2) };
    const intent = { type: 'channel_update' as const, amount: '100', recipient: BOB_SETTLEMENT };
    const result = await executeIntent(nearExhausted, intent as any, makeAutoApprovePolicy() as any, leaseProvider as any, aliceSigner);
    expect(result.status).toBe('pending_user');
    expect(result.status).not.toBe('approved');
  });

  it('reserves before executing, commits on success, passes authenticated principal', async () => {
    const calls: string[] = [];
    const lifecyclePolicy = {
      canAutoApprove: async () => true,
      reserve: async (proposal: { principal?: string }) => {
        calls.push(`reserve:${proposal.principal}`);
        return { outcome: 'approved' as const, reason: 'ok', reservationState: 'new' as const };
      },
      commit: async (id: string) => {
        calls.push(`commit:${id}`);
      },
      release: async (id: string) => {
        calls.push(`release:${id}`);
      },
    };
    const intent = { type: 'channel_update' as const, amount: '100', recipient: BOB_SETTLEMENT };
    const result = await executeIntent(channel, intent as any, lifecyclePolicy as any, leaseProvider as any, aliceSigner);
    expect(result.status).toBe('approved');
    expect(calls).toEqual([`reserve:${ALICE_PKD}`, expect.stringMatching(/^commit:intent-/), ]);
    expect(calls).not.toContain(expect.stringMatching(/^release:/));
  });

  it('releases the reservation when execution fails (updateState error)', async () => {
    const calls: string[] = [];
    const lifecyclePolicy = {
      canAutoApprove: async () => true,
      reserve: async () => {
        calls.push('reserve');
        return { outcome: 'approved' as const, reason: 'ok' };
      },
      commit: async (id: string) => {
        calls.push(`commit:${id}`);
      },
      release: async (id: string) => {
        calls.push(`release:${id}`);
      },
    };
    const nearExhausted: OmniaChannel = { ...channel, currentSequence: Math.ceil(WOTS_CAPACITY_TOTAL * 0.95 / 2) };
    const intent = { type: 'channel_update' as const, amount: '100', recipient: BOB_SETTLEMENT };
    const result = await executeIntent(nearExhausted, intent as any, lifecyclePolicy as any, leaseProvider as any, aliceSigner);
    expect(result.status).toBe('pending_user');
    expect(calls).toEqual(['reserve', expect.stringMatching(/^release:intent-/)]);
    expect(calls).not.toContain(expect.stringMatching(/^commit:/));
  });

  it('rejects when the policy reserve declines', async () => {
    const lifecyclePolicy = {
      canAutoApprove: async () => true,
      reserve: async () => ({ outcome: 'rejected' as const, reason: 'Daily cap exceeded' }),
    };
    const intent = { type: 'channel_update' as const, amount: '100', recipient: BOB_SETTLEMENT };
    const result = await executeIntent(channel, intent as any, lifecyclePolicy as any, leaseProvider as any, aliceSigner);
    expect(result.status).toBe('rejected');
    expect(result.receipt?.rejectionReason).toBe('Daily cap exceeded');
  });

  it('does not reserve when canAutoApprove is false', async () => {
    let reserveCalled = false;
    const lifecyclePolicy = {
      canAutoApprove: async () => false,
      reserve: async () => {
        reserveCalled = true;
        return { outcome: 'approved' as const, reason: 'ok' };
      },
    };
    const intent = { type: 'channel_update' as const, amount: '100', recipient: BOB_SETTLEMENT };
    const result = await executeIntent(channel, intent as any, lifecyclePolicy as any, leaseProvider as any, aliceSigner);
    expect(result.status).toBe('pending_user');
    expect(reserveCalled).toBe(false);
  });

  it('releases a reservation when updateState throws', async () => {
    const calls: string[] = [];
    const lifecyclePolicy = {
      canAutoApprove: async () => true,
      reserve: async () => ({ outcome: 'approved' as const, reason: 'ok', reservationState: 'new' as const }),
      release: async (id: string) => calls.push(`release:${id}`),
    };
    const signer = { ...aliceSigner, sign: jest.fn().mockRejectedValue(new Error('sign failed')) } as any;
    await expect(executeIntent(channel, { type: 'channel_update', amount: '100', recipient: BOB_SETTLEMENT } as any, lifecyclePolicy as any, leaseProvider as any, signer, { operationId: 'stable-throw' })).rejects.toThrow('sign failed');
    expect(calls).toEqual(['release:intent-stable-throw']);
  });

  it('short-circuits a committed operation replay', async () => {
    const calls: string[] = [];
    const lifecyclePolicy = {
      canAutoApprove: async () => true,
      reserve: async () => ({ outcome: 'approved' as const, reason: 'already', reservationState: 'already_committed' as const }),
      commit: async () => calls.push('commit'),
    };
    const result = await executeIntent(channel, { type: 'channel_update', amount: '100', recipient: BOB_SETTLEMENT } as any, lifecyclePolicy as any, leaseProvider as any, aliceSigner, { operationId: 'stable-replay' });
    expect(result.idempotentReplay).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe('@totemsdk/omnia — coloured coin support (custom tokenId)', () => {
  it('channel can be opened with a custom tokenId', () => {
    const customTokenId = '0xTOKEN1234ABCD';
    const ch = makeTestChannel({ tokenId: customTokenId });
    expect(ch.tokenId).toBe(customTokenId);
    const updateDraft = buildUpdateTx(ch, 1, { alice: 600n, bob: 400n }, []);
    expect(updateDraft.inputs[0].tokenId).toBe(customTokenId);
    expect(updateDraft.outputs[0].tokenId).toBe(customTokenId);
  });

  it('eltoo script is the same regardless of tokenId (token-agnostic)', () => {
    const script1 = buildEltooScript([alice, bob]);
    const ch1 = makeTestChannel({ tokenId: '0x00' });
    const ch2 = makeTestChannel({ tokenId: '0xSOMETOKEN' });
    expect(ch1.fundingScript).toBe(ch2.fundingScript);
  });
});

// ─── RFC-020 H9: funding-script injection ─────────────────────────────────────

describe('RFC-020 H9: funding-script key validation', () => {
  it('rejects a publicKeyDigest that is not exactly 64 hex characters', () => {
    expect(() =>
      buildEltooScript([
        { partyId: 'a', publicKeyDigest: ALICE_PKD, addressIndex: 0 },
        { partyId: 'b', publicKeyDigest: 'aa\nRETURN TRUE', addressIndex: 1 },
      ]),
    ).toThrow(/64 hex/);
  });
});

describe('@totemsdk/omnia — state authentication', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  it('binds carried stateVariables to the signed payload', async () => {
    const { verifyState, verifyStateSignature } = await import('../sign');
    const channel = makeTestChannel();
    const { signedState } = await makeCompleteSignedState(channel, { alice: 500n, bob: 500n });

    const tampered = {
      ...signedState,
      stateVariables: [...signedState.stateVariables, { port: 199, value: 1n, type: 'number' as const }],
    };

    expect(verifyStateSignature(channel, tampered as any, 'alice', ALICE_PKD)).toBe(false);
    const result = await verifyState(channel, tampered as any);
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual(
      expect.arrayContaining(['invalid WOTS signature for party alice', 'invalid WOTS signature for party bob']),
    );
  });

  it('binds the carried transactionHex to the signed payload', async () => {
    const { verifyState, verifyStateSignature } = await import('../sign');
    const channel = makeTestChannel();
    const { signedState } = await makeCompleteSignedState(channel, { alice: 500n, bob: 500n });

    const tampered = { ...signedState, transactionHex: '00' + signedState.transactionHex.slice(2) };

    expect(verifyStateSignature(channel, tampered as any, 'alice', ALICE_PKD)).toBe(false);
    const result = await verifyState(channel, tampered as any);
    expect(result.valid).toBe(false);
  });

  it('seals the sequence once a signature exists (failed flow cannot double-sign)', async () => {
    const channel = makeTestChannel();
    const leaseProvider = makeMockLeaseProvider();
    let calls = 0;
    const flakySigner: ChannelSigner = {
      publicKeyDigest: ALICE_PKD,
      sign: jest.fn(async () => {
        calls += 1;
        if (calls === 2) throw new Error('settlement sign failed');
        return new Uint8Array(1088).fill(1);
      }),
    };

    await expect(
      updateState(channel, { newBalances: { alice: 500n, bob: 500n } }, leaseProvider as any, flakySigner),
    ).rejects.toThrow('settlement sign failed');

    // The update signature was already produced for sequence 1, so a different
    // payload at the same sequence must stay rejected.
    await expect(
      updateState(
        channel,
        { newBalances: { alice: 400n, bob: 600n } },
        makeMockLeaseProvider() as any,
        makeMockSigner('alice', ALICE_PKD),
      ),
    ).rejects.toThrow(DoubleSignError);
  });

  it('attachCounterpartySignature rejects a stale state', async () => {
    const channel = makeTestChannel({ currentSequence: 3 });
    const aliceSigner = makeMockSigner('alice', ALICE_PKD);
    const { signedState } = await updateState(
      channel,
      { newBalances: { alice: 500n, bob: 500n } },
      makeMockLeaseProvider() as any,
      aliceSigner,
    );

    // A state at an older sequence than the channel's current sequence.
    expect(() =>
      attachCounterpartySignature(
        { ...channel, currentSequence: 99 },
        signedState,
        'bob',
        new Uint8Array(1088).fill(2),
        { addressIndex: 0, l1: 0, l2: 99 },
        signedState.closePackage,
      ),
    ).toThrow(/stale sequence/);
  });
});

describe('@totemsdk/omnia — chain truth', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  const proposalFor = (script: string) => ({
    channelId: '0xchaintruth00001',
    localParty: alice,
    remoteParty: bob,
    localAmount: 600n,
    remoteAmount: 400n,
    tokenId: '0x00',
    fundingScript: script,
    fundingTxId: '0xtxpow0',
    fundingCoinId: '0x' + 'aa'.repeat(32),
  });

  it('CAN-004: waits for the funding coin to be mined before rejecting the open', async () => {
    jest.useFakeTimers();
    try {
      const { script, address } = buildAndHashEltooScript([alice, bob]);
      let calls = 0;
      const provider = {
        getCoin: jest.fn(async () => {
          calls += 1;
          if (calls <= 2) return null;
          return {
            coinId: '0x' + 'aa'.repeat(32),
            amount: 1000,
            tokenid: '0x00',
            address,
            spent: false,
            created: '1',
          };
        }),
        getTip: jest.fn(async () => ({ block: 2, hash: '0x02' })),
      };
      const pending = acceptChannel(proposalFor(script) as any, provider as any, 1, { allowLegacyV1Proposal: true, localPublicKeyDigest: ALICE_PKD, localSettlementAddress: ALICE_SETTLEMENT });
      await jest.advanceTimersByTimeAsync(2500);
      const channel = await pending;
      expect(provider.getCoin.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(channel.status).toBe('active');
    } finally {
      jest.useRealTimers();
    }
  });

  it('treats a funding coin without a creation height as unconfirmed', async () => {
    const { script, address } = buildAndHashEltooScript([alice, bob]);
    const provider = {
      getCoin: jest.fn(async (coinId: string) => ({
        coinId, amount: 1000, tokenid: '0x00', address, spent: false,
      })),
      getTip: jest.fn(async () => ({ block: 10, hash: '0x0a' })),
    };
    const channel = await acceptChannel(proposalFor(script) as any, provider as any, 1, { allowLegacyV1Proposal: true, localPublicKeyDigest: ALICE_PKD, localSettlementAddress: ALICE_SETTLEMENT });
    expect(channel.status).toBe('funding_pending');
  });

  it('treats a funding coin created at the tip as unconfirmed', async () => {
    const { script, address } = buildAndHashEltooScript([alice, bob]);
    const provider = {
      getCoin: jest.fn(async (coinId: string) => ({
        coinId, amount: 1000, tokenid: '0x00', address, spent: false, created: '10',
      })),
      getTip: jest.fn(async () => ({ block: 10, hash: '0x0a' })),
    };
    const channel = await acceptChannel(proposalFor(script) as any, provider as any, 1, { allowLegacyV1Proposal: true, localPublicKeyDigest: ALICE_PKD, localSettlementAddress: ALICE_SETTLEMENT });
    expect(channel.status).toBe('funding_pending');
  });

  it('confirmUpdateBroadcast records the confirmed on-chain sequence and coin', async () => {
    const initial = makeTestChannel();
    const { signedState } = await makeCompleteSignedState(initial, { alice: 500n, bob: 500n });
    const coinId = '0x' + 'bb'.repeat(32);
    const state: unknown[] = [];
    for (const sv of signedState.stateVariables ?? []) {
      state[sv.port] = typeof sv.value === 'bigint' ? sv.value.toString() : sv.value;
    }
    const provider = {
      getCoin: jest.fn(async () => ({
        coinId, address: initial.fundingAddress, amount: '1000', tokenid: '0x00',
        spent: false, created: '5', state,
      })),
      getTip: jest.fn(async () => ({ block: 10, hash: '0x0a' })),
    };

    const confirmed = await confirmUpdateBroadcast(
      { ...initial, latestState: signedState },
      { coinId },
      provider as any,
    );

    expect(confirmed.onChainSequence).toBe(signedState.sequence);
    expect(confirmed.latestCoinId).toBe(coinId);
  });

  it('confirmUpdateBroadcast rejects a coin that does not carry the latest state', async () => {
    const initial = makeTestChannel();
    const { signedState } = await makeCompleteSignedState(initial, { alice: 500n, bob: 500n });
    const provider = {
      getCoin: jest.fn(async () => {
        const state: unknown[] = [];
        state[101] = '0';
        return {
          coinId: '0x' + 'bb'.repeat(32), address: initial.fundingAddress, amount: '1000',
          tokenid: '0x00', spent: false, created: '5', state,
        };
      }),
      getTip: jest.fn(async () => ({ block: 10 })),
    };

    await expect(confirmUpdateBroadcast(
      { ...initial, latestState: signedState },
      { coinId: '0x' + 'bb'.repeat(32) },
      provider as any,
    )).rejects.toThrow('does not match the latest signed state');
  });

  it('uses the channel contest delay, not the module default', async () => {
    const script = buildEltooScript([alice, bob], 10);
    const address = scriptAddress(script);
    const channel = makeTestChannel({
      fundingScript: script,
      fundingAddress: address,
      contestDelayBlocks: 10,
    });
    const { channel: updated, signedState } = await makeCompleteSignedState(channel, { alice: 500n, bob: 500n });
    const chainProvider = { ...makeMockChainProvider(), getTip: jest.fn(async () => ({ block: 100, hash: '0x64' })) };

    const started = await startUnilateralClose(
      { ...updated, latestState: signedState },
      chainProvider as any,
      MOCK_BROADCAST_PROOFS,
    );

    expect(started.contestDeadlineBlock).toBe(110);
  });

  it('finalizeUnilateralClose refuses to run until the update coin is recorded', async () => {
    const { channel: updated, signedState } = await makeCompleteSignedState(
      makeTestChannel(),
      { alice: 500n, bob: 500n },
    );
    const getTip = jest.fn()
      .mockResolvedValueOnce({ block: 100, hash: '0x64' })
      .mockResolvedValue({ block: 1000, hash: '0x3e8' });
    const chainProvider = { ...makeMockChainProvider(), getTip };
    const started = await startUnilateralClose(
      { ...updated, latestState: signedState },
      chainProvider as any,
      MOCK_BROADCAST_PROOFS,
    );

    // Past the stored deadline, but the update output was never recorded.
    await expect(finalizeUnilateralClose(started.channel, chainProvider as any, MOCK_BROADCAST_PROOFS))
      .rejects.toThrow(/has not been recorded/);
  });

  it('finalizeUnilateralClose rejects a stale close package', async () => {
    const { channel: updated, signedState } = await makeCompleteSignedState(
      makeTestChannel(),
      { alice: 500n, bob: 500n },
    );
    const chainProvider = { ...makeMockChainProvider(), getTip: jest.fn(async () => ({ block: 100, hash: '0x64' })) };
    const started = await startUnilateralClose(
      { ...updated, latestState: signedState },
      chainProvider as any,
      MOCK_BROADCAST_PROOFS,
    );

    const stale = {
      ...started.channel,
      latestState: { ...signedState, sequence: signedState.sequence! + 1 },
    };

    await expect(finalizeUnilateralClose(stale, chainProvider as any, MOCK_BROADCAST_PROOFS))
      .rejects.toThrow(/stale/);
  });
});
