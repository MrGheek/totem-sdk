/**
 * OMN-004 — payout finality must be verified, never asserted by the caller.
 *
 * An `executePoolPayout` settlement is only allowed to advance accounting when
 * a verifier confirms it against a real evidence source and the evidence is
 * bound to the exact withdrawal, pool, position, recipient and amount.
 */

import {
  createEmptyLiquidityBondRegistryState,
  serializeLiquidityBondState,
} from '@totemsdk/liquidity-bond';
import type { OmniaChannel } from '@totemsdk/omnia';
import {
  approveWithdrawal,
  createOmniaPool,
  depositToPool,
  executePoolPayout,
  withdrawLiquidity,
  type CreateOmniaPoolParams,
  type OmniaExecutionPort,
  type PayoutFinality,
  type PayoutSettlementVerifier,
} from '../index.js';

describe('omnia-pool payout finality (OMN-004)', () => {
  const tokenId = '0x00';
  const operator = 'MxOPERATOR';
  const lp = 'MxLP';
  let fundingSeq = 0;

  const passFundingVerifier = {
    verifyDeposit: jest.fn(async () => ({ valid: true })),
  };

  function basePoolParams(): CreateOmniaPoolParams {
    return {
      poolId: 'pool-1',
      operatorAddress: operator,
      tokenId,
      purpose: 'omnia-channel-capital',
      poolType: 'community-pool',
      capacity: '1000000',
      feePolicy: { feeModel: 'pro-rata', lpFeeBps: 50, operatorFeeBps: 10 },
    };
  }

  async function approvedWithdrawal(amount = '100000', withdrawAmount = '1000') {
    const empty = createEmptyLiquidityBondRegistryState();
    const { manifest, registry: poolReg } = createOmniaPool(basePoolParams(), empty);
    fundingSeq++;
    const { position, state } = await depositToPool(
      {
        pool: manifest,
        lpAddress: lp,
        amount,
        purpose: 'omnia-channel-capital',
        underlyingUtxoRef: `0xFUND${fundingSeq}`,
        chainProvider: passFundingVerifier,
      },
      poolReg,
    );
    const { intent, state: withIntent } = withdrawLiquidity(
      manifest,
      position,
      { positionId: position.positionId, amount: withdrawAmount, recipientAddress: lp },
      state,
    );
    const { intent: approved, registry } = approveWithdrawal(intent, position, withIntent);
    return { manifest, position, approved, registry };
  }

  function evidence(
    ctx: Awaited<ReturnType<typeof approvedWithdrawal>>,
    overrides: Partial<PayoutFinality> = {},
  ): PayoutFinality {
    return {
      status: 'confirmed',
      evidenceRef: 'idx-1',
      txpowId: 'tx-1',
      withdrawalId: ctx.approved.withdrawalId,
      poolId: ctx.manifest.poolId,
      positionId: ctx.position.positionId,
      recipientAddress: lp,
      amount: ctx.approved.amount.toString(),
      ...overrides,
    } as PayoutFinality;
  }

  const passVerifier = (): PayoutSettlementVerifier & { verifySettlement: jest.Mock } => ({
    verifySettlement: jest.fn(async () => ({ valid: true })),
  });

  it('refuses to settle when a settlement is supplied without a verifier', async () => {
    const ctx = await approvedWithdrawal();
    const before = serializeLiquidityBondState(ctx.registry);

    await expect(
      executePoolPayout(
        {
          pool: ctx.manifest,
          position: ctx.position,
          intent: ctx.approved,
          recipientAddress: lp,
          settlement: evidence(ctx),
        },
        ctx.registry,
      ),
    ).rejects.toThrow(/settlement verifier/);

    expect(serializeLiquidityBondState(ctx.registry)).toBe(before);
  });

  it('rejects a settlement the verifier cannot confirm and leaves the registry untouched', async () => {
    const ctx = await approvedWithdrawal();
    const before = serializeLiquidityBondState(ctx.registry);
    const verifier: PayoutSettlementVerifier = {
      verifySettlement: jest.fn(async () => ({ valid: false, reason: 'no such transaction' })),
    };

    await expect(
      executePoolPayout(
        {
          pool: ctx.manifest,
          position: ctx.position,
          intent: ctx.approved,
          recipientAddress: lp,
          settlement: evidence(ctx),
          settlementVerifier: verifier,
        },
        ctx.registry,
      ),
    ).rejects.toThrow(/not verified: no such transaction/);

    expect(serializeLiquidityBondState(ctx.registry)).toBe(before);
  });

  it('fails closed when the verifier throws', async () => {
    const ctx = await approvedWithdrawal();
    const verifier: PayoutSettlementVerifier = {
      verifySettlement: jest.fn(async () => {
        throw new Error('indexer unavailable');
      }),
    };

    await expect(
      executePoolPayout(
        {
          pool: ctx.manifest,
          position: ctx.position,
          intent: ctx.approved,
          recipientAddress: lp,
          settlement: evidence(ctx),
          settlementVerifier: verifier,
        },
        ctx.registry,
      ),
    ).rejects.toThrow(/indexer unavailable/);
  });

  it('does not accept a non-boolean verifier verdict', async () => {
    const ctx = await approvedWithdrawal();
    const verifier = {
      verifySettlement: jest.fn(async () => ({ valid: 'yes' as unknown as boolean })),
    };

    await expect(
      executePoolPayout(
        {
          pool: ctx.manifest,
          position: ctx.position,
          intent: ctx.approved,
          recipientAddress: lp,
          settlement: evidence(ctx),
          settlementVerifier: verifier,
        },
        ctx.registry,
      ),
    ).rejects.toThrow(/not verified/);
  });

  it.each([
    ['another withdrawal id', { withdrawalId: 'withdrawal-someone-else' }],
    ['another pool', { poolId: 'pool-2' }],
    ['another position', { positionId: 'position-someone-else' }],
    ['another recipient', { recipientAddress: 'MxATTACKER' }],
    ['another amount', { amount: '999999' }],
  ])('rejects settlement evidence for %s even when the verifier would pass it', async (_label, overrides) => {
    const ctx = await approvedWithdrawal();
    const before = serializeLiquidityBondState(ctx.registry);
    const verifier = passVerifier();

    await expect(
      executePoolPayout(
        {
          pool: ctx.manifest,
          position: ctx.position,
          intent: ctx.approved,
          recipientAddress: lp,
          settlement: evidence(ctx, overrides as Partial<PayoutFinality>),
          settlementVerifier: verifier,
        },
        ctx.registry,
      ),
    ).rejects.toThrow(/payout settlement/);

    // The binding is checked locally, before the verifier is even consulted.
    expect(verifier.verifySettlement).not.toHaveBeenCalled();
    expect(serializeLiquidityBondState(ctx.registry)).toBe(before);
  });

  it('rejects a redirected payout destination even with matching evidence', async () => {
    const ctx = await approvedWithdrawal();
    const before = serializeLiquidityBondState(ctx.registry);
    const verifier = passVerifier();

    await expect(
      executePoolPayout(
        {
          pool: ctx.manifest,
          position: ctx.position,
          intent: ctx.approved,
          recipientAddress: 'MxATTACKER',
          settlement: evidence(ctx, { recipientAddress: 'MxATTACKER' }),
          settlementVerifier: verifier,
        },
        ctx.registry,
      ),
    ).rejects.toThrow(/does not match the withdrawal intent owner/);

    expect(verifier.verifySettlement).not.toHaveBeenCalled();
    expect(serializeLiquidityBondState(ctx.registry)).toBe(before);
  });

  it('settles confirmed evidence and binds the verifier to the exact payout', async () => {
    const ctx = await approvedWithdrawal();
    const verifier = passVerifier();

    const result = await executePoolPayout(
      {
        pool: ctx.manifest,
        position: ctx.position,
        intent: ctx.approved,
        recipientAddress: lp,
        settlement: evidence(ctx, { depth: 6 }),
        settlementVerifier: verifier,
      },
      ctx.registry,
    );

    expect(verifier.verifySettlement).toHaveBeenCalledTimes(1);
    expect(verifier.verifySettlement).toHaveBeenCalledWith({
      settlement: expect.objectContaining({ status: 'confirmed', evidenceRef: 'idx-1', depth: 6 }),
      poolId: ctx.manifest.poolId,
      positionId: ctx.position.positionId,
      withdrawalId: ctx.approved.withdrawalId,
      recipientAddress: lp,
      amount: ctx.approved.amount,
      tokenId: ctx.position.asset,
    });
    expect(result.intent.status).toBe('settled-externally');
    expect(result.position.amount).toBe(ctx.position.amount - ctx.approved.amount);
  });

  it('refuses to re-approve a settled intent or reuse its evidence (OMN-149)', async () => {
    const ctx = await approvedWithdrawal();
    const verifier = passVerifier();
    const first = await executePoolPayout(
      {
        pool: ctx.manifest,
        position: ctx.position,
        intent: ctx.approved,
        recipientAddress: lp,
        settlement: evidence(ctx, { depth: 6 }),
        settlementVerifier: verifier,
      },
      ctx.registry,
    );

    expect(() => approveWithdrawal(first.intent, first.position, first.registry))
      .toThrow(/only a requested/);

    const { intent, state } = withdrawLiquidity(
      ctx.manifest,
      first.position,
      { positionId: first.position.positionId, amount: '1000', recipientAddress: lp },
      first.registry,
    );
    const second = approveWithdrawal(intent, first.position, state);

    await expect(executePoolPayout(
      {
        pool: ctx.manifest,
        position: first.position,
        intent: second.intent,
        recipientAddress: lp,
        settlement: evidence({ ...ctx, approved: second.intent }, { depth: 6 }),
        settlementVerifier: verifier,
      },
      second.registry,
    )).rejects.toThrow(/already settled/);
  });

  it('settles offchain-final evidence', async () => {
    const ctx = await approvedWithdrawal();
    const verifier = passVerifier();

    const result = await executePoolPayout(
      {
        pool: ctx.manifest,
        position: ctx.position,
        intent: ctx.approved,
        recipientAddress: lp,
        settlement: evidence(ctx, { status: 'offchain-final', txpowId: undefined }),
        settlementVerifier: verifier,
      },
      ctx.registry,
    );

    expect(result.intent.status).toBe('settled-externally');
    expect(result.position.amount).toBe(99000n);
  });

  it('accepts the verifier from the execution context', async () => {
    const ctx = await approvedWithdrawal();
    const verifier = passVerifier();

    const result = await executePoolPayout(
      {
        pool: ctx.manifest,
        position: ctx.position,
        intent: ctx.approved,
        recipientAddress: lp,
        ctx: { settlementVerifier: verifier },
        settlement: evidence(ctx),
      },
      ctx.registry,
    );

    expect(verifier.verifySettlement).toHaveBeenCalled();
    expect(result.intent.status).toBe('settled-externally');
  });

  it('does not verify or settle when no settlement evidence is supplied', async () => {
    const ctx = await approvedWithdrawal();
    const verifier = passVerifier();

    const result = await executePoolPayout(
      {
        pool: ctx.manifest,
        position: ctx.position,
        intent: ctx.approved,
        recipientAddress: lp,
        settlementVerifier: verifier,
      },
      ctx.registry,
    );

    expect(verifier.verifySettlement).not.toHaveBeenCalled();
    expect(result.intent.status).toBe('approved');
    expect(result.position.amount).toBe(ctx.position.amount);
    expect(result.registry).toBe(ctx.registry);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // OMN-192 — asset binding
  // ───────────────────────────────────────────────────────────────────────────

  it('OMN-192: binds the withdrawal intent to the position asset', async () => {
    const ctx = await approvedWithdrawal();
    expect(ctx.approved.tokenId).toBe(ctx.position.asset);
  });

  it('OMN-192: rejects settlement evidence for a different token before accounting', async () => {
    const ctx = await approvedWithdrawal();
    const before = serializeLiquidityBondState(ctx.registry);
    const verifier = passVerifier();

    await expect(
      executePoolPayout(
        {
          pool: ctx.manifest,
          position: ctx.position,
          intent: ctx.approved,
          recipientAddress: lp,
          settlement: evidence(ctx, { tokenId: '0xUSDT' }),
          settlementVerifier: verifier,
        },
        ctx.registry,
      ),
    ).rejects.toThrow(/not the position asset/);

    expect(verifier.verifySettlement).not.toHaveBeenCalled();
    expect(serializeLiquidityBondState(ctx.registry)).toBe(before);
  });

  it('OMN-192: settles evidence bound to the matching token', async () => {
    const ctx = await approvedWithdrawal();
    const result = await executePoolPayout(
      {
        pool: ctx.manifest,
        position: ctx.position,
        intent: ctx.approved,
        recipientAddress: lp,
        settlement: evidence(ctx, { tokenId: ctx.position.asset }),
        settlementVerifier: passVerifier(),
      },
      ctx.registry,
    );
    expect(result.intent.status).toBe('settled-externally');
    // R2-POOL-2: evidence is keyed by the on-chain transaction, not the
    // caller-chosen evidenceRef.
    expect(result.registry.payoutEvidence?.['txpow:tx-1']).toBe(ctx.approved.withdrawalId);
  });

  // R2-POOL-2: one payment must not settle two withdrawals. The evidenceRef is
  // caller-chosen, so consuming on it let the same txpowId be presented twice.
  it('R2-POOL-2: refuses to settle the same transaction under a second evidenceRef', async () => {
    const first = await approvedWithdrawal();
    const settled = await executePoolPayout(
      {
        pool: first.manifest,
        position: first.position,
        intent: first.approved,
        recipientAddress: lp,
        settlement: evidence(first, { evidenceRef: 'idx-A' }),
        settlementVerifier: passVerifier(),
      },
      first.registry,
    );
    expect(settled.registry.payoutEvidence?.['txpow:tx-1']).toBe(first.approved.withdrawalId);

    // A second withdrawal on the same position, backed by the same payment.
    const secondPosition = settled.position;
    const secondRequest = withdrawLiquidity(
      first.manifest,
      secondPosition,
      { positionId: secondPosition.positionId, amount: '100', recipientAddress: lp },
      settled.registry,
    );
    const secondApproved = approveWithdrawal(
      secondRequest.intent,
      secondPosition,
      secondRequest.state,
    );
    const secondCtx = {
      ...first,
      position: secondPosition,
      approved: secondApproved.intent,
      registry: secondApproved.registry,
    };

    await expect(executePoolPayout(
      {
        pool: secondCtx.manifest,
        position: secondCtx.position,
        intent: secondCtx.approved,
        recipientAddress: lp,
        settlement: evidence(secondCtx, { evidenceRef: 'idx-B' }),
        settlementVerifier: passVerifier(),
      },
      secondCtx.registry,
    )).rejects.toThrow(/already settled withdrawal/);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // OMN-190 / OMN-192 — channel payouts resolve the stored channel only
  // ───────────────────────────────────────────────────────────────────────────

  function channelFixture(channelId = 'ch-1', tokenId = '0x00'): OmniaChannel {
    return {
      channelId,
      status: 'open',
      tokenId,
      parties: [
        {
          partyId: 'lp-party',
          publicKeyDigest: '0x' + '11'.repeat(32),
          addressIndex: 0,
          settlementAddress: lp,
        },
      ],
      balances: { 'lp-party': 50000n },
    } as unknown as OmniaChannel;
  }

  function settlementPort(): OmniaExecutionPort & { proposeSettlement: jest.Mock } {
    return {
      createChannel: jest.fn(),
      updateState: jest.fn(),
      addHTLC: jest.fn(),
      fulfillHTLC: jest.fn(),
      proposeSettlement: jest.fn(async () => ({ settlementId: 's-1' })),
      verifyStateForCoSign: jest.fn(async () => ({ valid: true, errors: [] })),
      closeChannel: jest.fn(),
    } as OmniaExecutionPort & { proposeSettlement: jest.Mock };
  }

  async function channelWithdrawal(metadata?: Record<string, unknown>) {
    const empty = createEmptyLiquidityBondRegistryState();
    const { manifest, registry: poolReg } = createOmniaPool(basePoolParams(), empty);
    fundingSeq++;
    const { position, state } = await depositToPool(
      {
        pool: manifest,
        lpAddress: lp,
        amount: '100000',
        purpose: 'omnia-channel-capital',
        underlyingUtxoRef: `0xFUND${fundingSeq}`,
        underlyingRefs: { omniaChannelId: 'ch-1' },
        metadata,
        chainProvider: passFundingVerifier,
      },
      poolReg,
    );
    const { intent, state: withIntent } = withdrawLiquidity(
      manifest,
      position,
      { positionId: position.positionId, amount: '1000', recipientAddress: lp },
      state,
    );
    const { intent: approved, registry } = approveWithdrawal(intent, position, withIntent);
    return { manifest, position, approved, registry };
  }

  it('OMN-190: ignores a channel attached in position metadata', async () => {
    const forged = channelFixture('ch-evil', '0xEVIL');
    const ctx = await channelWithdrawal({ withdrawalChannel: forged });
    const port = settlementPort();
    // The store has nothing for the forged channel; only the real id resolves.
    const real = channelFixture('ch-1');
    const loadChannel = jest.fn(async (channelId: string) => {
      if (channelId !== 'ch-1') throw new Error(`no snapshot for ${channelId}`);
      return real;
    });

    const result = await executePoolPayout(
      {
        pool: ctx.manifest,
        position: ctx.position,
        intent: ctx.approved,
        recipientAddress: lp,
        ctx: { omnia: port, loadChannel },
      },
      ctx.registry,
    );

    expect(loadChannel).toHaveBeenCalledWith('ch-1');
    expect(port.proposeSettlement).toHaveBeenCalledWith(real);
    expect(port.proposeSettlement).not.toHaveBeenCalledWith(forged);
    expect(result.intent.status).toBe('approved');
  });

  it('OMN-190: metadata is not a channel source without ctx.loadChannel', async () => {
    const forged = channelFixture('ch-1');
    const ctx = await channelWithdrawal({ withdrawalChannel: forged });
    const port = settlementPort();

    await expect(
      executePoolPayout(
        {
          pool: ctx.manifest,
          position: ctx.position,
          intent: ctx.approved,
          recipientAddress: lp,
          ctx: { omnia: port },
        },
        ctx.registry,
      ),
    ).rejects.toThrow(/requires ctx\.loadChannel/);
    expect(port.proposeSettlement).not.toHaveBeenCalled();
  });

  it('OMN-190: rejects a stored channel whose id does not match the position', async () => {
    const ctx = await channelWithdrawal();
    const port = settlementPort();
    const loadChannel = jest.fn(async () => channelFixture('ch-other'));

    await expect(
      executePoolPayout(
        {
          pool: ctx.manifest,
          position: ctx.position,
          intent: ctx.approved,
          recipientAddress: lp,
          ctx: { omnia: port, loadChannel },
        },
        ctx.registry,
      ),
    ).rejects.toThrow(/is not the position channel ch-1/);
    expect(port.proposeSettlement).not.toHaveBeenCalled();
  });

  it('OMN-192: rejects a channel whose token does not match the position asset', async () => {
    const ctx = await channelWithdrawal();
    const port = settlementPort();
    const loadChannel = jest.fn(async () => channelFixture('ch-1', '0xUSDT'));

    await expect(
      executePoolPayout(
        {
          pool: ctx.manifest,
          position: ctx.position,
          intent: ctx.approved,
          recipientAddress: lp,
          ctx: { omnia: port, loadChannel },
        },
        ctx.registry,
      ),
    ).rejects.toThrow(/carries token 0xUSDT, not the position asset/);
    expect(port.proposeSettlement).not.toHaveBeenCalled();
  });
});
