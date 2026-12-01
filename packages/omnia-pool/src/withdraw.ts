/**
 * omnia-pool/withdraw.ts — Withdrawal primitives.
 */

import { hexToBytes, scriptFromWotsPk, scriptToAddress } from '@totemsdk/core';
import {
  approveWithdrawalIntent,
  assetToTokenId,
  consumeLiquidityReceipt,
  createWithdrawalIntent,
  attachWithdrawalIntent,
  issueLiquidityReceipt,
  registerLiquidityPosition,
  markLiquidityPositionQuiescing,
  verifyWithdrawalAllowed,
  type LiquidityBondRegistryState,
  type LiquidityPoolManifest,
  type LiquidityPosition,
  type WithdrawalIntent,
} from '@totemsdk/liquidity-bond';
import type { ExecutePoolPayoutParams, OmniaPoolAllocationContext, OmniaPoolWithdrawalResult, RegistryRootingContext, WithdrawLiquidityOptions } from './types.js';
import { maybeSignTransition } from './rooting.js';
import { resolveRegisteredPosition } from './position-guard.js';

/**
 * Create a withdrawal intent and mark the position as requesting withdrawal.
 */
export function withdrawLiquidity(
  pool: LiquidityPoolManifest,
  position: LiquidityPosition,
  opts: WithdrawLiquidityOptions,
  registry: LiquidityBondRegistryState,
): OmniaPoolWithdrawalResult {
  if (opts.positionId !== position.positionId) {
    throw new Error(
      `withdrawLiquidity: withdrawal names position ${opts.positionId}, not ${position.positionId}`,
    );
  }
  // OMN-191: the registry record is authoritative. A caller cannot assert a
  // chain-confirmed funding or an amount the registry does not hold.
  const authoritative = resolveRegisteredPosition(registry, position, 'withdrawLiquidity');
  if (authoritative.poolId !== pool.poolId) {
    throw new Error(
      `withdrawLiquidity: position ${authoritative.positionId} belongs to pool `
      + `${authoritative.poolId}, not ${pool.poolId}`,
    );
  }

  const intentForVerify = createWithdrawalIntent({
    positionId: opts.positionId,
    poolId: pool.poolId,
    ownerAddress: opts.recipientAddress,
    amount: BigInt(opts.amount),
    // OMN-192/R2-POOL-3: bind the intent to the asset's *token id*. Storing the
    // label made `tokenMatchesAsset` compare 'MINIMA' against '0x00', so a
    // label-denominated pool could never pay out.
    tokenId: assetToTokenId(authoritative.asset),
  });

  const allowed = verifyWithdrawalAllowed({
    intent: intentForVerify,
    position: authoritative,
    pool,
    now: Date.now(),
  });
  if (!allowed.ok) {
    throw new Error(allowed.reason ?? 'withdrawal not allowed');
  }

  const intent = createWithdrawalIntent({
    positionId: opts.positionId,
    poolId: pool.poolId,
    ownerAddress: opts.recipientAddress,
    amount: BigInt(opts.amount),
    tokenId: assetToTokenId(authoritative.asset),
    metadata: opts.reason ? { reason: opts.reason } : undefined,
  });

  const quiesced = markLiquidityPositionQuiescing(authoritative);
  const withIntent: LiquidityPosition = {
    ...quiesced,
    status: 'withdrawal-requested',
  };

  let nextRegistry = attachWithdrawalIntent(registry, intent);
  nextRegistry = registerLiquidityPosition(nextRegistry, withIntent);

  return {
    intent,
    position: withIntent,
    state: nextRegistry,
  };
}

/**
 * Approve a withdrawal intent. Returns the approved intent and updated position.
 */
export function approveWithdrawal(
  intent: WithdrawalIntent,
  position: LiquidityPosition,
  registry: LiquidityBondRegistryState,
): { intent: WithdrawalIntent; registry: LiquidityBondRegistryState } {
  if (intent.status !== 'requested') {
    throw new Error(`only a requested withdrawal can be approved (status '${intent.status}')`);
  }
  const approved = approveWithdrawalIntent(intent);
  const withdrawals = { ...registry.withdrawals };
  const list = (withdrawals[position.positionId] ?? []).map((w) =>
    w.withdrawalId === approved.withdrawalId ? approved : w,
  );
  withdrawals[position.positionId] = list;
  const nextRegistry: LiquidityBondRegistryState = { ...registry, withdrawals };
  return { intent: approved, registry: nextRegistry };
}

/**
 * Materialize the channel backing a payout strictly from the authoritative
 * position's `omniaChannelId` via `ctx.loadChannel`.
 *
 * OMN-190: a channel attached in caller-controlled `position.metadata` is
 * ignored. Nothing that was not loaded from the snapshot store may be used to
 * reconcile an LP balance or propose a settlement.
 */
async function resolveChannelForPayout(params: ExecutePoolPayoutParams): Promise<import('@totemsdk/omnia').OmniaChannel | undefined> {
  const channelId = params.position.omniaChannelId;
  if (!channelId) return undefined;
  if (!params.ctx?.loadChannel) {
    throw new Error(
      `channel-backed withdrawal for ${channelId} requires ctx.loadChannel `
      + '(position metadata is not a channel source)',
    );
  }
  const channel = await params.ctx.loadChannel(channelId);
  if (!channel) {
    throw new Error(`channel ${channelId} could not be loaded for the payout`);
  }
  return channel;
}

function normalizeTokenId(value: string): string {
  return value.replace(/^0x/i, '').toLowerCase();
}

function tokenMatchesAsset(tokenId: string, asset: string): boolean {
  return normalizeTokenId(tokenId) === normalizeTokenId(assetToTokenId(asset));
}

/**
 * OMN-190/OMN-192: bind the loaded channel to the authoritative position before
 * reconciling or signing — id, token and the LP party's address must all match.
 */
function assertChannelBinding(
  channel: import('@totemsdk/omnia').OmniaChannel,
  position: LiquidityPosition,
): import('@totemsdk/omnia').ChannelParticipant {
  if (!position.omniaChannelId) {
    throw new Error(`position ${position.positionId} is not channel-backed`);
  }
  if (channel.channelId !== position.omniaChannelId) {
    throw new Error(
      `channel ${channel.channelId} is not the position channel ${position.omniaChannelId}`,
    );
  }
  if (!tokenMatchesAsset(channel.tokenId, position.asset)) {
    throw new Error(
      `channel ${channel.channelId} carries token ${channel.tokenId}, `
      + `not the position asset ${position.asset}`,
    );
  }
  const party = channel.parties.find(
    (p) => p.settlementAddress === position.lpAddress
      || addressFromPkDigestHex(p.publicKeyDigest) === position.lpAddress,
  );
  if (!party) {
    throw new Error(`channel ${channel.channelId} has no party for LP ${position.lpAddress}`);
  }
  return party;
}

/**
 * Reconcile a channel's LP balance against the payout (#22): the LP party's
 * balance must cover the withdrawal before a settlement is proposed.
 */
function reconcileChannelBalance(
  channel: import('@totemsdk/omnia').OmniaChannel,
  party: import('@totemsdk/omnia').ChannelParticipant,
  required: bigint,
): void {
  const balance = channel.balances[party.partyId] ?? 0n;
  if (balance < required) {
    throw new Error(
      `channel ${channel.channelId} LP balance ${balance} is less than the payout ${required}`,
    );
  }
}

function addressFromPkDigestHex(pkDigestHex: string): string {
  return scriptToAddress(scriptFromWotsPk(hexToBytes(pkDigestHex)));
}

/**
 * Parse the settlement's bound amount. Strings are accepted because finality
 * evidence often arrives over JSON RPC; anything that is not an integer atom
 * amount is rejected (fail closed).
 */
function settlementAmount(settlement: import('./types.js').PayoutFinality): bigint {
  try {
    const amount = BigInt(settlement.amount);
    if (amount < 0n) throw new Error('negative');
    return amount;
  } catch {
    throw new Error(`payout settlement amount ${String(settlement.amount)} is not a valid atom amount`);
  }
}

/**
 * R2-POOL-2: settlement evidence is single-use, and its identity is the chain
 * transaction when the evidence has one. Keying the consumed-evidence table on
 * the caller-chosen `evidenceRef` let one payment settle two withdrawals under
 * two references; `txpowId` was never read at all.
 */
function settlementEvidenceKey(settlement: import('./types.js').PayoutFinality): string {
  const txpowId = settlement.txpowId?.trim();
  if (txpowId) return `txpow:${txpowId.replace(/^0x/i, '').toLowerCase()}`;
  if (settlement.status === 'confirmed') {
    throw new Error('confirmed payout evidence must carry the on-chain txpowId that identifies it');
  }
  if (!settlement.evidenceRef) {
    throw new Error('payout settlement evidenceRef is required');
  }
  return `ref:${settlement.evidenceRef.trim().toLowerCase()}`;
}

/**
 * Local binding check: the evidence must name this exact payout before it is
 * even handed to the verifier. This catches cross-withdrawal / cross-pool /
 * redirected-destination evidence without trusting the verifier's coverage.
 */
function assertSettlementBinding(params: ExecutePoolPayoutParams): void {
  const settlement = params.settlement!;
  if (!settlement.evidenceRef) {
    throw new Error('payout settlement evidenceRef is required');
  }
  if (settlement.withdrawalId !== params.intent.withdrawalId) {
    throw new Error(
      `payout settlement is for withdrawal ${settlement.withdrawalId}, not ${params.intent.withdrawalId}`,
    );
  }
  if (settlement.poolId !== params.pool.poolId) {
    throw new Error(`payout settlement is for pool ${settlement.poolId}, not ${params.pool.poolId}`);
  }
  if (settlement.positionId !== params.position.positionId) {
    throw new Error(
      `payout settlement is for position ${settlement.positionId}, not ${params.position.positionId}`,
    );
  }
  if (settlement.recipientAddress !== params.recipientAddress) {
    throw new Error(
      `payout settlement pays ${settlement.recipientAddress}, not the requested recipient ${params.recipientAddress}`,
    );
  }
  const amount = settlementAmount(settlement);
  if (amount !== params.intent.amount) {
    throw new Error(`payout settlement amount ${amount} does not match the withdrawal amount ${params.intent.amount}`);
  }
  // OMN-192: evidence for a different token of the same numeric amount must not
  // extinguish this claim.
  if (settlement.tokenId !== undefined && !tokenMatchesAsset(settlement.tokenId, params.position.asset)) {
    throw new Error(
      `payout settlement is for token ${settlement.tokenId}, `
      + `not the position asset ${params.position.asset}`,
    );
  }
  // The withdrawal intent fixes who may be paid; evidence for a redirected
  // payout must not settle it.
  if (params.recipientAddress !== params.intent.ownerAddress) {
    throw new Error(
      `payout recipient ${params.recipientAddress} does not match the withdrawal intent owner ${params.intent.ownerAddress}`,
    );
  }
}

/**
 * Verify a payout's finality against a real evidence source. Returns normally
 * only when the caller-supplied verifier confirms the settled payout; throws
 * (leaving the registry untouched) otherwise. No settlement path bypasses this.
 */
async function verifyPayoutFinality(params: ExecutePoolPayoutParams): Promise<void> {
  const verifier = params.settlementVerifier ?? params.ctx?.settlementVerifier;
  if (!verifier || typeof verifier.verifySettlement !== 'function') {
    throw new Error(
      'executePoolPayout refuses to settle without a settlement verifier (finality evidence cannot be self-asserted)',
    );
  }
  assertSettlementBinding(params);
  const verdict = await verifier.verifySettlement({
    settlement: params.settlement!,
    poolId: params.pool.poolId,
    positionId: params.position.positionId,
    withdrawalId: params.intent.withdrawalId,
    recipientAddress: params.recipientAddress,
    amount: params.intent.amount,
    // OMN-192: the verifier must bind the evidence to the position's asset.
    tokenId: params.position.asset,
  });
  if (!verdict || verdict.valid !== true) {
    throw new Error(`payout settlement not verified: ${verdict?.reason ?? 'unknown'}`);
  }
}

/**
 * Execute a payout for an approved withdrawal intent.
 * For VTXO-backed positions this creates an exit draft; for channel-backed
 * positions it requests a settlement payload. Pure-record positions return the
 * intent only and expect the caller to handle settlement externally.
 *
 * RFC-048 §3.3: a prepared draft is not a payout. When `settlement` is supplied
 * it is verified *before* any execution side effect; only verified evidence may
 * mark the intent settled, decrement LP capital and consume the receipt.
 */
/**
 * Execute a payout for an approved withdrawal intent.
 * For VTXO-backed positions this creates an exit draft; for channel-backed
 * positions it requests a settlement payload. Pure-record positions return the
 * intent only and expect the caller to handle settlement externally.
 *
 * RFC-048 §3.3: a prepared draft is not a payout. When `settlement` is supplied
 * it is verified *before* any execution side effect; only verified evidence may
 * mark the intent settled, decrement LP capital and consume the receipt.
 *
 * OMN-090: the caller's position and intent are treated as a *claim*. The
 * authoritative records are loaded from the registry, compared, and used for
 * every downstream decision and for the signed transition.
 */
export async function executePoolPayout(
  params: ExecutePoolPayoutParams,
  registry: LiquidityBondRegistryState,
): Promise<{
  intent: WithdrawalIntent;
  position: LiquidityPosition;
  registry: LiquidityBondRegistryState;
  execution?: unknown;
  signedTransition?: import('@totemsdk/liquidity-bond').RegistrySignedTransition;
}> {
  // ── OMN-090: resolve authoritative state before anything else ─────────────
  const authoritativePosition = registry.positions[params.position.positionId];
  if (!authoritativePosition) {
    throw new Error(`position ${params.position.positionId} is not in the registry`);
  }
  const authoritativeIntent = (registry.withdrawals[authoritativePosition.positionId] ?? [])
    .find((entry) => entry.withdrawalId === params.intent.withdrawalId);
  if (!authoritativeIntent) {
    throw new Error(
      `withdrawal ${params.intent.withdrawalId} is not recorded against position ${authoritativePosition.positionId}`,
    );
  }
  if (authoritativeIntent.status !== 'approved') {
    throw new Error('withdrawal intent must be approved before payout');
  }

  // The caller may not substitute its own numbers for the registry's.
  const mismatches: string[] = [];
  if (params.position.amount !== authoritativePosition.amount) mismatches.push('position.amount');
  if (params.position.poolId !== authoritativePosition.poolId) mismatches.push('position.poolId');
  if (params.intent.amount !== authoritativeIntent.amount) mismatches.push('intent.amount');
  if (params.intent.positionId !== authoritativeIntent.positionId) mismatches.push('intent.positionId');
  if (mismatches.length > 0) {
    throw new Error(
      `payout inputs disagree with the registry (${mismatches.join(', ')}); `
      + 'reload the position and intent before paying out',
    );
  }

  const position = authoritativePosition;
  const intent = authoritativeIntent;
  // OMN-192: an intent bound to a different asset than the authoritative
  // position can never pay out, whatever the evidence says.
  if (intent.tokenId !== undefined && !tokenMatchesAsset(intent.tokenId, position.asset)) {
    throw new Error(
      `withdrawal intent ${intent.withdrawalId} is for token ${intent.tokenId}, `
      + `not the position asset ${position.asset}`,
    );
  }
  const paid: ExecutePoolPayoutParams = { ...params, position, intent };

  // Verify finality first: a forged or unverifiable settlement must not reach
  // any channel/VTXO side effect, let alone the accounting mutation below.
  if (paid.settlement) {
    await verifyPayoutFinality(paid);
    const evidenceKey = settlementEvidenceKey(paid.settlement);
    const prior = registry.payoutEvidence?.[evidenceKey];
    if (prior !== undefined) {
      throw new Error(`settlement evidence '${evidenceKey}' already settled withdrawal ${prior}`);
    }
  }

  let execution: unknown;
  if (position.vtxoPoolId && paid.ctx?.vtxo) {
    // In a real implementation the VTXO would be identified from the
    // position metadata; here we require the caller to supply a vtxo via metadata.
    const vtxo = position.metadata?.withdrawalVtxo as never;
    if (!vtxo) {
      throw new Error('vtxo-backed withdrawal requires a withdrawalVtxo in position metadata');
    }
    const draft = await paid.ctx.vtxo.createExitDraft(vtxo);
    execution = draft;
  } else if (position.omniaChannelId && paid.ctx?.omnia) {
    // Omnia settlement requires the live channel object; materialize it from
    // the position's omniaChannelId via ctx.loadChannel (never metadata) and
    // bind it to the position before reconciling or signing.
    const channel = await resolveChannelForPayout(paid);
    if (!channel) {
      throw new Error('channel-backed withdrawal requires ctx.loadChannel');
    }
    const lpParty = assertChannelBinding(channel, position);
    // Reconcile the LP's on-channel balance against the payout before settling (#22).
    reconcileChannelBalance(channel, lpParty, intent.amount);
    const settlement = await paid.ctx.omnia.proposeSettlement(channel);
    if (paid.ctx.saveChannelSnapshot) await paid.ctx.saveChannelSnapshot(channel);
    execution = settlement;
  }

  // RFC-048 §3.3: a prepared draft (exit draft / settlement proposal) is NOT a
  // completed payout. Without verifiable finality evidence, do NOT consume the
  // receipt, decrement LP capital, or mark the intent settled — return the
  // prepared execution and leave the position and registry unchanged.
  if (!paid.settlement) {
    return { intent, position, registry, execution };
  }

  // Mark position withdrawn for the requested amount and close the intent.
  const settledIntent: WithdrawalIntent = {
    ...intent,
    status: 'settled-externally',
    metadata: { ...(intent.metadata ?? {}), settlement: paid.settlement },
  };

  // ── OMN-091: reconcile the residual position, never reset it ─────────────
  const withdrawnAmount = intent.amount;
  const priorAmount = position.amount;
  if (withdrawnAmount > priorAmount) {
    throw new Error(
      `withdrawal ${withdrawnAmount.toString()} exceeds position ${priorAmount.toString()}`,
    );
  }
  const remaining = priorAmount - withdrawnAmount;

  const priorAllocated = position.allocatedAmount ?? 0n;
  const priorReserved = position.reservedAmount ?? 0n;
  const priorAvailable = position.availableAmount
    ?? (priorAmount > priorAllocated + priorReserved ? priorAmount - priorAllocated - priorReserved : 0n);
  const priorEffective = position.effectiveAmount ?? priorAmount;

  if (withdrawnAmount > priorAvailable) {
    // Allocated and reserved capital cannot be withdrawn without unwinding it
    // first. Refusing is safer than silently freeing it.
    throw new Error(
      `withdrawal ${withdrawnAmount.toString()} exceeds available liquidity `
      + `${priorAvailable.toString()} (allocated ${priorAllocated.toString()}, reserved ${priorReserved.toString()})`,
    );
  }

  const remainingAvailable = priorAvailable - withdrawnAmount;
  const remainingEffective = priorAmount === 0n
    ? 0n
    : priorEffective - (withdrawnAmount * priorEffective) / priorAmount;
  if (remainingAllocatedInvalid(priorAllocated, priorReserved, remainingAvailable, remainingEffective)) {
    throw new Error(
      'payout would leave allocations exceeding the remaining effective value; unwind the allocation first',
    );
  }

  const updatedPosition: LiquidityPosition = {
    ...position,
    status: remaining > 0n ? 'active' : 'withdrawn',
    amount: remaining,
    effectiveAmount: remainingEffective,
    availableAmount: remainingAvailable,
    allocatedAmount: priorAllocated,
    reservedAmount: priorReserved,
    updatedAt: Date.now(),
  };

  const withdrawals = { ...registry.withdrawals };
  const list = (withdrawals[position.positionId] ?? []).map((w) =>
    w.withdrawalId === settledIntent.withdrawalId ? settledIntent : w,
  );
  withdrawals[position.positionId] = list;

  let nextRegistry: LiquidityBondRegistryState = { ...registry, withdrawals };
  if (paid.settlement) {
    nextRegistry = {
      ...nextRegistry,
      payoutEvidence: {
        ...(nextRegistry.payoutEvidence ?? {}),
        [settlementEvidenceKey(paid.settlement)]: intent.withdrawalId,
      },
    };
  }

  // ── OMN-092: a receipt-backed payout must consume its receipt ────────────
  if (position.receiptId !== undefined) {
    const receipt = nextRegistry.receipts[position.receiptId];
    if (!receipt) {
      throw new Error(
        `position ${position.positionId} names receipt ${position.receiptId}, which is missing from the registry`,
      );
    }
    const consumed = consumeLiquidityReceipt(receipt, settledIntent.withdrawalId);
    nextRegistry = {
      ...nextRegistry,
      receipts: { ...nextRegistry.receipts, [consumed.receiptId]: consumed },
    };

    if (remaining > 0n) {
      // A partial withdrawal leaves a claim behind; it needs its own receipt.
      const successor = issueLiquidityReceipt({
        position: updatedPosition,
        poolId: updatedPosition.poolId,
        ownerAddress: receipt.ownerAddress,
        ...(receipt.ownerIdentityId !== undefined ? { ownerIdentityId: receipt.ownerIdentityId } : {}),
        ...(receipt.expiresAt !== undefined ? { expiresAt: receipt.expiresAt } : {}),
        ...(receipt.proofRef !== undefined ? { proofRef: receipt.proofRef } : {}),
        metadata: {
          ...(receipt.metadata ?? {}),
          predecessorReceiptId: receipt.receiptId,
          withdrawalId: settledIntent.withdrawalId,
        },
      });
      nextRegistry = {
        ...nextRegistry,
        receipts: { ...nextRegistry.receipts, [successor.receiptId]: successor },
      };
      updatedPosition.receiptId = successor.receiptId;
    } else {
      delete (updatedPosition as { receiptId?: string }).receiptId;
    }
  }

  nextRegistry = registerLiquidityPosition(nextRegistry, updatedPosition);

  const signedTransition = await maybeSignTransition(paid.rooting, nextRegistry, {
    type: 'payout',
    poolId: paid.pool.poolId,
    positionId: position.positionId,
    withdrawalId: intent.withdrawalId,
    amount: withdrawnAmount,
    // OMN-090: bind the transition to the registry revision it consumed.
    metadata: { registryRevision: String(registry.updatedAt ?? 0) },
  });

  return {
    intent: settledIntent,
    position: updatedPosition,
    registry: nextRegistry,
    execution,
    signedTransition,
  };
}

/**
 * Guard for OMN-091: allocated + reserved capital must remain covered by the
 * residual position. Returns true when the reconciliation would overstate it.
 */
function remainingAllocatedInvalid(
  allocated: bigint,
  reserved: bigint,
  available: bigint,
  effective: bigint,
): boolean {
  if (allocated < 0n || reserved < 0n || available < 0n) return true;
  return allocated + reserved + available > effective;
}
