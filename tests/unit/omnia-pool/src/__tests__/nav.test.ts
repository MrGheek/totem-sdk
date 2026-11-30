/**
 * OMN-187 — NAV must not count unverified manual adjustments or written-off
 * positions.
 *
 * `computePoolNAV` is what PIPE broadcasts as POOL_NAV, so the number has to be
 * spoof-proof: only verifier-confirmed fee records accrue, and only positions
 * that still represent live capital contribute.
 */

import {
  attachLiquidityFeeRecord,
  createEmptyLiquidityBondRegistryState,
  recordLiquidityFee,
  registerLiquidityPosition,
  type LiquidityBondRegistryState,
  type LiquidityPosition,
} from '@totemsdk/liquidity-bond';
import {
  computePoolNAV,
  createOmniaPool,
  depositToPool,
  recordPoolFee,
  type CreateOmniaPoolParams,
} from '../index.js';

describe('omnia-pool NAV (OMN-187)', () => {
  const lp = 'MxLP';
  const operator = 'MxOPERATOR';
  let fundingSeq = 0;

  const passFundingVerifier = {
    verifyDeposit: jest.fn(async () => ({ valid: true })),
  };

  const passFeeProofVerifier = {
    verifyFeeProof: jest.fn(async () => ({ valid: true })),
  };

  function basePoolParams(): CreateOmniaPoolParams {
    return {
      poolId: 'pool-1',
      operatorAddress: operator,
      tokenId: '0x00',
      purpose: 'omnia-channel-capital',
      poolType: 'community-pool',
      capacity: '1000000',
      feePolicy: { feeModel: 'pro-rata', lpFeeBps: 50, operatorFeeBps: 10 },
    };
  }

  async function withPool() {
    const empty = createEmptyLiquidityBondRegistryState();
    const { manifest, registry } = createOmniaPool(basePoolParams(), empty);
    return { manifest, registry };
  }

  async function deposit(
    manifest: ReturnType<typeof createOmniaPool>['manifest'],
    registry: LiquidityBondRegistryState,
    amount = '100000',
  ) {
    fundingSeq++;
    return depositToPool(
      {
        pool: manifest,
        lpAddress: lp,
        amount,
        purpose: 'omnia-channel-capital',
        underlyingUtxoRef: `0xNAV${fundingSeq}`,
        chainProvider: passFundingVerifier,
      },
      registry,
    );
  }

  it('ignores an unverified manual adjustment (positive or negative)', async () => {
    const { manifest, registry } = await withPool();
    const { position, state } = await deposit(manifest, registry);

    const positive = await recordPoolFee(
      { pool: manifest, position, grossAmount: '50000', source: 'manual-adjustment' },
      state,
    );
    expect(positive.feeRecord.verified).toBe(false);
    expect(computePoolNAV(manifest, positive.registry)).toMatchObject({
      totalCommitted: 100000n,
      accruedFees: 0n,
      nav: 100000n,
    });

    // A negative, unverified adjustment (attached directly, bypassing the
    // recorder) cannot deflate NAV either.
    const forged = recordLiquidityFee({
      positionId: position.positionId,
      poolId: manifest.poolId,
      feeAsset: manifest.asset,
      grossFeeAmount: -50000n,
      lpFeeAmount: -50000n,
      operatorFeeAmount: 0n,
      source: 'manual-adjustment',
    });
    expect(forged.verified).toBeUndefined();
    const forgedReg = attachLiquidityFeeRecord(positive.registry, forged);
    expect(computePoolNAV(manifest, forgedReg)).toMatchObject({
      accruedFees: 0n,
      nav: 100000n,
    });
  });

  it('counts a manual adjustment only when an adjustment verifier confirms it', async () => {
    const { manifest, registry } = await withPool();
    const { position, state } = await deposit(manifest, registry);

    const rejected = await recordPoolFee(
      {
        pool: manifest,
        position,
        grossAmount: '50000',
        source: 'manual-adjustment',
        adjustmentProof: { authorisation: 'op-1' },
        adjustmentVerifier: { verifyAdjustment: () => ({ valid: false, reason: 'not authorised' }) },
      },
      state,
    );
    expect(rejected.feeRecord.verified).toBe(false);
    expect(computePoolNAV(manifest, rejected.registry).accruedFees).toBe(0n);

    const accepted = await recordPoolFee(
      {
        pool: manifest,
        position,
        grossAmount: '50000',
        source: 'manual-adjustment',
        adjustmentProof: { authorisation: 'op-1' },
        adjustmentVerifier: { verifyAdjustment: () => ({ valid: true }) },
      },
      state,
    );
    expect(accepted.feeRecord.verified).toBe(true);
    // 50 bps of 50000 atoms credited to the LP.
    expect(computePoolNAV(manifest, accepted.registry).accruedFees).toBe(250n);
    expect(computePoolNAV(manifest, accepted.registry).nav).toBe(100250n);
  });

  it('still counts verified earnable fees', async () => {
    const { manifest, registry } = await withPool();
    const { position, state } = await deposit(manifest, registry);

    const { registry: feeReg } = await recordPoolFee(
      {
        pool: manifest,
        position,
        grossAmount: '20000',
        source: 'route-fee',
        earnProof: { htlcId: 'h-1' },
        feeProofVerifier: passFeeProofVerifier,
      },
      state,
    );
    expect(computePoolNAV(manifest, feeReg)).toMatchObject({
      accruedFees: 100n,
      nav: 100100n,
    });
  });

  it('gives invalid, depleted and expired positions zero weight', async () => {
    const { manifest, registry } = await withPool();
    const first = await deposit(manifest, registry, '100000');
    const second = await deposit(manifest, first.state, '50000');
    const third = await deposit(manifest, second.state, '25000');

    const writeOff = (
      reg: LiquidityBondRegistryState,
      position: LiquidityPosition,
      patch: Partial<LiquidityPosition>,
    ) => registerLiquidityPosition(reg, { ...position, ...patch });

    let reg = third.state;
    reg = writeOff(reg, third.position, { status: 'invalid' });
    reg = writeOff(reg, second.position, { status: 'depleted' });
    // Active status but past its expiry: written off by time, not by status.
    reg = writeOff(reg, first.position, { status: 'active', expiresAt: 1 });

    const nav = computePoolNAV(manifest, reg, undefined, 10_000);
    expect(nav.totalCommitted).toBe(0n);
    expect(nav.nav).toBe(0n);

    // With an expiry before "now", the same three positions still contribute.
    const beforeExpiry = computePoolNAV(manifest, third.state, undefined, 0);
    expect(beforeExpiry.totalCommitted).toBe(175000n);
  });

  it('excludes withdrawn positions', async () => {
    const { manifest, registry } = await withPool();
    const { position, state } = await deposit(manifest, registry);
    const withdrawn = registerLiquidityPosition(state, { ...position, status: 'withdrawn', amount: 0n });
    expect(computePoolNAV(manifest, withdrawn).nav).toBe(0n);
  });
});
