/**
 * End-to-end: real control server + env-seeded signer.
 *
 * Boots createOmniaHost with a real JSON-RPC/WebSocket control server on an
 * ephemeral port, an injected MinimalChainProvider mock, and a signer derived
 * from OMNIA_HOST_SEED. Exercises openChannel → pay → settle over HTTP JSON-RPC.
 */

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

import http from 'node:http';
import { createOmniaHost } from '../lifecycle.js';
import { acceptChannel, signInitialChannelState } from '@totemsdk/omnia';
import { createHostSigning } from '../signing.js';
import { loadConfigFromEnv } from '../config.js';

const HEX_SEED = '0x' + 'ab'.repeat(32);

function rpcCall(port: number, method: string, params: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/rpc',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (payload.error) reject(new Error(payload.error.message));
        else resolve(payload.result);
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('omnia-host end-to-end (real control server)', () => {
  it('openChannel → pay → settle with an env-seeded signer', async () => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const config = loadConfigFromEnv({
      OMNIA_HOST_SEED: HEX_SEED,
      OMNIA_HOST_PORT: String(port),
      OMNIA_HOST_DB: `/tmp/omnia-host-e2e-${port}.sqlite`,
      OMNIA_LOCAL_PARTY_ID: 'alice',
      OMNIA_LOCAL_ADDRESS_INDEX: '0',
    });
    const signing = createHostSigning(config);
    const bobSigning = createHostSigning(loadConfigFromEnv({
      OMNIA_HOST_SEED: '0x' + 'cd'.repeat(32),
      OMNIA_HOST_DB: `/tmp/omnia-host-e2e-bob-${port}.sqlite`,
      OMNIA_LOCAL_ADDRESS_INDEX: '1',
    }));

    // Bob's own lease provider: the host lease is bound to alice's address slot.
    let bobSlot = 0;
    const bobLease = {
      reserveKeyUse: jest.fn(async () => ({
        reservationId: `bob-res-${++bobSlot}`,
        indices: { addressIndex: 1, l1: bobSlot, l2: 0 },
        expiresAt: Date.now() + 60_000,
      })),
      commitKeyUse: jest.fn(async () => undefined),
      burnReservation: jest.fn(async () => undefined),
    } as any;

    const chainProvider = {
      broadcastTxPoW: jest.fn(async () => ({ txpowid: '0xtxpow-e2e' })),
      getCoin: jest.fn(async (id: string) => ({
        coinId: id,
        // OMN-176: the funding coin is owned by the configured funding address.
        address: '0x' + '44'.repeat(32),
        amount: '1000000',
        tokenid: '0x00',
        spent: false,
        mmrentry: 1,
      })),
      // OMN-172: a settle is only closed once the transaction is included.
      getTip: jest.fn(async () => ({ block: 10, hash: '0x' + '99'.repeat(32) })),
      getTransaction: jest.fn(async (txpowid: string) => ({
        txpowid,
        block: 5,
        inputs: [],
        outputs: [],
      })),
      getToken: jest.fn(async (tokenId: string) => ({ tokenId, name: { name: 'Test' }, amount: '0', script: 'RETURN TRUE' })),
    };

    const host = createOmniaHost(config, {
      channelStore: new Map(),
      operationStore: {
        get: () => undefined,
        create: () => ({ operationId: 'x', status: 'pending' }),
        transition: () => ({ operationId: 'x', status: 'committed' }),
        listByStatus: () => [],
        close: jest.fn(async () => undefined),
      } as any,
      allowLocalOnlyPay: true,
      swarm: {
        advertise: jest.fn(),
        connectToPeer: jest.fn(async (_pubkey: string, channelId: string) => {
          let cb: ((msg: any) => void) | undefined;
          let last: any;
          const deliver = async () => {
            if (!cb || !last) return;
            let reply: any = { type: 'ACK', channelId: last.channelId };
            if (last.type === 'CHANNEL_OPEN_COSIGN') {
              const { proposal } = last.payload as { proposal: import('@totemsdk/omnia').ChannelProposal };
              const bobChannel = await acceptChannel(proposal, undefined, 0, {
                allowShortContestDelay: true,
                localPublicKeyDigest: bobSigning.publicKeyDigest,
                localSettlementAddress: '0x' + '55'.repeat(32),
              });
              const partial = await signInitialChannelState(
                { ...bobChannel, localSigner: bobSigning.signer },
                bobLease,
                bobSigning.signer,
              );
              reply = { type: 'CHANNEL_OPEN_COSIGN_REPLY', channelId: last.channelId, nonce: last.nonce, payload: { partial } };
            }
            if (last.type === 'SETTLEMENT_PROPOSAL') {
              const digest = Buffer.from(String(last.payload.digestHex).replace(/^0x/, ''), 'hex');
              const signature = await bobSigning.signer.sign(digest, { addressIndex: 1, l1: 5, l2: 0 });
              reply = { type: 'ACK', channelId: last.channelId, payload: { partyId: 'bob', signature: '0x' + Buffer.from(signature).toString('hex') } };
            }
            setTimeout(() => cb?.(reply), 0);
          };
          return {
            pubkey: 'peer',
            channelId,
            sendMessage: jest.fn(async (msg: any) => { last = msg; await deliver(); }),
            onMessage: jest.fn((f: (msg: any) => void) => { cb = f; void deliver(); return () => { cb = undefined; }; }),
            disconnect: jest.fn(),
            isConnected: jest.fn(() => true),
          };
        }),
        listenForChannels: jest.fn(() => jest.fn()),
        broadcast: jest.fn(),
        close: jest.fn(async () => undefined),
      } as any,
      chainProvider: chainProvider as any,
      signer: signing.signer,
      leaseProvider: signing.leaseProvider,
      identity: { address: signing.address, publicKeyDigest: signing.publicKeyDigest },
      localParticipant: {
        partyId: 'alice',
        publicKeyDigest: signing.publicKeyDigest,
        addressIndex: 0,
        settlementAddress: '0x' + '44'.repeat(32),
      },
    });

    await host.start();
    try {
      const whoami = await rpcCall(port, 'totem_omniaWhoami', {});
      expect(whoami).toMatchObject({ address: signing.address, publicKeyDigest: signing.publicKeyDigest });

      const opened = await rpcCall(port, 'totem_omniaOpenChannel', {
        operationId: 'e2e-open',
        remotePartyId: 'bob',
        remotePublicKeyDigest: bobSigning.publicKeyDigest,
        remoteAddressIndex: 1,
        remoteSettlementAddress: '0x' + '55'.repeat(32),
        localAmount: '600',
        remoteAmount: '400',
        fundingCoinId: '0x' + 'aa'.repeat(32),
        fundingWitnessHex: '0x0909',
      });
      expect(opened).toMatchObject({ success: true });
      const channelId = opened.channelId as string;
      expect(channelId).toBeTruthy();

      // Simulate on-chain funding confirmation: activate the channel.
      const stored = host.channels!.get(channelId)!;
      host.channels!.set(channelId, { ...stored, status: 'active' });

      const paid = await rpcCall(port, 'totem_omniaPay', {
        operationId: 'e2e-pay',
        channelId,
        amount: '100',
      });
      expect(paid).toMatchObject({ success: true, sequence: 1 });

      const settled = await rpcCall(port, 'totem_omniaSettle', {
        operationId: 'e2e-settle',
        channelId,
        broadcastProofs: {
          coinProofs: ['0x010203'],
          scriptProofs: ['0x040506'],
        },
      });
      expect(settled).toMatchObject({ success: true });
      expect(chainProvider.broadcastTxPoW).toHaveBeenCalled();
    } finally {
      await host.close();
    }
  }, 60000);
});
