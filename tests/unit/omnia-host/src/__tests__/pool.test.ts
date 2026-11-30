/**
 * Omnia liquidity-pool host API — create, deposit, allocate, release,
 * withdraw, approve and payout.
 */

import os from 'node:os';
import { loadConfigFromEnv } from '../config.js';
import { createHostSigning } from '../signing.js';
import { createHostMethods, type HostApiContext } from '../api/methods.js';

const HEX_SEED = '0x' + 'ab'.repeat(32);
const dbPath = `${os.tmpdir()}/omnia-pool-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`;

describe('pool host API', () => {
  it('runs the full liquidity lifecycle and roots the payout', async () => {
    const signing = createHostSigning(loadConfigFromEnv({ OMNIA_HOST_SEED: HEX_SEED, OMNIA_HOST_DB: dbPath }));
    const context = {
      channels: new Map(),
      pools: new Map(),
      poolPositions: new Map(),
      operations: {
        get: () => undefined,
        create: () => ({ operationId: 'op', status: 'pending' }),
        transition: () => ({ operationId: 'op', status: 'committed' }),
        listByStatus: () => [],
      },
      signer: signing.signer,
      leaseProvider: signing.leaseProvider,
      localParticipant: { partyId: 'operator', publicKeyDigest: signing.publicKeyDigest, addressIndex: 0 },
      chainProvider: {
        getCoin: jest.fn(async () => ({
          coinid: '0x' + '11'.repeat(32),
          amount: '100000',
          address: 'MxLP',
          tokenid: '0x00',
          spent: false,
          mmrentry: '1',
          created: '1',
        })),
        getTip: async () => ({ block: 10, hash: '0x01' }),
      },
      custodyMode: 'self',
      allocationRecoveryVerifier: async ({ evidenceRef, recoveredAmount, amount }) =>
        evidenceRef === 'channel-close-tx' && recoveredAmount >= amount
          ? { valid: true }
          : { valid: false, reason: 'no recovered capital for this evidence' },
      settlementVerifier: {
        verifySettlement: async ({ settlement, amount, recipientAddress, poolId, positionId, withdrawalId }) => {
          const evidence = settlement as {
            status?: string; evidenceRef?: string; amount?: string;
            recipientAddress?: string; poolId?: string; positionId?: string; withdrawalId?: string;
          };
          // R4: the host must derive the binding from stored state (atoms),
          // never from caller-supplied settlement fields.
          const bound = evidence.amount === amount.toString()
            && evidence.recipientAddress === recipientAddress
            && evidence.poolId === poolId
            && evidence.positionId === positionId
            && evidence.withdrawalId === withdrawalId;
          return {
            valid: evidence.status === 'confirmed' && Boolean(evidence.evidenceRef) && bound,
            reason: bound ? 'verified' : 'settlement binding was not derived locally',
          };
        },
      },
    } as unknown as HostApiContext;
    const methods = createHostMethods(context);

    await methods.get('omnia/createLiquidityPool')!({
      poolId: 'pool-1',
      operatorAddress: 'MxOPERATOR',
      tokenId: '0x00',
      purpose: 'omnia-channel-capital',
      poolType: 'community-pool',
      capacity: '1000000',
      feePolicy: { feeModel: 'pro-rata', lpFeeBps: 50, operatorFeeBps: 10 },
    });
    const deposited = await methods.get('omnia/depositToPool')!({
      poolId: 'pool-1',
      lpAddress: 'MxLP',
      amount: '100000',
      purpose: 'omnia-channel-capital',
      underlyingUtxoRef: '0x' + '11'.repeat(32),
    });
    const positionId = (deposited as any).position.positionId;
    expect(deposited).toMatchObject({ success: true });

    // OMN-033: the same funding coin cannot back a second active commitment.
    await expect(methods.get('omnia/depositToPool')!({
      poolId: 'pool-1',
      lpAddress: 'MxLP',
      amount: '1000',
      purpose: 'omnia-channel-capital',
      underlyingUtxoRef: '0x' + '11'.repeat(32),
    })).rejects.toThrow(/already committed/);

    const allocated = await methods.get('omnia/allocatePoolCapital')!({
      positionId,
      amount: '50000',
      allocationType: 'manual-reserve',
      purpose: 'community-liquidity',
      target: { type: 'reserve', purpose: 'contingency' },
    });
    expect(allocated).toMatchObject({ success: true, position: { allocatedAmount: '50000' } });

    const released = await methods.get('omnia/releasePoolAllocation')!({
      positionId,
      recovery: { evidenceRef: 'channel-close-tx', recoveredAmount: (10n ** 60n).toString() },
    });
    expect(released).toMatchObject({ success: true, position: { allocatedAmount: '0' } });

    await methods.get('omnia/withdrawPool')!({
      positionId,
      amount: '1000',
      recipientAddress: 'MxLP',
    });
    const approved = await methods.get('omnia/approvePoolWithdrawal')!({ positionId });
    expect(approved).toMatchObject({ success: true, intent: { status: 'approved' } });

    const paid = await methods.get('omnia/executePoolPayout')!({
      positionId,
      recipientAddress: 'MxLP',
      settlement: { status: 'confirmed', evidenceRef: 'indexer', txpowId: 'tx-pool' },
      signIndices: { addressIndex: 0, l1: 0, l2: 0 },
    });
    expect(paid).toMatchObject({ success: true, position: { amount: '99000' } });
    expect((paid as any).signedTransition).toBeDefined();
  });

  it('OMN-030: rejects a funding coin that is not owned by the claimed LP', async () => {
    const signing = createHostSigning(loadConfigFromEnv({ OMNIA_HOST_SEED: HEX_SEED, OMNIA_HOST_DB: `${dbPath}-owner` }));
    const context = {
      channels: new Map(),
      pools: new Map(),
      poolPositions: new Map(),
      operations: {
        get: () => undefined,
        create: () => ({ operationId: 'op', status: 'pending' }),
        transition: () => ({ operationId: 'op', status: 'committed' }),
        listByStatus: () => [],
      },
      signer: signing.signer,
      leaseProvider: signing.leaseProvider,
      localParticipant: { partyId: 'operator', publicKeyDigest: signing.publicKeyDigest, addressIndex: 0 },
      chainProvider: {
        getCoin: jest.fn(async () => ({
          coinid: '0x' + '22'.repeat(32),
          amount: '100000',
          address: 'MxSOMEONE_ELSE',
          tokenid: '0x00',
          spent: false,
          mmrentry: '1',
        })),
      },
      custodyMode: 'self',
    } as unknown as HostApiContext;
    const methods = createHostMethods(context);
    await methods.get('omnia/createLiquidityPool')!({
      poolId: 'pool-owner',
      operatorAddress: 'MxOPERATOR',
      tokenId: '0x00',
      purpose: 'omnia-channel-capital',
      poolType: 'community-pool',
      capacity: '1000000',
      feePolicy: { feeModel: 'pro-rata', lpFeeBps: 50, operatorFeeBps: 10 },
    });

    await expect(methods.get('omnia/depositToPool')!({
      poolId: 'pool-owner',
      lpAddress: 'MxLP',
      amount: '100000',
      purpose: 'omnia-channel-capital',
      underlyingUtxoRef: '0x' + '22'.repeat(32),
    })).rejects.toThrow(/claimed LP|owner|verification/i);
  });
 });

// ─────────────────────────────────────────────────────────────────────────────
// OMN-178 — pool registry mutations are serialized per pool, with a CAS
// ─────────────────────────────────────────────────────────────────────────────

describe('OMN-178 pool registry concurrency', () => {
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  function poolContext(getCoinDelayMs: number, mutateDuringVerify?: () => void) {
    const signing = createHostSigning(loadConfigFromEnv({
      OMNIA_HOST_SEED: HEX_SEED,
      OMNIA_HOST_DB: `${dbPath}-concurrency`,
    }));
    const coins: Record<string, { address: string; amount: string }> = {
      ['0x' + '11'.repeat(32)]: { address: 'MxLP1', amount: '100000' },
      ['0x' + '22'.repeat(32)]: { address: 'MxLP2', amount: '100000' },
    };
    const context = {
      channels: new Map(),
      pools: new Map(),
      poolPositions: new Map(),
      operations: {
        get: () => undefined,
        create: () => ({ operationId: 'op', status: 'pending' }),
        transition: () => ({ operationId: 'op', status: 'committed' }),
        listByStatus: () => [],
      },
      signer: signing.signer,
      leaseProvider: signing.leaseProvider,
      localParticipant: { partyId: 'operator', publicKeyDigest: signing.publicKeyDigest, addressIndex: 0 },
      chainProvider: {
        getCoin: jest.fn(async (coinId: string) => {
          // Awaiting chain evidence between the registry read and write is the
          // window OMN-178 exploited.
          await delay(getCoinDelayMs);
          mutateDuringVerify?.();
          const coin = coins[coinId];
          return coin
            ? {
                coinid: coinId,
                amount: coin.amount,
                address: coin.address,
                tokenid: '0x00',
                spent: false,
                mmrentry: '1',
                created: '1',
              }
            : null;
        }),
        getTip: async () => ({ block: 10, hash: '0x01' }),
      },
      custodyMode: 'self',
    } as unknown as HostApiContext;
    return { context };
  }

  async function createPool(methods: ReturnType<typeof createHostMethods>) {
    await methods.get('omnia/createLiquidityPool')!({
      poolId: 'pool-c',
      operatorAddress: 'MxOPERATOR',
      tokenId: '0x00',
      purpose: 'omnia-channel-capital',
      poolType: 'community-pool',
      capacity: '1000000',
      feePolicy: { feeModel: 'pro-rata', lpFeeBps: 50, operatorFeeBps: 10 },
    });
  }

  it('records every concurrent deposit instead of the last writer winning', async () => {
    const { context } = poolContext(5);
    const methods = createHostMethods(context);
    await createPool(methods);

    const [first, second] = await Promise.all([
      methods.get('omnia/depositToPool')!({
        poolId: 'pool-c',
        lpAddress: 'MxLP1',
        amount: '100000',
        purpose: 'omnia-channel-capital',
        underlyingUtxoRef: '0x' + '11'.repeat(32),
      }),
      methods.get('omnia/depositToPool')!({
        poolId: 'pool-c',
        lpAddress: 'MxLP2',
        amount: '100000',
        purpose: 'omnia-channel-capital',
        underlyingUtxoRef: '0x' + '22'.repeat(32),
      }),
    ]);

    expect(first).toMatchObject({ success: true, poolId: 'pool-c' });
    expect(second).toMatchObject({ success: true, poolId: 'pool-c' });

    const stored = context.pools!.get('pool-c')!;
    expect(Object.keys(stored.registry.positions)).toHaveLength(2);
    expect(context.poolPositions!.size).toBe(2);
    // Two serialized mutations ⇒ two revisions (createLiquidityPool starts at 0).
    expect(stored.revision).toBe(2);
  });

  it('rejects a write computed from a registry that moved while it was awaiting', async () => {
    let bumped = false;
    const { context } = poolContext(5, () => {
      if (bumped) return;
      bumped = true;
      const current = context.pools!.get('pool-c')!;
      // Another mutation landed while this deposit was verifying its coin.
      context.pools!.set('pool-c', { ...current, revision: (current.revision ?? 0) + 1 });
    });
    const methods = createHostMethods(context);
    await createPool(methods);

    await expect(methods.get('omnia/depositToPool')!({
      poolId: 'pool-c',
      lpAddress: 'MxLP1',
      amount: '100000',
      purpose: 'omnia-channel-capital',
      underlyingUtxoRef: '0x' + '11'.repeat(32),
    })).rejects.toThrow(/revision moved|stale/i);
  });
});
