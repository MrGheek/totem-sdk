/**
 * R2 audit round 2 — omnia channel identity, opening and signing-gate findings.
 *
 * Real modules (acceptChannel, signState, settlement signing) over an in-memory
 * transport; only the chain/lease ports are fakes.
 *
 *   R2-CH-8  — the co-sign path leaked the signing watermark on a journal fault
 *   R2-CH-9  — a duplicate partyId was accepted; validators compared digests only
 *   R2-CH-10 — OMN-165's legacy v1 opt-in was unreachable from the integration
 *   R2-SET-8 — peer-driven settlement co-signing bypassed the SignerPort gate
 *   R2-SET-9 — a proposal omitting the acceptor's settlement address discarded it
 *   R2-SIGN-12 — scriptTemplateHash was unbound to any program
 */

import { createInMemoryPair } from '@totemsdk/stream-transport';
import type { WotsLeaseProvider } from '@totemsdk/wots-lease';
import { OmniaPeerImpl } from '../peer';
import { bindPeerIntegration } from '../integration';
import type { OmniaIntegrationConfig } from '../integration';
import type { OmniaMessage } from '../messaging-types';
import type { SignRequest, SignerPort } from '../custody';
import { acceptChannel } from '../channel';
import { _resetChannelWatermarks, setSigningJournal, type SigningIntentJournal } from '../guards';
import { signState, validateStateForCoSign } from '../sign';
import {
  buildSettlementSigningRequest,
  signSettlementRequest,
} from '../settlement';
import { buildEltooScript } from '../script';
import { MeterProgram, MembershipProgram } from '../program';
import { registerChannelProgram } from '../program';
import type {
  ChannelParticipant,
  ChannelProposal,
  ChannelSigner,
  OmniaChannel,
  SignedChannelState,
} from '../types';

const ALICE_PKD = 'aabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccdd';
const BOB_PKD = '1122334411223344112233441122334411223344112233441122334411223344';
const ALICE_ADDRESS = '0x' + 'aa'.repeat(32);
const BOB_ADDRESS = '0x' + 'bb'.repeat(32);

const alice: ChannelParticipant = { partyId: 'alice', publicKeyDigest: ALICE_PKD, addressIndex: 0 };
const bob: ChannelParticipant = { partyId: 'bob', publicKeyDigest: BOB_PKD, addressIndex: 1 };

function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = () => {
      if (predicate() || Date.now() >= deadline) resolve();
      else setTimeout(tick, 10);
    };
    tick();
  });
}

function baseChannel(overrides: Partial<OmniaChannel> = {}): OmniaChannel {
  return {
    channelId: '0x' + 'ab'.repeat(32),
    fundingTxId: '0x' + 'ef'.repeat(32),
    fundingCoinId: '0x' + 'cc'.repeat(32),
    fundingScript: 'RETURN TRUE',
    programId: 'eltoo-payment',
    programVersion: 1,
    fundingAddress: '0x' + 'dd'.repeat(32),
    tokenId: '0x00',
    tokenScale: 0,
    totalValue: 1000n,
    parties: [alice, bob],
    balances: { alice: 600n, bob: 400n },
    openingBalances: { alice: 600n, bob: 400n },
    pendingHTLCs: [],
    currentSequence: 0,
    onChainSequence: 0,
    latestState: null,
    stateLog: [],
    status: 'active',
    channelType: 'direct',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function leaseProvider(): WotsLeaseProvider {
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

function signerFor(pkd: string): ChannelSigner {
  return {
    publicKeyDigest: pkd,
    sign: async () => {
      const signature = new Uint8Array(1088);
      signature[0] = 1;
      return signature;
    },
  };
}

beforeEach(() => {
  _resetChannelWatermarks();
});

afterEach(() => {
  setSigningJournal(undefined);
  _resetChannelWatermarks();
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-CH-8 — watermark release is owned by signState, not the caller
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-CH-8 co-sign watermark release (OMN-205)', () => {
  test('a journal fault does not leak the sequence for a later payload', async () => {
    let failures = 1;
    const records: Map<string, unknown> = new Map();
    const faultingJournal: SigningIntentJournal = {
      record(intent) {
        if (failures > 0) {
          failures -= 1;
          throw new Error('journal unavailable');
        }
        records.set(`${intent.channelId}:${intent.sequence}:${intent.payloadHash}`, intent);
      },
      list() {
        return [];
      },
      update() {},
    };
    setSigningJournal(faultingJournal);

    const channel = baseChannel();
    const lease = leaseProvider();
    const signer = signerFor(ALICE_PKD);

    // The co-sign path calls signState directly. The first attempt fails before
    // any signature exists (journal record fault).
    await expect(signState(
      channel,
      { newSequence: 1, newBalances: { alice: 500n, bob: 500n } },
      lease,
      signer,
    )).rejects.toThrow(/journal unavailable/);

    // A different payload at the same sequence must still be signable: nothing
    // was signed, so the watermark (and the intent) must have been released.
    const partial = await signState(
      channel,
      { newSequence: 1, newBalances: { alice: 400n, bob: 600n } },
      lease,
      signer,
    );
    expect(partial.sequence).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-CH-9 — duplicate partyId
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-CH-9 duplicate party identity', () => {
  const dup = { partyId: 'dup', publicKeyDigest: ALICE_PKD, addressIndex: 0 };
  const dupOther = { partyId: 'dup', publicKeyDigest: BOB_PKD, addressIndex: 1 };

  test('acceptChannel rejects two participants that share a partyId', async () => {
    const proposal: ChannelProposal = {
      channelId: 'chan-dup',
      localParty: dup,
      remoteParty: dupOther,
      localAmount: 400n,
      remoteAmount: 600n,
      tokenId: '0x00',
      fundingScript: buildEltooScript([dup, dupOther]),
      programId: 'eltoo-payment',
      programVersion: 1,
      fundingTxId: '0x' + 'ff'.repeat(32),
      fundingCoinId: '0x' + 'cc'.repeat(32),
    };
    await expect(acceptChannel(proposal, undefined, 1, {
      allowLegacyV1Proposal: true,
      localPublicKeyDigest: BOB_PKD,
    })).rejects.toThrow(/duplicate party id/);
  });

  test('the co-sign validator reports duplicate party ids', () => {
    const channel = baseChannel({ parties: [dup, dupOther] });
    const state = {
      sequence: 1,
      balances: { dup: 1000n },
      pendingHTLCs: [],
      stateVariables: [],
      transactionHex: '0x00',
      signatures: { dup: new Uint8Array([1]) },
      signingIndices: { dup: { addressIndex: 0, l1: 0, l2: 1 } },
    } as unknown as SignedChannelState;
    const result = validateStateForCoSign(channel, state);
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('duplicate party id \'dup\' in channel parties');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-CH-10 — the legacy v1 opt-in is reachable from the integration
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-CH-10 legacy v1 opt-in through the integration', () => {
  function legacyProposal(): ChannelProposal {
    return {
      channelId: 'chan-legacy',
      localParty: alice,
      remoteParty: bob,
      localAmount: 400n,
      remoteAmount: 600n,
      tokenId: '0x00',
      // v1 script: no channel domain.
      fundingScript: buildEltooScript([alice, bob]),
      programId: 'eltoo-payment',
      programVersion: 1,
      fundingTxId: '0x' + 'ff'.repeat(32),
      fundingCoinId: '0x' + 'cc'.repeat(32),
    };
  }

  async function acceptLegacy(config: OmniaIntegrationConfig): Promise<{ replies: OmniaMessage[]; store: Map<string, OmniaChannel> }> {
    const [sideA, sideB] = createInMemoryPair();
    const peerA = new OmniaPeerImpl(sideA, { pubkey: '0xremote-transport' });
    const peerB = new OmniaPeerImpl(sideB, { pubkey: '0xlocal-transport' });
    const store = new Map<string, OmniaChannel>();
    const replies: OmniaMessage[] = [];
    peerB.onMessage((msg) => replies.push(msg));
    bindPeerIntegration(peerA, store, config);
    await peerB.sendMessage({
      type: 'CHANNEL_PROPOSAL',
      channelId: 'chan-legacy',
      nonce: 1,
      payload: legacyProposal(),
    } as never);
    await waitFor(() => replies.length > 0);
    peerA.disconnect();
    peerB.disconnect();
    return { replies, store };
  }

  test('accepts a v1 proposal when the integration opts in', async () => {
    const { replies, store } = await acceptLegacy({
      allowUnverifiedChannelProposal: true,
      requireProposerSignature: false,
      allowLegacyV1Proposal: true,
    });
    expect(replies.some((reply) => reply.type === 'ACK')).toBe(true);
    expect(replies.some((reply) => reply.type === 'ERROR')).toBe(false);
    expect(store.get('chan-legacy')?.fundingScript).toBe(buildEltooScript([alice, bob]));
  });

  test('still rejects a v1 proposal by default', async () => {
    const { replies, store } = await acceptLegacy({
      allowUnverifiedChannelProposal: true,
      requireProposerSignature: false,
    });
    expect(store.size).toBe(0);
    const error = replies.find((reply) => reply.type === 'ERROR');
    expect(String((error?.payload as { error?: string }).error)).toMatch(/v2 channel domain/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-SET-8 — the settlement co-sign runs through the SignerPort gate
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-SET-8 settlement co-signing custody gate', () => {
  test('routes the signature through the port and refuses when policy denies', async () => {
    const channel = baseChannel();
    const request = buildSettlementSigningRequest(channel);
    const seen: SignRequest[] = [];
    const port: SignerPort = {
      publicKeyDigest: ALICE_PKD,
      async sign(signRequest) {
        seen.push(signRequest);
        throw new Error('policy denied: settlement over the wallet limit');
      },
    };

    // The 5th argument is the gate; older builds ignored it, so the raw signer
    // signed without consulting policy.
    const signWithPort = signSettlementRequest as unknown as (
      value: OmniaChannel,
      settlementRequest: typeof request,
      lease: WotsLeaseProvider,
      signer?: ChannelSigner,
      signerPort?: SignerPort,
    ) => Promise<unknown>;

    await expect(signWithPort(channel, request, leaseProvider(), signerFor(ALICE_PKD), port))
      .rejects.toThrow(/policy denied/);
    expect(seen).toHaveLength(1);
    expect(seen[0].domain).toBe('settlement');
    expect(seen[0].context.amount).toBe('1000');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-SET-9 — the acceptor's configured settlement address is not discarded
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-SET-9 acceptor settlement address', () => {
  function proposal(settlementAddress?: string): ChannelProposal {
    const remote = settlementAddress === undefined ? bob : { ...bob, settlementAddress };
    return {
      channelId: 'chan-settle-address',
      localParty: alice,
      remoteParty: remote,
      localAmount: 400n,
      remoteAmount: 600n,
      tokenId: '0x00',
      fundingScript: buildEltooScript([alice, remote], undefined, { domainId: 'chan-settle-address' }),
      programId: 'eltoo-payment',
      programVersion: 1,
      fundingTxId: '0x' + 'ff'.repeat(32),
      fundingCoinId: '0x' + 'cc'.repeat(32),
    };
  }

  test('rejects a proposal that omits the configured local settlement address', async () => {
    await expect(acceptChannel(proposal(), undefined, 1, {
      localPublicKeyDigest: BOB_PKD,
      localSettlementAddress: BOB_ADDRESS,
    })).rejects.toThrow(/omits the local party settlement address/);
  });

  test('accepts a proposal that carries the configured address', async () => {
    const channel = await acceptChannel(proposal(BOB_ADDRESS), undefined, 1, {
      localPublicKeyDigest: BOB_PKD,
      localSettlementAddress: BOB_ADDRESS,
    });
    expect(channel.parties.find((party) => party.partyId === 'bob')?.settlementAddress)
      .toBe(BOB_ADDRESS);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-SIGN-12 — scriptTemplateHash is bound to the program it describes
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-SIGN-12 program manifest script template', () => {
  afterEach(() => {
    // Restore the built-in registration shadowed by these tests.
    registerChannelProgram(MeterProgram);
  });

  test('a registered program cannot shadow a built-in manifest identity', async () => {
    registerChannelProgram({
      ...MeterProgram,
      buildScript: (parties, options) => MembershipProgram.buildScript(parties, options),
    });
    const script = MembershipProgram.buildScript([alice, bob], { domainId: 'chan-shadow' });
    const proposal: ChannelProposal = {
      channelId: 'chan-shadow',
      localParty: alice,
      remoteParty: bob,
      localAmount: 400n,
      remoteAmount: 600n,
      tokenId: '0x00',
      fundingScript: script,
      programId: 'meter',
      programVersion: 1,
      fundingTxId: '0x' + 'ff'.repeat(32),
      fundingCoinId: '0x' + 'cc'.repeat(32),
    };
    await expect(acceptChannel(proposal, undefined, 1, {
      localPublicKeyDigest: BOB_PKD,
    })).rejects.toThrow(/scriptTemplateHash is not bound to meter@1/);
  });
});
