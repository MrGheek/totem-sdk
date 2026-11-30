/**
 * Factory settlement assembly (OMN-206).
 *
 * The assembler must derive the signed digest and the broadcast bytes from the
 * settlement transaction itself. A peer-supplied draft that swaps the
 * transaction after signing must be rejected, not broadcast.
 */

import { omniaDraftToMinimaBytes, serializeTxDraft } from '@totemsdk/omnia';
import type { OmniaTxDraft } from '@totemsdk/omnia';
import {
  assembleFactorySettlement,
  buildFactorySettlement,
  type FactorySettlementDraft,
  type FactorySettlementSignature,
} from '../settlement.js';
import type { ChannelFactory, FactoryParticipant } from '../index.js';

const ALICE: FactoryParticipant = {
  partyId: 'alice',
  publicKeyDigest: '0x' + 'aa'.repeat(32),
  addressIndex: 0,
  contributionAmount: 120n,
  settlementAddress: '0x' + 'a1'.repeat(32),
};
const BOB: FactoryParticipant = {
  partyId: 'bob',
  publicKeyDigest: '0x' + 'bb'.repeat(32),
  addressIndex: 1,
  contributionAmount: 80n,
  settlementAddress: '0x' + 'b2'.repeat(32),
};

const factory: ChannelFactory = {
  factoryId: 'factory-settlement',
  participants: [ALICE, BOB],
  totalValue: 200n,
  tokenId: '0x00',
  tokenScale: 0,
  allocations: { alice: 120n, bob: 80n },
  virtualChannels: [],
  currentSequence: 1,
  status: 'active',
  stateLog: [],
  fundingScript: 'RETURN TRUE',
  fundingAddress: '0x' + '33'.repeat(32),
  fundingCoinId: '0x' + '44'.repeat(32),
  pendingSignatures: {},
} as ChannelFactory;

const signatures: Record<string, FactorySettlementSignature> = {
  alice: { partyId: 'alice', signature: new Uint8Array(64).fill(0x01), reservationId: '' },
  bob: { partyId: 'bob', signature: new Uint8Array(64).fill(0x02), reservationId: '' },
};

function draft(): FactorySettlementDraft {
  return buildFactorySettlement(factory);
}

function tamperedDraft(): OmniaTxDraft {
  const original = draft().settlementDraft;
  return {
    ...original,
    outputs: original.outputs.map((output, index) =>
      index === 1 ? { ...output, amount: 1n } : output),
  };
}

describe('assembleFactorySettlement (OMN-206)', () => {
  it('assembles an honest draft and reports the derived hex', async () => {
    const built = draft();
    const payload = await assembleFactorySettlement(factory, built, signatures, undefined, {
      verify: () => true,
    });
    expect(payload.factoryId).toBe(factory.factoryId);
    expect(payload.settlementTxHex).toBe(serializeTxDraft(built.settlementDraft));
  });

  it('rejects a settlement transaction substituted after signing', async () => {
    const built = draft();
    const substituted: FactorySettlementDraft = { ...built, settlementDraft: tamperedDraft() };
    await expect(assembleFactorySettlement(factory, substituted, signatures, undefined, {
      verify: () => true,
    })).rejects.toThrow(/txDigest does not match its transaction/);
  });

  it('rejects a digest that is not the transaction digest', async () => {
    const built = draft();
    const flipped: FactorySettlementDraft = {
      ...built,
      txDigest: new Uint8Array(32).fill(0x09),
    };
    await expect(assembleFactorySettlement(factory, flipped, signatures, undefined, {
      verify: () => true,
    })).rejects.toThrow(/txDigest does not match its transaction/);
  });

  it('rejects a hex blob that is not the transaction', async () => {
    const built = draft();
    const mismatched: FactorySettlementDraft = {
      ...built,
      settlementTxHex: serializeTxDraft(tamperedDraft()),
    };
    await expect(assembleFactorySettlement(factory, mismatched, signatures, undefined, {
      verify: () => true,
    })).rejects.toThrow(/hex does not match its transaction/);
  });

  it('broadcasts exactly the bytes it hashed', async () => {
    const built = draft();
    let submitted: Uint8Array | undefined;
    const chainProvider = {
      submitTransaction: jest.fn(async (bytes: Uint8Array) => {
        submitted = bytes;
        return { success: true, txpowid: '0x' + '55'.repeat(32) };
      }),
    } as never;

    await assembleFactorySettlement(factory, built, signatures, chainProvider, {
      verify: () => true,
      coinProof: new Uint8Array([0x01]),
    });

    expect(submitted).toBeDefined();
    expect(Buffer.from(submitted!).toString('hex')).toBe(
      Buffer.from(omniaDraftToMinimaBytes(built.settlementDraft)).toString('hex'),
    );
  });
});

describe('factory cooperative close carries the covenant state', () => {
  it('settlement state carries the escape clock and party root', () => {
    const withEscape: ChannelFactory = { ...factory, escapeBlock: 1_234 };
    const state = buildFactorySettlement(withEscape).settlementDraft.stateVariables ?? [];
    const byPort = new Map(state.map((entry) => [entry.port, entry]));

    // Settlement marker.
    expect(byPort.get(100)).toMatchObject({ value: true });
    // SAMESTATE(103 103) — the escape clock the funding coin carries.
    expect(byPort.get(103)).toMatchObject({ value: 1_234n });
    // SAMESTATE(111 111) — the committed party-set root.
    expect(byPort.get(111)).toBeDefined();
  });

  it('omits the escape port only for a legacy factory that never recorded it', () => {
    const state = buildFactorySettlement(factory).settlementDraft.stateVariables ?? [];
    expect(state.some((entry) => entry.port === 103)).toBe(false);
    expect(state.some((entry) => entry.port === 111)).toBe(true);
  });
});
