/**
 * Cooperative close must work for the default deployment shape, where neither
 * party carries an explicit `settlementAddress`.
 *
 * Regression: the settlement builders were handed
 * `party.settlementAddress ?? party.publicKeyDigest`. A digest is a SIGNEDBY
 * identity, not a spendable address, so `resolveSettlementAddresses` rejected
 * the map and `prepareSettle` threw before signing — cooperative close was
 * impossible for every channel opened without settlement addresses.
 */

import os from 'node:os';
import {
  DefaultEltooPaymentProgram,
  canonicalSettlementAddress,
  resolveSettlementAddresses,
  type OmniaChannel,
} from '@totemsdk/omnia';
import { loadConfigFromEnv } from '../config.js';
import { createHostSigning } from '../signing.js';
import { createHostMethods, type HostApiContext } from '../api/methods.js';

jest.setTimeout(60_000);

const HEX_SEED = '0x' + 'ab'.repeat(32);
const dbPath = `${os.tmpdir()}/omnia-settle-address-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`;

describe('cooperative close without settlement addresses', () => {
  it('rejects the raw-digest fallback the handlers used to build', () => {
    const parties = [
      { partyId: 'alice', publicKeyDigest: '0x' + '11'.repeat(32), addressIndex: 0 },
      { partyId: 'bob', publicKeyDigest: '0x' + '22'.repeat(32), addressIndex: 1 },
    ];
    const digestMap = Object.fromEntries(
      parties.map((party) => [party.partyId, party.settlementAddress ?? party.publicKeyDigest]),
    );
    // This is the expression that made every default deployment unsettleable.
    expect(() => resolveSettlementAddresses(parties, digestMap)).toThrow(/does not match/);

    // The canonical map is accepted and yields spendable addresses.
    const canonical = Object.fromEntries(
      parties.map((party) => [party.partyId, canonicalSettlementAddress(party)]),
    );
    expect(resolveSettlementAddresses(parties, canonical)).toEqual(canonical);
    for (const party of parties) {
      expect(canonical[party.partyId]).not.toBe(party.publicKeyDigest);
    }
  });

  it('prepareSettle succeeds when neither party has a settlement address', async () => {
    const config = loadConfigFromEnv({ OMNIA_HOST_SEED: HEX_SEED, OMNIA_HOST_DB: dbPath });
    const signing = createHostSigning(config);
    const bobSigning = createHostSigning(loadConfigFromEnv({
      OMNIA_HOST_SEED: '0x' + 'cd'.repeat(32),
      OMNIA_HOST_DB: `${dbPath}.bob`,
      OMNIA_LOCAL_ADDRESS_INDEX: '1',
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
      totalValue: 1000n,
      parties: [
        // Deliberately no settlementAddress on either party.
        { partyId: 'alice', publicKeyDigest: signing.publicKeyDigest, addressIndex: 0 },
        { partyId: 'bob', publicKeyDigest: bobSigning.publicKeyDigest, addressIndex: 1 },
      ],
      balances: { alice: 600n, bob: 400n },
      pendingHTLCs: [],
      currentSequence: 1,
      onChainSequence: 0,
      latestState: null,
      stateLog: [],
      status: 'active',
      channelType: 'direct',
      createdAt: 1_000,
      updatedAt: 1_000,
    };

    let onMessage: ((msg: any) => void) | undefined;
    const hex = (u8: Uint8Array) => '0x' + Buffer.from(u8).toString('hex');
    const peer = {
      pubkey: bobSigning.publicKeyDigest,
      channelId: channel.channelId,
      sendMessage: jest.fn(async (msg: any) => {
        if (msg.type === 'SETTLEMENT_PROPOSAL') {
          const digest = Buffer.from(String(msg.payload.digestHex).replace(/^0x/, ''), 'hex');
          const signature = await bobSigning.signer.sign(digest, { addressIndex: 1, l1: 5, l2: 0 });
          setTimeout(() => onMessage?.({
            type: 'ACK',
            channelId: msg.channelId,
            nonce: msg.nonce,
            payload: { partyId: 'bob', signature: hex(signature) },
          }), 0);
        }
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
      preparedSettle: new Map(),
      operations: {
        get: () => undefined,
        create: () => ({ operationId: 'op', status: 'pending' }),
        transition: () => ({ operationId: 'op', status: 'committed' }),
        listByStatus: () => [],
      },
      signer: signing.signer,
      leaseProvider: signing.leaseProvider,
      chainProvider: {
        submitTransaction: jest.fn(async () => ({ success: true, txpowid: 'tx-settle' })),
        getTip: async () => ({ block: 42, hash: '0x' + '99'.repeat(32) }),
        getTransaction: async (txpowid: string) => ({ txpowid, block: 41, inputs: [], outputs: [] }),
      },
      localParticipant: { partyId: 'alice', publicKeyDigest: signing.publicKeyDigest, addressIndex: 0 },
      custodyMode: 'self',
      swarm: { connectToPeer: jest.fn(async () => peer) },
    } as unknown as HostApiContext;

    const methods = createHostMethods(context);
    const prepared = await methods.get('omnia/prepareSettle')!({
      operationId: 'prep-settle-noaddr',
      channelId: channel.channelId,
    });

    expect(prepared).toMatchObject({ success: true, status: 'signature-required' });
    // The settlement proposal actually reached the counterparty, which means the
    // address map resolved instead of throwing before the send.
    expect(peer.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'SETTLEMENT_PROPOSAL' }),
    );
  });
});
