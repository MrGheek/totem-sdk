/**
 * omnia-pool live execution ports (RFC-035 B5 / RFC-038).
 */

import { proposeSettlement } from '@totemsdk/omnia';
import type { ChannelSigner, OmniaChannel } from '@totemsdk/omnia';
import { createOmniaPoolLivePorts } from '../live-ports.js';

// OMN-189: the settlement must be handed verified broadcast proofs, and it must
// not be called at all when those proofs cannot be built (no lease is burned).
jest.mock('@totemsdk/omnia', () => {
  const actual = jest.requireActual('@totemsdk/omnia');
  return { ...actual, proposeSettlement: jest.fn() };
});

const signer = { publicKeyDigest: '0x' + 'aa'.repeat(32), sign: jest.fn(async () => new Uint8Array(64)) } as ChannelSigner;

describe('createOmniaPoolLivePorts', () => {
  const ports = createOmniaPoolLivePorts({ signer, leaseProvider: {} as never });

  it('mints a VTXO through the vtxo port', async () => {
    const pool = await ports.vtxo.createPool({
      poolId: 'p1',
      operator: '0x' + '11'.repeat(32),
      tokenId: '0x00',
      totalCapacity: '1000',
      nonce: 'n1',
    });
    expect(pool.poolId).toBeTruthy();

    const result = await ports.vtxo.mintVtxo(pool, { owner: '0x' + '22'.repeat(32), amount: 100n, nonce: 'n2' });
    expect(result.vtxo.amount).toBe(100n);
    expect(result.vtxo.poolId).toBe(pool.poolId);
  });

  it('delegates the router port to @totemsdk/omnia-router', () => {
    const graph = ports.router.createChannelGraph();
    ports.router.addChannel(graph, {
      channelId: 'c1',
      from: 'alice',
      to: 'bob',
      tokenId: '0x00',
      availableBalance: 1000n,
      htlcCapacity: 1000n,
      feeRate: 0n,
    });
    const route = ports.router.findRoute(graph, 'alice', 'bob', 100n, '0x00');
    expect(route).toBeDefined();
    expect(route!.hops.length).toBeGreaterThanOrEqual(1);
  });

  describe('OMN-189 — chain-configured settlement', () => {
    const channel = {
      channelId: 'ch-1',
      fundingCoinId: '0xFUND',
      fundingScript: 'RETURN TRUE',
      tokenId: '0x00',
      status: 'active',
    } as unknown as OmniaChannel;

    beforeEach(() => {
      (proposeSettlement as jest.Mock).mockReset();
      (proposeSettlement as jest.Mock).mockResolvedValue({
        settlementPayload: { settlementId: 's-1' },
        partialState: {},
      });
    });

    it('passes verified coin/script proofs derived from the chain provider', async () => {
      const chainProvider = {
        exportCoin: jest.fn(async () => ({ data: '0xaabb' })),
      };
      const leaseProvider = { reserveKeyUse: jest.fn() };
      const livePorts = createOmniaPoolLivePorts({
        signer,
        leaseProvider: leaseProvider as never,
        chainProvider: chainProvider as never,
      });

      const payload = await livePorts.omnia.proposeSettlement(channel);

      expect(payload).toEqual({ settlementId: 's-1' });
      expect(chainProvider.exportCoin).toHaveBeenCalledWith('0xFUND');
      expect(proposeSettlement).toHaveBeenCalledWith(
        channel,
        leaseProvider,
        expect.objectContaining({
          signer,
          chainProvider,
          broadcastProofs: {
            coinProofs: [Uint8Array.from([0xaa, 0xbb])],
            scriptProofs: [expect.any(Uint8Array)],
          },
        }),
      );
      // No signature was requested by the pool port itself.
      expect(signer.sign).not.toHaveBeenCalled();
    });

    it('fails before proposing (and before any lease) when coin proofs are unavailable', async () => {
      const leaseProvider = { reserveKeyUse: jest.fn() };
      const livePorts = createOmniaPoolLivePorts({
        signer,
        leaseProvider: leaseProvider as never,
        // A provider that cannot export coin proofs.
        chainProvider: {} as never,
      });

      await expect(livePorts.omnia.proposeSettlement(channel)).rejects.toThrow(/coin proofs/);
      await expect(livePorts.omnia.closeChannel(channel)).rejects.toThrow(/coin proofs/);
      expect(proposeSettlement).not.toHaveBeenCalled();
      expect(leaseProvider.reserveKeyUse).not.toHaveBeenCalled();
    });

    it('fails before proposing when the chain has no proof for the channel coin', async () => {
      const livePorts = createOmniaPoolLivePorts({
        signer,
        leaseProvider: { reserveKeyUse: jest.fn() } as never,
        chainProvider: { exportCoin: jest.fn(async () => null) } as never,
      });

      await expect(livePorts.omnia.closeChannel(channel)).rejects.toThrow(/no coin proof/);
      expect(proposeSettlement).not.toHaveBeenCalled();
    });

    it('keeps the no-chain-provider settlement path working', async () => {
      const leaseProvider = { reserveKeyUse: jest.fn() };
      const livePorts = createOmniaPoolLivePorts({
        signer,
        leaseProvider: leaseProvider as never,
      });

      const payload = await livePorts.omnia.proposeSettlement(channel);

      expect(payload).toEqual({ settlementId: 's-1' });
      expect(proposeSettlement).toHaveBeenCalledWith(channel, leaseProvider, { signer });
    });
  });
});
