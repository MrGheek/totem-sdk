/**
 * RFC-058 P1 — host preparePay / submitPay with wallet-supplied signatures.
 */

import os from 'node:os';
import { amountToAtoms } from '@totemsdk/core';
import {
  DefaultEltooPaymentProgram,
  signRequestPayload,
  signState,
  type OmniaChannel,
} from '@totemsdk/omnia';
import { loadConfigFromEnv } from '../config.js';
import { createHostSigning } from '../signing.js';
import { createHostMethods, type HostApiContext } from '../api/methods.js';

/** Channel/pool internals are integer atoms; RPC amounts are decimal MINIMA text. */
const atoms = (value: string | number) => amountToAtoms(String(value));

// R2-CH-6: the peer now produces a real WOTS co-signature during submit; a
// loaded machine needs more than the 5s default.
jest.setTimeout(60_000);

const HEX_SEED = '0x' + 'ab'.repeat(32);
const BOB_SEED = '0x' + 'cd'.repeat(32);
const dbPath = `${os.tmpdir()}/omnia-prepare-pay-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`;
const hex = (u8: Uint8Array) => '0x' + Buffer.from(u8).toString('hex');

/**
 * R2-CH-6: a peer ACK for a wallet-signed STATE_UPDATE carries its own partial
 * state. Build it from the pre-update channel, exactly like the integration's
 * co-sign path, so the host can merge and persist a two-party state.
 */
async function cosignStateAck(
  bob: ReturnType<typeof createHostSigning>,
  channel: OmniaChannel,
  state: { sequence: number; balances: Record<string, bigint>; programTransition?: unknown },
) {
  const partial = await signState(
    { ...channel, localSigner: bob.signer } as OmniaChannel,
    {
      newSequence: state.sequence,
      newBalances: state.balances,
      programTransition: state.programTransition as never,
    },
    bob.leaseProvider,
    bob.signer,
  );
  return { ok: true, counterpartyPartialState: partial, counterpartyClosePackage: partial.closePackage };
}

describe('omnia preparePay / submitPay', () => {
  it('registers prepare/submit in coordinator mode without a signer', async () => {
    const channel: OmniaChannel = {
      channelId: '0x' + 'cd'.repeat(32),
      fundingTxId: '0x' + 'ef'.repeat(32),
      fundingCoinId: '0x' + 'cc'.repeat(32),
      fundingScript: 'RETURN TRUE',
      programId: DefaultEltooPaymentProgram.id,
      programVersion: DefaultEltooPaymentProgram.version,
      fundingAddress: '0x' + 'dd'.repeat(32),
      tokenId: '0x00',
      tokenScale: 0,
      totalValue: atoms('1000'),
      parties: [
        { partyId: 'alice', publicKeyDigest: '0x' + 'aa'.repeat(32), addressIndex: 0 },
        { partyId: 'bob', publicKeyDigest: '0x' + 'bb'.repeat(32), addressIndex: 1 },
      ],
      balances: { alice: atoms('600'), bob: atoms('400') },
      pendingHTLCs: [],
      currentSequence: 1,
      latestState: null,
      stateLog: [],
      status: 'active',
      channelType: 'direct',
      createdAt: 1_000,
      updatedAt: 1_000,
    };
    const context = {
      channels: new Map([[channel.channelId, channel]]),
      preparedPay: new Map(),
      coordinator: true,
      operations: {
        get: () => undefined,
        create: () => ({ operationId: 'op', status: 'pending' }),
        transition: () => ({ operationId: 'op', status: 'committed' }),
        listByStatus: () => [],
      },
      localParticipant: { partyId: 'alice', publicKeyDigest: '0x' + 'aa'.repeat(32), addressIndex: 0 },
      custodyMode: 'self',
    } as unknown as HostApiContext;

    context.consumedSigningLeaves = new Map();
    const methods = createHostMethods(context);
    expect(methods.has('omnia/preparePay')).toBe(true);
    expect(methods.has('omnia/submitPay')).toBe(true);

    const prepared = await methods.get('omnia/preparePay')!({
      operationId: 'prep-coordinator',
      channelId: channel.channelId,
      amount: '100',
    });
    expect(prepared).toMatchObject({ success: true, status: 'signature-required' });
  });

  it('rejects a submission whose channel moved since prepare (OMN-145)', async () => {
    const channel: OmniaChannel = {
      channelId: '0x' + 'ce'.repeat(32),
      fundingTxId: '0x' + 'ef'.repeat(32),
      fundingCoinId: '0x' + 'cc'.repeat(32),
      fundingScript: 'RETURN TRUE',
      programId: DefaultEltooPaymentProgram.id,
      programVersion: DefaultEltooPaymentProgram.version,
      fundingAddress: '0x' + 'dd'.repeat(32),
      tokenId: '0x00',
      tokenScale: 0,
      totalValue: atoms('1000'),
      parties: [
        { partyId: 'alice', publicKeyDigest: '0x' + 'aa'.repeat(32), addressIndex: 0 },
        { partyId: 'bob', publicKeyDigest: '0x' + 'bb'.repeat(32), addressIndex: 1 },
      ],
      balances: { alice: atoms('600'), bob: atoms('400') },
      pendingHTLCs: [],
      currentSequence: 1,
      latestState: null,
      stateLog: [],
      status: 'active',
      channelType: 'direct',
      createdAt: 1_000,
      updatedAt: 1_000,
    };
    const context = {
      channels: new Map([[channel.channelId, channel]]),
      preparedPay: new Map(),
      coordinator: true,
      operations: {
        get: () => undefined,
        create: () => ({ operationId: 'op', status: 'pending' }),
        transition: () => ({ operationId: 'op', status: 'committed' }),
        listByStatus: () => [],
      },
      localParticipant: { partyId: 'alice', publicKeyDigest: '0x' + 'aa'.repeat(32), addressIndex: 0 },
      custodyMode: 'self',
    } as unknown as HostApiContext;
    const methods = createHostMethods(context);

    await methods.get('omnia/preparePay')!({
      operationId: 'prep-stale',
      channelId: channel.channelId,
      amount: '100',
    });
    // A peer update lands before the wallet submits.
    context.channels.set(channel.channelId, {
      ...channel,
      currentSequence: 2,
      balances: { alice: atoms('500'), bob: atoms('500') },
    });

    await expect(methods.get('omnia/submitPay')!({
      operationId: 'submit-stale',
      preparedOperationId: 'prep-stale',
      intentSignature: '0x00',
      updateSignature: '0x00',
      settlementSignature: '0x00',
      updateIndices: { addressIndex: 0, l1: 0, l2: 0 },
      settlementIndices: { addressIndex: 0, l1: 0, l2: 1 },
    })).rejects.toThrow(/stale/);
    expect(context.channels.get(channel.channelId)!.currentSequence).toBe(2);
  });

  it('prepares requests, verifies wallet signatures, applies the state and sends it', async () => {
    const config = loadConfigFromEnv({ OMNIA_HOST_SEED: HEX_SEED, OMNIA_HOST_DB: dbPath });
    const signing = createHostSigning(config);
    const bob = createHostSigning(loadConfigFromEnv({
      OMNIA_HOST_SEED: BOB_SEED,
      OMNIA_HOST_DB: `${dbPath}.bob`,
    }));
    const channel: OmniaChannel = {
      channelId: '0x' + 'ab'.repeat(32),
      fundingTxId: '0x' + 'ef'.repeat(32),
      fundingCoinId: '0x' + 'cc'.repeat(32),
      fundingScript: 'RETURN TRUE',
      programId: DefaultEltooPaymentProgram.id,
      programVersion: DefaultEltooPaymentProgram.version,
      fundingAddress: '0x' + 'dd'.repeat(32),
      tokenId: '0x00',
      tokenScale: 0,
      totalValue: atoms('1000'),
      parties: [
        { partyId: 'alice', publicKeyDigest: signing.publicKeyDigest, addressIndex: 0 },
        { partyId: 'bob', publicKeyDigest: bob.publicKeyDigest, addressIndex: 0 },
      ],
      balances: { alice: atoms('600'), bob: atoms('400') },
      pendingHTLCs: [],
      currentSequence: 1,
      latestState: null,
      stateLog: [],
      status: 'active',
      channelType: 'direct',
      createdAt: 1_000,
      updatedAt: 1_000,
    };

    const sent: any[] = [];
    let onMessage: ((msg: any) => void) | undefined;
    const peer = {
      pubkey: 'bob',
      channelId: channel.channelId,
      sendMessage: jest.fn(async (msg: any) => {
        sent.push(msg);
        if (msg.type !== 'STATE_UPDATE') return;
        const payload = await cosignStateAck(bob, channel, msg.payload);
        setTimeout(() => onMessage?.({
          type: 'ACK',
          channelId: msg.channelId,
          nonce: msg.nonce,
          payload,
        }), 0);
      }),
      onMessage: jest.fn((cb: (msg: any) => void) => {
        onMessage = cb;
        return () => { onMessage = undefined; };
      }),
      onReconnected: jest.fn(() => () => {}),
      disconnect: jest.fn(),
      isConnected: jest.fn(() => true),
    };
    const context = {
      channels: new Map([[channel.channelId, channel]]),
      preparedPay: new Map(),
      operations: {
        get: () => undefined,
        create: () => ({ operationId: 'op', status: 'pending' }),
        transition: () => ({ operationId: 'op', status: 'committed' }),
        listByStatus: () => [],
      },
      signer: signing.signer,
      leaseProvider: signing.leaseProvider,
      chainProvider: {},
      localParticipant: { partyId: 'alice', publicKeyDigest: signing.publicKeyDigest, addressIndex: 0 },
      custodyMode: 'self',
      consumedSigningLeaves: new Map<string, string>(),
      swarm: { connectToPeer: jest.fn(async () => peer) },
    } as unknown as HostApiContext;

    const methods = createHostMethods(context);
    const prepared = await methods.get('omnia/preparePay')!({
      operationId: 'prep-pay-1',
      channelId: channel.channelId,
      amount: '100',
    });

    expect(prepared).toMatchObject({ success: true, status: 'signature-required' });
    const requests = (prepared as any).requests;
    const updateIndices = { addressIndex: 0, l1: 1, l2: 0 };
    const settlementIndices = { addressIndex: 0, l1: 2, l2: 0 };
    const intentSignature = await signing.signer.sign(signRequestPayload(requests.intent), updateIndices);
    const updateSignature = await signing.signer.sign(requests.update.digest, updateIndices);
    const settlementSignature = await signing.signer.sign(requests.settlement.digest, settlementIndices);

    const submitted = await methods.get('omnia/submitPay')!({
      operationId: 'submit-pay-1',
      preparedOperationId: 'prep-pay-1',
      intentSignature: hex(intentSignature),
      updateSignature: hex(updateSignature),
      updateIndices,
      settlementSignature: hex(settlementSignature),
      settlementIndices,
    });

    expect(submitted).toMatchObject({ success: true, channelId: channel.channelId, sequence: 2 });
    const updated = context.channels.get(channel.channelId)!;
    expect(updated.currentSequence).toBe(2);
    expect(updated.balances).toEqual({ alice: atoms('500'), bob: atoms('500') });
    // R2-CH-6: the persisted channel is the co-signed two-party state, not the
    // wallet's one-party package.
    expect(updated.latestState?.sequence).toBe(2);
    expect(Object.keys(updated.latestState?.signatures ?? {}).sort()).toEqual(['alice', 'bob']);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'STATE_UPDATE', channelId: channel.channelId });

    // Generic state update (balances / program transitions), same wallet flow.
    const preparedUpdate = await methods.get('omnia/prepareChannelUpdate')!({
      operationId: 'prep-update-1',
      channelId: channel.channelId,
      newBalances: { alice: '450', bob: '550' },
      memo: 'Rebalance',
    });
    const updateRequests = (preparedUpdate as any).requests;
    const updateIndices2 = { addressIndex: 0, l1: 3, l2: 0 };
    const settlementIndices2 = { addressIndex: 0, l1: 4, l2: 0 };
    const intentSignature2 = await signing.signer.sign(signRequestPayload(updateRequests.intent), updateIndices2);
    const updateSignature2 = await signing.signer.sign(updateRequests.update.digest, updateIndices2);
    const settlementSignature2 = await signing.signer.sign(updateRequests.settlement.digest, settlementIndices2);

    const submittedUpdate = await methods.get('omnia/submitChannelUpdate')!({
      operationId: 'submit-update-1',
      preparedOperationId: 'prep-update-1',
      intentSignature: hex(intentSignature2),
      updateSignature: hex(updateSignature2),
      updateIndices: updateIndices2,
      settlementSignature: hex(settlementSignature2),
      settlementIndices: settlementIndices2,
    });

    expect(submittedUpdate).toMatchObject({ success: true, sequence: 3 });
    expect(context.channels.get(channel.channelId)!.balances).toEqual({ alice: atoms('450'), bob: atoms('550') });
    expect(sent).toHaveLength(2);
  });

  it('OMN-049: rejects one leaf signing both the update and the settlement', async () => {
    const config = loadConfigFromEnv({ OMNIA_HOST_SEED: HEX_SEED, OMNIA_HOST_DB: dbPath });
    const signing = createHostSigning(config);
    const channel: OmniaChannel = {
      channelId: '0x' + '99'.repeat(32),
      fundingTxId: '0x' + '11'.repeat(32),
      fundingCoinId: '0x' + '22'.repeat(32),
      fundingScript: 'RETURN TRUE',
      programId: DefaultEltooPaymentProgram.id,
      programVersion: DefaultEltooPaymentProgram.version,
      fundingAddress: '0x' + 'dd'.repeat(32),
      tokenId: '0x00',
      tokenScale: 0,
      totalValue: atoms('1000'),
      parties: [
        { partyId: 'alice', publicKeyDigest: signing.publicKeyDigest, addressIndex: 0 },
        { partyId: 'bob', publicKeyDigest: '0x' + 'bb'.repeat(32), addressIndex: 1 },
      ],
      balances: { alice: atoms('600'), bob: atoms('400') },
      pendingHTLCs: [],
      currentSequence: 1,
      latestState: null,
      stateLog: [],
      status: 'active',
      channelType: 'direct',
      createdAt: 1_000,
      updatedAt: 1_000,
    };
    const context = {
      channels: new Map([[channel.channelId, channel]]),
      preparedPay: new Map(),
      operations: {
        get: () => undefined,
        create: () => ({ operationId: 'op', status: 'pending' }),
        transition: () => ({ operationId: 'op', status: 'committed' }),
        listByStatus: () => [],
      },
      signer: signing.signer,
      leaseProvider: signing.leaseProvider,
      chainProvider: {},
      localParticipant: { partyId: 'alice', publicKeyDigest: signing.publicKeyDigest, addressIndex: 0 },
      custodyMode: 'self',
      consumedSigningLeaves: new Map<string, string>(),
      swarm: { connectToPeer: jest.fn(async () => ({ sendMessage: jest.fn(), onMessage: () => () => undefined })) },
    } as unknown as HostApiContext;
    const methods = createHostMethods(context);
    const prepared = await methods.get('omnia/preparePay')!({
      operationId: 'prep-leaf-reuse',
      channelId: channel.channelId,
      amount: '1',
    });
    const requests = (prepared as any).requests;
    const indices = { addressIndex: 0, l1: 1, l2: 0 };
    const intentSignature = await signing.signer.sign(signRequestPayload(requests.intent), indices);
    const updateSignature = await signing.signer.sign(requests.update.digest, indices);
    const settlementSignature = await signing.signer.sign(requests.settlement.digest, indices);

    await expect(methods.get('omnia/submitPay')!({
      operationId: 'submit-leaf-reuse',
      preparedOperationId: 'prep-leaf-reuse',
      intentSignature: hex(intentSignature),
      updateSignature: hex(updateSignature),
      updateIndices: indices,
      settlementSignature: hex(settlementSignature),
      settlementIndices: indices,
    })).rejects.toThrow(/different WOTS leaves/);
  });
});
