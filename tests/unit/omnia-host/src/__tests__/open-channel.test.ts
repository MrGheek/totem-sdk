/**
 * OMN-176 — openChannel must only autonomously fund from the configured
 * funding key/address. A control-plane caller used to be able to name any
 * node-wallet coin (and its own pubkey) and obtain the funding signature.
 */

import { createHostMethods, type HostApiContext } from '../api/methods.js';
import { InProcessRoutingProvider } from '../router/routing-provider.js';

const ALICE = '0x' + 'aa'.repeat(32);
const POLICY_ADDRESS = 'Mx' + 'ff'.repeat(20);
const FOREIGN_ADDRESS = 'Mx' + 'ee'.repeat(20);
const POLICY_PUBKEY = '0x' + '01'.repeat(32);
const COIN_ID = '0x' + '11'.repeat(32);

function operationStore() {
  return {
    get: () => undefined,
    create: () => ({ operationId: 'op', status: 'pending' }),
    transition: () => ({ operationId: 'op', status: 'committed' }),
    listByStatus: () => [],
  };
}

function makeContext(options: {
  fundingAddress?: string;
  fundingPubkey?: string;
  coinAddress?: string;
  allowExplicitFundingSource?: boolean;
  getCoin?: (coinId: string) => Promise<unknown>;
} = {}) {
  const signer = { publicKeyDigest: ALICE, sign: jest.fn(async () => new Uint8Array(1088)) };
  const leaseProvider = {
    reserveKeyUse: jest.fn(async () => ({
      reservationId: 'lease-1',
      indices: { addressIndex: 0, l1: 0, l2: 0 },
      expiresAt: Date.now() + 1000,
    })),
    commitKeyUse: jest.fn(async () => undefined),
    burnReservation: jest.fn(async () => undefined),
  };
  const getCoins = jest.fn(async () => [{
    coinid: COIN_ID,
    amount: '1000',
    address: options.coinAddress ?? options.fundingAddress ?? POLICY_ADDRESS,
    tokenid: '0x00',
    spent: false,
  }]);
  const getCoin = jest.fn(options.getCoin ?? (async (coinId: string) => ({
    coinid: coinId,
    amount: '1000',
    address: options.coinAddress ?? options.fundingAddress ?? POLICY_ADDRESS,
    tokenid: '0x00',
    spent: false,
    mmrentry: '1',
    created: '1',
  })));
  const context = {
    channels: new Map(),
    operations: operationStore(),
    routing: new InProcessRoutingProvider(),
    signer,
    leaseProvider,
    fundingAddress: options.fundingAddress,
    fundingPubkey: options.fundingPubkey,
    allowExplicitFundingSource: options.allowExplicitFundingSource,
    localParticipant: {
      partyId: 'alice',
      publicKeyDigest: ALICE,
      addressIndex: 0,
      settlementAddress: options.fundingAddress ?? POLICY_ADDRESS,
    },
    chainProvider: {
      getCoins,
      getCoin,
      getTip: async () => ({ block: 10, hash: '0x' + '99'.repeat(32) }),
      getAddressInfo: async () => ({ publickey: POLICY_PUBKEY, script: 'RETURN TRUE' }),
      exportCoin: async (coinId: string) => ({ coinId, data: '0x' + '02'.repeat(10) }),
      broadcastTxPoW: jest.fn(),
    },
  } as unknown as HostApiContext;
  return { context, getCoin, getCoins };
}

const OPEN = {
  remotePartyId: 'bob',
  remotePublicKeyDigest: '0x' + 'bb'.repeat(32),
  remoteAddressIndex: 1,
  remoteSettlementAddress: '0x' + '55'.repeat(32),
  localAmount: '600',
  remoteAmount: '400',
};

describe('OMN-176 openChannel funding policy', () => {
  it('refuses a funding coin owned by a foreign address', async () => {
    const { context } = makeContext({
      fundingAddress: POLICY_ADDRESS,
      fundingPubkey: POLICY_PUBKEY,
      coinAddress: FOREIGN_ADDRESS,
    });
    const methods = createHostMethods(context);

    await expect(methods.get('totem_omniaOpenChannel')!({
      ...OPEN,
      operationId: 'open-foreign-coin',
      fundingCoinId: COIN_ID,
    })).rejects.toThrow(/not owned by the configured funding address/);
  });

  it('refuses a fundingAddress override that is not the configured one', async () => {
    const { context } = makeContext({ fundingAddress: POLICY_ADDRESS });
    const methods = createHostMethods(context);

    await expect(methods.get('totem_omniaOpenChannel')!({
      ...OPEN,
      operationId: 'open-foreign-address',
      fundingAddress: FOREIGN_ADDRESS,
    })).rejects.toThrow(/not the configured funding address/);
  });

  it('refuses a mismatched fundingPubkey', async () => {
    const { context, getCoin } = makeContext({
      fundingAddress: POLICY_ADDRESS,
      fundingPubkey: POLICY_PUBKEY,
    });
    const methods = createHostMethods(context);

    await expect(methods.get('totem_omniaOpenChannel')!({
      ...OPEN,
      operationId: 'open-foreign-key',
      fundingCoinId: COIN_ID,
      fundingPubkey: '0x' + '02'.repeat(32),
    })).rejects.toThrow(/not the configured funding key/);
    // Refused before any signing path touches the chain.
    expect(getCoin).not.toHaveBeenCalled();
  });

  it('refuses an explicit coin when no funding policy is configured', async () => {
    const { context } = makeContext({
      fundingAddress: undefined,
      fundingPubkey: undefined,
      coinAddress: POLICY_ADDRESS,
    });
    // No settlementAddress fallback either: simulate a bare host.
    (context as any).localParticipant = { partyId: 'alice', publicKeyDigest: ALICE, addressIndex: 0 };
    const methods = createHostMethods(context);

    await expect(methods.get('totem_omniaOpenChannel')!({
      ...OPEN,
      operationId: 'open-no-policy',
      fundingCoinId: COIN_ID,
    })).rejects.toThrow(/no funding policy is configured/);
  });

  it('accepts a coin owned by the configured funding address', async () => {
    const { context } = makeContext({
      fundingAddress: POLICY_ADDRESS,
      fundingPubkey: POLICY_PUBKEY,
      coinAddress: POLICY_ADDRESS,
    });
    const methods = createHostMethods(context);

    let error: unknown;
    try {
      await methods.get('totem_omniaOpenChannel')!({
        ...OPEN,
        operationId: 'open-matching-coin',
        fundingCoinId: COIN_ID,
      });
    } catch (err) {
      error = err;
    }
    // The rest of the opening may not complete in a unit test, but the funding
    // policy must not be what stopped it.
    expect(String(error ?? '')).not.toMatch(/configured funding|no funding policy/);
  });

  it('keeps the default selection path when the caller names no source', async () => {
    const { context, getCoins } = makeContext({ fundingAddress: POLICY_ADDRESS });
    const methods = createHostMethods(context);

    let error: unknown;
    try {
      await methods.get('totem_omniaOpenChannel')!({
        ...OPEN,
        operationId: 'open-default',
      });
    } catch (err) {
      error = err;
    }
    expect(getCoins).toHaveBeenCalled();
    expect(String(error ?? '')).not.toMatch(/configured funding|no funding policy/);
  });

  it('honours an explicit per-call capability when the operator opts in', async () => {
    const { context } = makeContext({
      fundingAddress: POLICY_ADDRESS,
      fundingPubkey: POLICY_PUBKEY,
      coinAddress: FOREIGN_ADDRESS,
      allowExplicitFundingSource: true,
    });
    const methods = createHostMethods(context);

    let error: unknown;
    try {
      await methods.get('totem_omniaOpenChannel')!({
        ...OPEN,
        operationId: 'open-capability',
        fundingCoinId: COIN_ID,
      });
    } catch (err) {
      error = err;
    }
    expect(String(error ?? '')).not.toMatch(/configured funding|no funding policy/);
  });
});
