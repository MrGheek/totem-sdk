import { atomsToAmount, sha3_256 } from '@totemsdk/core';
import {
  serializeTransaction,
  type StateVariable as CoreStateVariable,
} from '@totemsdk/core';
import type { OmniaChannel } from '@totemsdk/omnia';
import { COINID_ELTOO, computeStateCommitmentV2, toRawMinima } from '@totemsdk/omnia';
import { bytesToHex } from '@totemsdk/core';
import type { SpliceParams, SpliceTxDraft, SpliceTxInput, SpliceTxOutput } from './types.js';
import {
  SpliceBalanceConservationError,
  SpliceInsufficientFundsError,
  SpliceValueConservationError,
} from './errors.js';

const STATE_SETTLEMENT_PORT = 100;
const STATE_SEQUENCE_PORT = 101;
const STATE_DOMAIN_PORT = 103;
const STATE_COMMITMENT_V2_PORT = 102;

/**
 * Convert a channel (scaled token) amount into the raw atoms a splice draft
 * carries on chain (OMN-202).
 *
 * `tokenAmount = rawAtoms × 10^tokenScale`, so the on-chain amount is
 * `amount / 10^tokenScale`. Native Minima channels (`tokenScale = 0`) are
 * unchanged. Throws when the amount is not a whole number of raw units —
 * truncating would declare an amount the real coin cannot satisfy.
 */
export function spliceAmountToRaw(
  channel: Pick<OmniaChannel, 'tokenScale'>,
  scaledAmount: bigint,
): bigint {
  return toRawMinima(scaledAmount, channel.tokenScale ?? 0);
}

/**
 * OMN-156 / R2-SPL-4: the amount shape a splice may declare, independent of the
 * channel it runs on.
 *
 * A withdrawal (and therefore a `withdrawAddress`) belongs to a splice *out*:
 * `buildSpliceTx` only emits the withdrawal output for `type === 'splice_out'`,
 * so a `splice_in` that carries a positive `withdrawAmount` would fund a payout
 * the draft never creates. The value simply disappears from the successor coin
 * while every conservation identity still balances — and an acceptor that
 * validates with the same (type-blind) rule co-signs the burn.
 *
 * Shared by the builder and by the acceptor's `validateProposalParams` so both
 * sides reject the same shapes.
 *
 * @throws {Error} when an amount is negative, when a `splice_in` declares a
 *                  withdrawal, or when a positive withdrawal names no address.
 */
export function assertSpliceAmountShape(params: SpliceParams): void {
  const withdrawAmount = params.withdrawAmount ?? 0n;
  const additionalAmount = params.additionalAmount ?? 0n;
  if (withdrawAmount < 0n || additionalAmount < 0n) {
    throw new Error('splice amounts must be non-negative');
  }
  if (withdrawAmount > 0n) {
    // R2-SPL-4: the builder creates the withdrawal output only for splice_out.
    if (params.type !== 'splice_out') {
      throw new Error(
        `a ${params.type} cannot withdraw ${withdrawAmount}: withdrawAmount and withdrawAddress `
        + 'are splice-out fields (a splice-in withdrawal would be dropped by the builder '
        + 'and burn the value)',
      );
    }
    if (!params.withdrawAddress) {
      throw new Error('splice-out with a positive withdrawAmount requires withdrawAddress');
    }
  }
}

/**
 * Build a validated SpliceTxDraft from channel + splice params.
 *
 * For splice-in:
 *   inputs  = [channel coin (latestCoinId), additional coin]
 *   outputs = [new channel coin at fundingAddress, sequence=0, settlement=false]
 *
 * For splice-out:
 *   inputs  = [channel coin (latestCoinId)]
 *   outputs = [new channel coin at fundingAddress, sequence=0, settlement=false]
 *             [withdrawal coin at withdrawAddress]
 *             [any extra outputs]
 *
 * The output channel coin always resets STATE(101)=0 so the new channel starts
 * from sequence 0 with a full WOTS signing budget.
 *
 * @param channel - Quiesced or active channel to splice.
 * @param params  - Splice parameters (type, amounts, addresses).
 * @returns Validated SpliceTxDraft.
 * @throws {SpliceBalanceConservationError} If output amounts do not sum to newTotalValue.
 * @throws {SpliceValueConservationError}   If the draft would pay out more than it spends (OMN-200).
 * @throws {SpliceInsufficientFundsError}   If splice-out exceeds channel holdings.
 */
export function buildSpliceTx(
  channel: OmniaChannel,
  params: SpliceParams,
): SpliceTxDraft {
  const tokenId = channel.tokenId ?? '0x00';
  // OMN-202: `channel` and `params` amounts are in *scaled* token units
  // (`tokenAmount = rawAtoms × 10^tokenScale`). The draft — like every other
  // Omnia draft — carries raw atoms, so convert once here. Native channels
  // (tokenScale 0) are unchanged.
  const toRaw = (amount: bigint): bigint => spliceAmountToRaw(channel, amount);

  // OMN-156/OMN-160/R2-SPL-4: every amount is non-negative, a withdrawal is
  // splice-out-only and a positive withdrawal must name an address.
  if (params.newTotalValue < 0n) {
    throw new SpliceInsufficientFundsError(channel.totalValue, params.newTotalValue);
  }
  assertSpliceAmountShape(params);
  const withdrawAmount = params.withdrawAmount ?? 0n;
  const additionalAmount = params.additionalAmount ?? 0n;
  for (const [partyId, amount] of Object.entries(params.newBalances)) {
    if (amount < 0n) throw new Error(`splice balance for ${partyId} must be non-negative`);
  }
  for (const extra of params.extraOutputs ?? []) {
    if (extra.amount < 0n) throw new Error('splice extra output amounts must be non-negative');
    if (!extra.address) throw new Error('splice extra outputs require an address');
  }
  if (params.type === 'splice_out') {
    const extraSum = (params.extraOutputs ?? []).reduce((a, o) => a + o.amount, 0n);
    const totalOutflow = withdrawAmount + extraSum;
    if (totalOutflow > channel.totalValue) {
      throw new SpliceInsufficientFundsError(channel.totalValue, totalOutflow);
    }
  }

  const balanceSum = Object.values(params.newBalances).reduce((a, b) => a + b, 0n);

  // `params.newTotalValue` is the amount that will remain locked in the new channel coin
  // after the splice.  `newBalances` must sum exactly to that value.
  // Withdrawals and extra outputs are separate outputs, already factored out by the
  // caller when computing `newTotalValue`.
  if (balanceSum !== params.newTotalValue) {
    throw new SpliceBalanceConservationError(params.newTotalValue, balanceSum);
  }

  const inputs: SpliceTxInput[] = [
    {
      coinId: COINID_ELTOO,
      address: channel.fundingAddress,
      amount: toRaw(channel.totalValue),
      tokenId,
    },
  ];

  if (params.type === 'splice_in' && params.additionalCoinId && params.additionalAmount) {
    // OMN-052: an unspecified address serializes to a placeholder, so the
    // transaction would not describe the coin being added. Fail closed.
    if (!params.additionalCoinAddress) {
      throw new Error('splice-in requires the additional coin address');
    }
    inputs.push({
      coinId: params.additionalCoinId,
      address: params.additionalCoinAddress,
      amount: toRaw(params.additionalAmount),
      tokenId,
    });
  }

  // A splice spends the old channel coin and creates a successor at the same
  // script. The channel script requires STATE(101) GT PREVSTATE(101) for a
  // non-settlement update, so the successor must advance the sequence. Resetting
  // to zero is not a WOTS-capacity reset and is rejected by the script.
  const nextSequence = channel.currentSequence + 1;
  const postSpliceChannel: OmniaChannel = {
    ...channel,
    totalValue: params.newTotalValue,
    balances: { ...params.newBalances },
  };
  const stateCommitment = bytesToHex(computeStateCommitmentV2(
    postSpliceChannel,
    nextSequence,
    params.newBalances,
    [],
    { settlement: false },
  ));
  const outputs: SpliceTxOutput[] = [
    {
      address: channel.fundingAddress,
      amount: toRaw(balanceSum),
      tokenId,
      storeState: true,
      stateVarSettlement: false,
      stateVarSequence: nextSequence,
      stateVarCommitment: stateCommitment,
      // OMN-097: a v2 script requires the successor to keep the channel domain.
      ...(new RegExp(`STATE\\(${STATE_DOMAIN_PORT}\\)`, 'i').test(channel.fundingScript)
        ? { stateVarDomain: channel.channelId }
        : {}),
    },
  ];

  if (params.type === 'splice_out' && params.withdrawAmount && params.withdrawAmount > 0n && params.withdrawAddress) {
    outputs.push({
      address: params.withdrawAddress,
      amount: toRaw(params.withdrawAmount),
      tokenId,
      storeState: false,
      stateVarSettlement: false,
      stateVarSequence: 0,
    });
  }

  for (const extra of params.extraOutputs ?? []) {
    outputs.push({
      address: extra.address,
      amount: toRaw(extra.amount),
      tokenId: extra.tokenId ?? tokenId,
      storeState: false,
      stateVarSettlement: false,
      stateVarSequence: 0,
    });
  }

  // OMN-200: prove value conservation on the actual draft instead of relying on
  // the signed `newTotalValue` identity. A draft may keep a fee (inputs above
  // outputs) but must never pay out more than it spends — that spend can never
  // confirm, yet both parties would have signed it.
  const inputTotal = inputs.reduce((sum, input) => sum + input.amount, 0n);
  const outputTotal = outputs.reduce((sum, output) => sum + output.amount, 0n);
  if (outputTotal > inputTotal) {
    throw new SpliceValueConservationError(inputTotal, outputTotal);
  }

  return {
    inputs,
    outputs,
    channelId: channel.channelId,
    nextSequence,
    params,
  };
}

/**
 * Convert a SpliceTxDraft to canonical Minima binary TX bytes.
 *
 * The resulting bytes cover inputs, outputs, and state variables and are
 * suitable for WOTS signing. Both parties sign the same bytes independently;
 * the final splice TX assembles both signatures into the witness.
 */
export function spliceDraftToMinimaBytes(draft: SpliceTxDraft): Uint8Array {
  const toHex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

  const svToJson = (
    port: number,
    value: string | number | bigint | boolean | Uint8Array,
    type: 'bool' | 'number' | 'hex' | 'string',
  ): { port: number; svtype: string; data: string } => {
    let data: string;
    let svtype: string;
    if (typeof value === 'bigint') {
      data = value.toString();
      svtype = 'number';
    } else if (typeof value === 'boolean') {
      data = value ? 'true' : 'false';
      svtype = 'bool';
    } else if (value instanceof Uint8Array) {
      data = '0x' + toHex(value);
      svtype = 'hex';
    } else if (typeof value === 'number') {
      data = value.toString();
      svtype = 'number';
    } else {
      data = String(value);
      svtype = type;
    }
    return { port, svtype, data };
  };

  const inputs = draft.inputs.map(inp => ({
    coinid: inp.coinId,
    // OMN-051: draft amounts are atoms; core's JSON serializer parses decimal
    // MINIMA. An integer string here means scale-zero MiniNumber (10^44x too
    // large), so convert at the boundary.
    amount: atomsToAmount(inp.amount),
    address: inp.address,
    tokenid: inp.tokenId,
    storestate: false,
    mmrentry: '0',
    spent: false,
    created: '0',
    state: [],
  }));

  const outputs = draft.outputs.map(out => ({
    amount: atomsToAmount(out.amount),
    address: out.address,
    tokenid: out.tokenId,
    storestate: out.storeState ?? false,
    mmrentry: '0',
    spent: false,
    created: '0',
    state: out.storeState
      ? [
          svToJson(STATE_SETTLEMENT_PORT, out.stateVarSettlement, 'bool'),
          svToJson(STATE_SEQUENCE_PORT, out.stateVarSequence, 'number'),
          ...(out.stateVarCommitment !== undefined
            ? [svToJson(STATE_COMMITMENT_V2_PORT, out.stateVarCommitment, 'hex')]
            : []),
          ...(out.stateVarDomain !== undefined
            ? [svToJson(STATE_DOMAIN_PORT, out.stateVarDomain, 'hex')]
            : []),
        ]
      : [],
  }));

  const domain = draft.outputs.find((out) => out.storeState)?.stateVarDomain;
  const state = [
    svToJson(STATE_SETTLEMENT_PORT, false, 'bool'),
    svToJson(STATE_SEQUENCE_PORT, BigInt(draft.nextSequence), 'number'),
    ...(domain === undefined ? [] : [svToJson(STATE_DOMAIN_PORT, domain, 'hex')]),
  ];

  return serializeTransaction(JSON.stringify({ inputs, outputs, state, linkhash: '0x00' }));
}

/**
 * Compute a 32-byte digest over the splice TX draft for WOTS signing.
 * This is the canonical message both parties sign to authorize the splice.
 */
export function computeSpliceTxDigest(draft: SpliceTxDraft): Uint8Array {
  // Sign the same canonical Minima bytes the chain will execute. A JSON draft
  // digest is not the transaction digest and cannot be verified on-chain.
  return sha3_256(spliceDraftToMinimaBytes(draft));
}
