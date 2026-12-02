/**
 * R2-SIGN-3 — `createRelayOmniaClient` must wire the wallet's signing material
 * into the inbound integration.
 *
 * The integration used to be constructed with `{}`: no signer, no lease
 * provider, no settlement address and no replay store. It could only observe, so
 * a relay wallet never co-signed an inbound STATE_UPDATE and enforced none of
 * the proposal/settlement bindings.
 */

const mockCreateOmniaIntegration = jest.fn(() => jest.fn());

jest.mock('../integration.js', () => ({
  createOmniaIntegration: mockCreateOmniaIntegration,
}));

import { createRelayOmniaClient } from '../relay-client.js';
import type { OmniaSwarm } from '../messaging-types.js';

function fakeSwarm(): OmniaSwarm {
  return {
    advertise: jest.fn(),
    connectToPeer: jest.fn(async () => ({}) as never),
    listenForChannels: jest.fn(() => () => {}),
    broadcast: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
  };
}

const localParticipant = {
  partyId: 'p1',
  publicKeyDigest: '0x' + '11'.repeat(32),
  addressIndex: 0,
  settlementAddress: '0x' + 'aa'.repeat(32),
};
const signer = { publicKeyDigest: localParticipant.publicKeyDigest, sign: jest.fn() };
const leaseProvider = { reserveKeyUse: jest.fn(), commitKeyUse: jest.fn(), burnReservation: jest.fn() };
const chainProvider = { getCoins: jest.fn() };

beforeEach(() => jest.clearAllMocks());

describe('R2-SIGN-3 relay integration wiring', () => {
  it('passes the wallet signer, lease provider, chain provider and settlement address', () => {
    const client = createRelayOmniaClient({
      swarm: fakeSwarm(),
      localParticipant,
      signer: signer as never,
      leaseProvider: leaseProvider as never,
      chainProvider: chainProvider as never,
    });

    expect(mockCreateOmniaIntegration).toHaveBeenCalledTimes(1);
    const config = mockCreateOmniaIntegration.mock.calls[0][2] as Record<string, unknown>;
    expect(config.signer).toBe(signer);
    expect(config.leaseProvider).toBe(leaseProvider);
    expect(config.chainProvider).toBe(chainProvider);
    expect(config.localSettlementAddress).toBe(localParticipant.settlementAddress);
    void client.close();
  });

  it('merges host integration configuration (policy, lock, replay stores)', () => {
    const coSignPolicy = { authorize: () => ({ allowed: true }) };
    const withChannelLock = async (_channelId: string, run: () => Promise<void>) => run();
    const client = createRelayOmniaClient({
      swarm: fakeSwarm(),
      signer: signer as never,
      leaseProvider: leaseProvider as never,
      integration: { coSignPolicy, withChannelLock },
    });

    const config = mockCreateOmniaIntegration.mock.calls[0][2] as Record<string, unknown>;
    expect(config.coSignPolicy).toBe(coSignPolicy);
    expect(config.withChannelLock).toBe(withChannelLock);
    void client.close();
  });

  it('does not build an inbound integration when autoAccept is off', () => {
    createRelayOmniaClient({ swarm: fakeSwarm(), autoAccept: false, signer: signer as never });
    expect(mockCreateOmniaIntegration).not.toHaveBeenCalled();
  });
});
