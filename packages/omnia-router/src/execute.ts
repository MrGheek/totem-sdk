import { bytesToHex, sha3_256 } from '@totemsdk/core';
import { validateChannelSpend, validateRoute, validateRoutingHop, swapIntermediary, type RouteBinding } from './route-validation.js';
import { hopTimeout, planRouteExpiry, type ExpiryPolicy } from './expiry.js';
import { SCALE } from './rates.js';
import type { SettledSegment } from './durable-router-ledger.js';
import type {
  ChannelOps,
  RouterChannel,
  Route,
  CrossTokenRoute,
  PaymentRequest,
  PaymentResult,
  PendingRefund,
  LeaseProvider,
  SwapHop,
  RoutingHop,
  ChannelHTLC,
  RouterFeeProof,
  RouterSignedState,
  RouterStateTransition,
} from './types.js';

// ─── Type guard ───────────────────────────────────────────────────────────────

function isSwapHop(hop: RoutingHop | SwapHop): hop is SwapHop {
  return (hop as SwapHop).isSwap === true;
}

/**
 * A segment in route order: newly locked by this run, or recorded settled by an
 * earlier run (OMN-199).
 *
 * R2-RTR-3: a segment the ledger matched by hashlock has no htlcId — the
 * earlier run locked it and this run only knows the payment hashlock — so it is
 * reported as settled without an id rather than inventing one.
 */
type PlannedSegment =
  | { channelId: string; htlcId: string; alreadySettled: boolean }
  | { channelId: string; htlcId?: undefined; alreadySettled: true };

/**
 * Durable settled-segment sink (OMN-199).
 *
 * The host passes the router's durable ledger (`createDurableRouterLedger`), or
 * any store with the same shape. Executors write each segment **after** the
 * preimage reveal that settled it and **before** the next reveal, so a crash
 * mid-route never loses which segments already settled. When `isSettled` is
 * present, a re-run skips a segment that is already recorded instead of
 * locking it a second time.
 *
 * R2-RTR-3: a re-run normally starts from a route it has to rebuild, so its
 * hops carry no `htlcId` and the htlcId-keyed `isSettled` above can never
 * match — the re-run would lock and settle the same hashlock again. When
 * `isSettledByHashlock` is present, a hop without an `htlcId` is checked by the
 * payment hashlock it is about to lock instead.
 */
export interface SettledSegmentSink {
  isSettled?(channelId: string, htlcId: string): Promise<boolean> | boolean;
  /** R2-RTR-3: true when this channel already settled a segment for `hashlock`. */
  isSettledByHashlock?(channelId: string, hashlock: string): Promise<boolean> | boolean;
  /**
   * R2-CON-12: durable write-ahead of a reveal.
   *
   * `fulfillHTLC` persists the fulfilled channel state as part of the reveal.
   * Recording the settled segment only afterwards left a crash window in which
   * the reveal was durable but the journal was not — a re-run then saw "not
   * settled", locked the hashlock again and settled it twice. When this method
   * is present the executor writes the intent here **before** the reveal and
   * promotes it with {@link recordSettled} afterwards.
   *
   * A sink that omits it keeps the legacy post-reveal ordering.
   */
  beginSettled?(segment: SettledSegment): Promise<void> | void;
  /**
   * R2-CON-12: drop a write-ahead intent whose reveal was refused before it
   * committed (nothing was revealed, so there is nothing to recover).
   */
  discardSettlement?(channelId: string, htlcId: string): Promise<void> | void;
  /** R2-CON-12: intents left behind by a crash, for {@link reconcileSettlementIntents}. */
  listSettlementIntents?(): Promise<SettledSegment[]> | SettledSegment[];
  recordSettled(segment: SettledSegment): Promise<void> | void;
}

function revalidationErrorCode(message: string): string | undefined {
  return message.includes('ROUTE_REVALIDATION_FAILED') ? 'ROUTE_REVALIDATION_FAILED' : undefined;
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

/** Determine the counterparty public key digest relative to the local signer. */
function counterpartPkd(channel: RouterChannel): string {
  const localPkd = channel.localSigner?.publicKeyDigest;
  const other = channel.parties.find(p => p.publicKeyDigest !== localPkd);
  if (!other) throw new Error(`Channel ${channel.channelId}: cannot determine counterpart`);
  return other.publicKeyDigest;
}

/**
 * Best-effort timeout of a set of locked HTLCs.
 * Errors from individual timeoutHTLC calls are silently ignored so rollback
 * always completes as many cancellations as possible.
 */
/** Raised when rollback could not release every HTLC (CAN-015). */
export class PendingRefundError extends Error {
  constructor(public readonly pendingRefunds: PendingRefund[]) {
    super(
      `${pendingRefunds.length} HTLC(s) could not be released before their timeout block; `
      + 'liquidity remains locked',
    );
    this.name = 'PendingRefundError';
  }
}

async function cancelHtlcs(
  ops:            ChannelOps,
  channels:       Map<string, RouterChannel>,
  locked:         Array<{ channelId: string; htlcId: string }>,
  leaseProviders: Map<string, LeaseProvider>,
  pending:        PendingRefund[],
): Promise<void> {
  for (const { channelId, htlcId } of [...locked].reverse()) {
    const ch = channels.get(channelId);
    const lp = leaseProviders.get(channelId);
    if (!ch || !lp) {
      // OMN-082 (CAN-015): a missing dependency is not a released lock. Record
      // the obligation so the caller is never told rollback was clean.
      pending.push({
        channelId,
        htlcId,
        reason: !ch
          ? `channel ${channelId} is no longer in the routing view`
          : `no lease provider for channel ${channelId}`,
      });
      continue;
    }
    try {
      const res = await ops.timeoutHTLC(ch, htlcId, lp);
      channels.set(channelId, res.channel);
    } catch (err) {
      // CAN-015: timeoutHTLC refuses to release before the timeout block, which
      // is the normal case for a payment that just failed. Record the lock
      // instead of reporting a clean failure.
      const htlc = ch.pendingHTLCs.find(h => h.htlcId === htlcId);
      pending.push({
        channelId,
        htlcId,
        reason: err instanceof Error ? err.message : String(err),
        ...(htlc ? { timeoutBlock: htlc.timeoutBlock.toString() } : {}),
      });
    }
  }
}

// ─── Single-token multi-hop payment ──────────────────────────────────────────

/**
 * Execute a single-token multi-hop payment atomically:
 *
 * 1. Forward phase — lock HTLCs across each hop in route.hops.
 * 2. Reveal phase — reveal preimage via fulfillHTLC in reverse order.
 *
 * Rollback (best-effort timeoutHTLC on all still-pending locks) fires on ANY
 * failure, including failures that occur during the reveal phase — so stranded
 * HTLCs are never left behind silently.
 *
 * `paymentRequest.preimage` MUST be set (buildPaymentRequest sets it).
 *
 * The `channels` map is updated in-place after each HTLC operation.
 */
export async function executeMultiHopPayment(
  ops:            ChannelOps,
  channels:       Map<string, RouterChannel>,
  route:          Route,
  paymentRequest: PaymentRequest,
  leaseProviders: Map<string, LeaseProvider>,
  binding?:       RouteBinding,
  expiry?:        ExpiryPolicy,
  settledSegments?: SettledSegmentSink,
): Promise<PaymentResult> {
  /** Locks rollback could not release (CAN-015). */
  const pendingRefunds: PendingRefund[] = [];
  const failed = (result: PaymentResult): PaymentResult =>
    pendingRefunds.length > 0 ? { ...result, pendingRefunds: [...pendingRefunds] } : result;
  const preimage = paymentRequest.preimage;
  if (!preimage) {
    return failed({ success: false, state: 'failed', terminal: true, error: 'paymentRequest.preimage is required for execution', settledHops: [] });
  }

  const plainHops = route.hops.filter(h => !isSwapHop(h)) as RoutingHop[];

  // OMN-080: this entry point settles a single asset. A swap hop belongs to
  // executeCrossTokenPayment; silently dropping them used to let a swap-only
  // route report success with nothing settled.
  if (plainHops.length !== route.hops.length) {
    return failed({
      success: false,
      state: 'failed',
      terminal: true,
      error: 'executeMultiHopPayment received a route with swap hops; use executeCrossTokenPayment',
      settledHops: [],
    });
  }
  if (plainHops.length === 0) {
    return failed({
      success: false,
      state: 'failed',
      terminal: true,
      error: 'route has no executable hops',
      settledHops: [],
    });
  }

  // Fee-aware per-hop amounts. Each hop locks the payment plus the fees of the
  // downstream intermediaries; the fee for the final edge belongs to the
  // recipient and is not charged. Intermediary i retains
  // hopAmount[i] - hopAmount[i+1]. With no fee rates this is the legacy
  // same-amount behaviour.
  const fees = plainHops.map((hop) =>
    hop.feeRate && hop.feeRate > 0n ? (paymentRequest.amount * hop.feeRate) / SCALE : 0n,
  );
  for (let i = 0; i < plainHops.length; i++) {
    const downstream = fees.slice(i, Math.max(i, fees.length - 1)).reduce((a, b) => a + b, 0n);
    plainHops[i].amount = paymentRequest.amount + downstream;
  }

  const routeValidation = validateRoute(channels, route, {
    payer: binding?.payer ?? plainHops[0]!.from,
    recipient: binding?.recipient ?? plainHops[plainHops.length - 1]!.to,
    amount: paymentRequest.amount,
    tokenId: paymentRequest.tokenId,
  });
  if (!routeValidation.ok) {
    return failed({
      success: false,
      error: `ROUTE_REVALIDATION_FAILED: ${routeValidation.error}`,
      errorCode: 'ROUTE_REVALIDATION_FAILED',
      settledHops: [],
    });
  }

  // OMN-081: derive the deadline spread from the channels' contest windows and
  // refuse the route if the requested expiry cannot fit every hop.
  const expiryPlan = planRouteExpiry(channels, route, paymentRequest.expiryBlock, plainHops.length, expiry ?? {});
  if (!expiryPlan.ok) {
    return failed({
      success: false,
      state: 'failed',
      terminal: true,
      error: `EXPIRY_PLAN_FAILED: ${expiryPlan.error}`,
      errorCode: 'EXPIRY_PLAN_FAILED',
      settledHops: [],
    });
  }

  const locked: Array<{ channelId: string; htlcId: string }> = [];
  /**
   * Every segment in route order: newly locked now, or recorded by a previous
   * run and already settled (OMN-199). Only `locked` is eligible for rollback.
   */
  const planned: PlannedSegment[] = [];

  // ── Forward: lock HTLCs ───────────────────────────────────────────────────
  for (let i = 0; i < plainHops.length; i++) {
    const hop     = plainHops[i];
    const channel = channels.get(hop.channelId);
    if (!channel) {
      await cancelHtlcs(ops, channels, locked, leaseProviders, pendingRefunds);
      return failed({ success: false, error: `Channel ${hop.channelId} not found`, settledHops: [] });
    }

    // OMN-199: a segment already recorded as settled must not be locked again.
    if (hop.htlcId && await settledSegments?.isSettled?.(hop.channelId, hop.htlcId)) {
      planned.push({ channelId: hop.channelId, htlcId: hop.htlcId, alreadySettled: true });
      continue;
    }

    // R2-RTR-3: a route rebuilt by a re-route carries no htlcId, so the check
    // above can never match and the hop would be locked (and the same hashlock
    // settled) a second time. Ask the ledger by the hashlock this hop is about
    // to lock instead; a hit means an earlier run already settled it.
    if (
      !hop.htlcId
      && await settledSegments?.isSettledByHashlock?.(hop.channelId, paymentRequest.hashlock)
    ) {
      planned.push({ channelId: hop.channelId, alreadySettled: true });
      continue;
    }

    const lp = leaseProviders.get(hop.channelId);
    if (!lp) {
      await cancelHtlcs(ops, channels, locked, leaseProviders, pendingRefunds);
      return failed({ success: false, error: `No lease provider for channel ${hop.channelId}`, settledHops: [] });
    }
    const hopValidation = validateRoutingHop(channels, hop);
    if (!hopValidation.ok) {
      await cancelHtlcs(ops, channels, locked, leaseProviders, pendingRefunds);
      return failed({
        success: false,
        error: `ROUTE_REVALIDATION_FAILED: ${hopValidation.error}`,
        errorCode: 'ROUTE_REVALIDATION_FAILED',
        settledHops: [],
      });
    }

    // Timeouts decrease toward the recipient so each hop has time to claim.
    const timeoutBlock = hopTimeout(paymentRequest.expiryBlock, expiryPlan.plan.delta, i);

    let addResult: { channel: RouterChannel; htlcId: string; error?: string };
    try {
      addResult = await ops.addHTLC(channel, {
        amount:                     hop.amount,
        hashlock:                   paymentRequest.hashlock,
        timeoutBlock,
        direction:                  'offered',
        counterpartPublicKeyDigest: counterpartPkd(channel),
      }, lp);
    } catch (err) {
      await cancelHtlcs(ops, channels, locked, leaseProviders, pendingRefunds);
      return failed({ success: false, error: String(err), settledHops: [] });
    }

    if (addResult.error) {
      await cancelHtlcs(ops, channels, locked, leaseProviders, pendingRefunds);
      return failed({ success: false, error: addResult.error, settledHops: [] });
    }

    channels.set(hop.channelId, addResult.channel);
    hop.htlcId = addResult.htlcId;
    locked.push({ channelId: hop.channelId, htlcId: addResult.htlcId });
    planned.push({ channelId: hop.channelId, htlcId: addResult.htlcId, alreadySettled: false });
  }

  // ── Backward: reveal preimage ─────────────────────────────────────────────
  // Track fulfilled IDs so that on failure we can timeout only the still-pending
  // ones (already-fulfilled HTLCs are irreversible and must not be retouched).
  const settled: string[]    = [];
  const fulfilledSet         = new Set<string>();
  const feeProofs: RouterFeeProof[] = [];

  for (const segment of [...planned].reverse()) {
    if (segment.alreadySettled) {
      // Recorded settled by an earlier run: nothing left to reveal on this hop.
      // R2-RTR-3: a hashlock-matched segment has no htlcId to report — it was
      // locked and revealed by the run that recorded it.
      if (segment.htlcId !== undefined) {
        settled.push(segment.htlcId);
        fulfilledSet.add(segment.htlcId);
      }
      continue;
    }

    const { channelId, htlcId } = segment;
    const channel = channels.get(channelId)!;
    const lp      = leaseProviders.get(channelId)!;

    // R2-CON-12: write the settlement ahead of the irreversible reveal. The
    // previous order was reveal → journal, so a crash between the two left the
    // fulfilled channel durable with no record that the hashlock had settled and
    // a re-route locked it again. Recovery promotes or drops the intent by
    // looking at the HTLC's status (see reconcileSettlementIntents).
    let intent: SettledSegment | undefined;
    if (settledSegments?.beginSettled) {
      const lockedHtlc = channel.pendingHTLCs.find(h => h.htlcId === htlcId);
      intent = {
        channelId,
        htlcId,
        preimage,
        settledAt: Date.now(),
        // R2-RTR-3: index the hashlock as well, so a rebuilt route that lost the
        // htlcId still sees this reveal.
        hashlock: lockedHtlc?.hashlock ?? paymentRequest.hashlock,
        tokenId: channel.tokenId,
        ...(lockedHtlc
          ? {
              senderPublicKeyDigest: lockedHtlc.senderPublicKeyDigest,
              recipientPublicKeyDigest: lockedHtlc.recipientPublicKeyDigest,
            }
          : {}),
      };
      try {
        await settledSegments.beginSettled(intent);
      } catch (err) {
        const stillPending = locked.filter(h => !fulfilledSet.has(h.htlcId));
        await cancelHtlcs(ops, channels, stillPending, leaseProviders, pendingRefunds);
        return failed({
          success: false,
          error: `SETTLEMENT_JOURNAL_FAILED: ${String(err)}`,
          settledHops: settled,
        });
      }
    }

    let fulfillResult: Awaited<ReturnType<ChannelOps['fulfillHTLC']>>;
    try {
      fulfillResult = await ops.fulfillHTLC(channel, htlcId, preimage, lp);
    } catch (err) {
      // The reveal's commit state is unknown (it may have persisted before
      // throwing), so the write-ahead intent is kept for recovery instead of
      // being assumed unused.
      const stillPending = locked.filter(h => !fulfilledSet.has(h.htlcId));
      await cancelHtlcs(ops, channels, stillPending, leaseProviders, pendingRefunds);
      return failed({ success: false, error: String(err), settledHops: settled });
    }

    if (fulfillResult.error) {
      // R2-CON-12: a guard refusal returns before anything is revealed, so the
      // write-ahead intent must not survive as a phantom settlement.
      try {
        await settledSegments?.discardSettlement?.(channelId, htlcId);
      } catch {
        // Recovery drops an intent whose HTLC is still pending anyway.
      }
      const stillPending = locked.filter(h => !fulfilledSet.has(h.htlcId));
      await cancelHtlcs(ops, channels, stillPending, leaseProviders, pendingRefunds);
      return failed({ success: false, error: fulfillResult.error, settledHops: settled });
    }

    channels.set(channelId, fulfillResult.channel);
    settled.push(htlcId);
    fulfilledSet.add(htlcId);

    // OMN-199: the reveal is irreversible, so the segment must be durable
    // before the next reveal. If the journal write fails we stop revealing and
    // roll back the still-pending locks rather than settle past the record.
    try {
      const settledHtlc = fulfillResult.channel.pendingHTLCs.find(h => h.htlcId === htlcId);
      await settledSegments?.recordSettled({
        channelId,
        htlcId,
        preimage,
        settledAt: Date.now(),
        // R2-RTR-3: record the hashlock the HTLC locked (the request's when the
        // channel no longer carries the fulfilled HTLC) so a re-route that lost
        // the htlcId can still see this segment as settled.
        hashlock: settledHtlc?.hashlock ?? paymentRequest.hashlock,
        tokenId: fulfillResult.channel.tokenId,
        ...(settledHtlc
          ? {
              senderPublicKeyDigest: settledHtlc.senderPublicKeyDigest,
              recipientPublicKeyDigest: settledHtlc.recipientPublicKeyDigest,
            }
          : {}),
      });
    } catch (err) {
      const stillPending = locked.filter(h => !fulfilledSet.has(h.htlcId));
      await cancelHtlcs(ops, channels, stillPending, leaseProviders, pendingRefunds);
      return failed({
        success: false,
        error: `SETTLEMENT_JOURNAL_FAILED: ${String(err)}`,
        settledHops: settled,
      });
    }

    // Build the verifiable fee proof for this settled hop (#29 / OMN-083).
    const htlc = fulfillResult.channel.pendingHTLCs.find(h => h.htlcId === htlcId);
    if (htlc) {
      const hopIndex = plainHops.findIndex(h => h.htlcId === htlcId);
      const hopAmount = hopIndex >= 0 ? plainHops[hopIndex]!.amount : htlc.amount;
      const downstream = hopIndex >= 0
        ? (plainHops[hopIndex + 1]?.amount ?? paymentRequest.amount)
        : paymentRequest.amount;
      const feeAmount = hopAmount > downstream ? hopAmount - downstream : 0n;

      if (fulfillResult.previousState && fulfillResult.nextState) {
        feeProofs.push(buildAuthenticatedRouterFeeProof(
          fulfillResult.channel,
          htlc,
          { previous: fulfillResult.previousState, next: fulfillResult.nextState },
          { feeAmount, settledAt: Date.now() },
        ));
      } else {
        // No authenticated state pair: emit a proof that says so, rather than a
        // descriptive hash masquerading as settlement evidence.
        feeProofs.push(buildRouterFeeProof(fulfillResult.channel, htlc, Date.now()));
      }
    }
  }

  return {
    success: true,
    state: 'recipient-settled',
    terminal: true,
    preimage,
    settledHops: settled,
    feeProofs,
  };
}

export const ROUTER_FEE_PROOF_DOMAIN = 'totemsdk/omnia-router/fee-proof/v2';

/** Port carrying the state commitment the proof binds (OMN-083). */
const STATE_COMMITMENT_V2_PORT = 102;

function commitmentOf(state: RouterSignedState, label: string): string {
  const value = state.stateVariables?.find((sv) => sv.port === STATE_COMMITMENT_V2_PORT);
  if (!value) throw new Error(`${label} is missing the port-102 commitment`);
  return String(value.value).replace(/^0x/i, '').toLowerCase();
}

function recipientOf(
  channel: RouterChannel,
  htlc: Pick<ChannelHTLC, 'recipientPublicKeyDigest'>,
): { partyId: string; publicKeyDigest: string } {
  const party = channel.parties.find((p) => p.publicKeyDigest === htlc.recipientPublicKeyDigest);
  if (!party) throw new Error('HTLC recipient is not a channel party');
  return { partyId: party.partyId, publicKeyDigest: party.publicKeyDigest };
}

/**
 * OMN-083: build a fee proof bound to the authenticated transition that settled
 * the HTLC.
 *
 * The proof carries both state commitments, the exact balance delta the
 * recipient received, and the fee the intermediary retained. A hash over
 * descriptive fields proves only that the caller's numbers are self-consistent;
 * this proves the payment happened on this channel.
 */
export function buildAuthenticatedRouterFeeProof(
  channel: RouterChannel,
  htlc: ChannelHTLC,
  transition: RouterStateTransition,
  options: { feeAmount?: bigint; settledAt?: number } = {},
): RouterFeeProof {
  const { previous, next } = transition;
  if (next.sequence <= previous.sequence) {
    throw new Error('successor state does not follow the predecessor');
  }
  const pending = previous.pendingHTLCs?.find((h) => h.htlcId === htlc.htlcId);
  if (!pending) throw new Error(`HTLC ${htlc.htlcId} is not pending in the predecessor state`);
  if (next.pendingHTLCs?.some((h) => h.htlcId === htlc.htlcId)) {
    throw new Error(`successor state still carries HTLC ${htlc.htlcId}`);
  }
  const recipient = recipientOf(channel, htlc);
  const balanceDelta = (next.balances[recipient.partyId] ?? 0n) - (previous.balances[recipient.partyId] ?? 0n);
  if (balanceDelta !== pending.amount) {
    throw new Error(
      `transition moves ${balanceDelta.toString()} to the recipient, not the HTLC amount ${pending.amount.toString()}`,
    );
  }

  const proof: RouterFeeProof = {
    channelId: channel.channelId,
    htlcId: htlc.htlcId,
    recipientPublicKeyDigest: recipient.publicKeyDigest,
    amount: pending.amount,
    tokenId: channel.tokenId,
    settledAt: options.settledAt ?? Date.now(),
    authenticated: true,
    ...(options.feeAmount !== undefined ? { feeAmount: options.feeAmount } : {}),
    previousSequence: previous.sequence,
    sequence: next.sequence,
    previousStateCommitmentV2: commitmentOf(previous, 'predecessor state'),
    stateCommitmentV2: commitmentOf(next, 'successor state'),
    balanceDelta,
    proofHash: '',
  };
  proof.proofHash = computeRouterFeeProofHash(proof);
  return proof;
}

/**
 * Legacy descriptive proof. Kept for callers that only need a provenance
 * record; it is explicitly **not** settlement evidence (OMN-083).
 */
export function buildRouterFeeProof(
  channel: RouterChannel,
  htlc: ChannelHTLC,
  settledAt?: number,
): RouterFeeProof {
  const proof: RouterFeeProof = {
    channelId: channel.channelId,
    htlcId: htlc.htlcId,
    recipientPublicKeyDigest: htlc.recipientPublicKeyDigest,
    amount: htlc.amount,
    tokenId: channel.tokenId,
    settledAt: settledAt ?? Date.now(),
    authenticated: false,
    proofHash: '',
  };
  proof.proofHash = computeRouterFeeProofHash(proof);
  return proof;
}

export function computeRouterFeeProofHash(proof: RouterFeeProof): string {
  const { proofHash, ...rest } = proof;
  const input = `${ROUTER_FEE_PROOF_DOMAIN}|${canonicalJson(rest)}`;
  return bytesToHex(sha3_256(new TextEncoder().encode(input)));
}

export interface VerifyRouterFeeProofOptions {
  /**
   * Optional signature check over the successor state. The router is runtime
   * neutral, so bilateral authorization is verified by the caller that holds
   * the channel keys.
   */
  verifySignature?: (state: RouterSignedState, party: { partyId: string; publicKeyDigest: string }) => boolean;
}

/** Re-derive an authenticated fee proof from the states it claims. */
export function verifyRouterFeeProof(
  channel: RouterChannel,
  transition: RouterStateTransition,
  proof: RouterFeeProof,
  options: VerifyRouterFeeProofOptions = {},
): boolean {
  try {
    if (proof.authenticated !== true) return false;
    if (proof.channelId !== channel.channelId) return false;
    if (proof.previousSequence !== transition.previous.sequence) return false;
    if (proof.sequence !== transition.next.sequence) return false;

    const pending = transition.previous.pendingHTLCs?.find((h) => h.htlcId === proof.htlcId);
    if (!pending) return false;
    if (transition.next.pendingHTLCs?.some((h) => h.htlcId === proof.htlcId)) return false;

    const recipient = recipientOf(channel, { recipientPublicKeyDigest: proof.recipientPublicKeyDigest });
    const delta = (transition.next.balances[recipient.partyId] ?? 0n)
      - (transition.previous.balances[recipient.partyId] ?? 0n);
    if (delta !== proof.balanceDelta) return false;
    if (delta !== proof.amount || pending.amount !== proof.amount) return false;
    if (commitmentOf(transition.previous, 'predecessor state') !== proof.previousStateCommitmentV2) return false;
    if (commitmentOf(transition.next, 'successor state') !== proof.stateCommitmentV2) return false;

    const { proofHash, ...rest } = proof;
    if (computeRouterFeeProofHash({ ...rest, proofHash: '' }) !== proofHash) return false;

    if (options.verifySignature) {
      for (const party of channel.parties) {
        if (!options.verifySignature(transition.next, { partyId: party.partyId, publicKeyDigest: party.publicKeyDigest })) {
          return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

function canonicalJson(value: unknown): string {
  if (typeof value === 'bigint') return JSON.stringify({ __bigint: value.toString() });
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    const pairs = keys
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .filter((p) => p !== `${JSON.stringify('')}:null`);
    return `{${pairs.join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Cancel all pending HTLCs on a route by calling timeoutHTLC on each hop.
 * Call this explicitly to roll back before or without attempting execution.
 */
export async function cancelPayment(
  ops:            ChannelOps,
  channels:       Map<string, RouterChannel>,
  route:          Route,
  leaseProviders: Map<string, LeaseProvider>,
): Promise<void> {
  const hopsWithHtlc = route.hops.filter(h => h.htlcId && !isSwapHop(h)) as RoutingHop[];
  // CAN-015: cancellation is best-effort; locks that are still before their
  // timeout block are collected rather than silently reported as released.
  const pendingRefunds: PendingRefund[] = [];
  await cancelHtlcs(
    ops,
    channels,
    hopsWithHtlc.map(h => ({ channelId: h.channelId, htlcId: h.htlcId! })),
    leaseProviders,
    pendingRefunds,
  );
  if (pendingRefunds.length > 0) {
    throw new PendingRefundError(pendingRefunds);
  }
}

// ─── Cross-token multi-hop payment ───────────────────────────────────────────

function sameAsset(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

interface DeliveredAsset {
  amount: bigint;
  tokenId: string;
}

/**
 * What the route actually hands the recipient: the swap's output when the last
 * hop is a swap, otherwise the last hop's amount and asset.
 */
function deliveredAssetOf(route: Route): DeliveredAsset {
  const last = route.hops[route.hops.length - 1]!;
  if (isSwapHop(last)) return { amount: last.amountOut, tokenId: last.tokenOut };
  return { amount: last.amount, tokenId: last.tokenId };
}

/** The route's first swap hop, with its position. */
function swapPosition(route: Route): { index: number; swap: SwapHop } | undefined {
  const index = route.hops.findIndex(isSwapHop);
  if (index < 0) return undefined;
  return { index, swap: route.hops[index] as SwapHop };
}

/**
 * Execute a cross-token payment atomically.
 *
 * For each SwapHop:
 *   1. Lock the inbound HTLC (tokenIn side).
 *   2. Lock the outbound HTLC (tokenOut side).
 *   Both use the same hashlock — the intermediary can only claim by revealing
 *   the preimage on both sides simultaneously.
 *
 * Then forward-locks all remaining non-swap hops, and reveals the preimage
 * backwards across all locked channels.
 *
 * Rollback fires on ANY failure (forward OR backward phase) by timing out
 * all still-pending locked HTLCs.
 *
 * `binding` (OMN-197) ties the route to the payment request: when omitted it is
 * derived from the route and the request (output-denominated requests bind the
 * delivered amount and asset; input-denominated requests bind the spent
 * amount and asset).
 * `settledSegments` (OMN-199) durably records each settled segment before the
 * next reveal and lets a re-run skip a segment that already settled.
 */
export async function executeCrossTokenPayment(
  ops:            ChannelOps,
  channels:       Map<string, RouterChannel>,
  route:          CrossTokenRoute,
  paymentRequest: PaymentRequest,
  leaseProviders: Map<string, LeaseProvider>,
  expiry?:        ExpiryPolicy,
  binding?:       RouteBinding,
  settledSegments?: SettledSegmentSink,
): Promise<PaymentResult> {
  /** Locks rollback could not release (CAN-015). */
  const pendingRefunds: PendingRefund[] = [];
  const failed = (result: PaymentResult): PaymentResult =>
    pendingRefunds.length > 0 ? { ...result, pendingRefunds: [...pendingRefunds] } : result;
  const preimage = paymentRequest.preimage;
  if (!preimage) {
    return failed({ success: false, state: 'failed', terminal: true, error: 'paymentRequest.preimage is required for execution', settledHops: [] });
  }

  if (!Array.isArray(route.hops) || route.hops.length === 0) {
    return failed({
      success: false,
      error: 'ROUTE_REVALIDATION_FAILED: route has no hops',
      errorCode: 'ROUTE_REVALIDATION_FAILED',
      settledHops: [],
    });
  }

  const firstHop = route.hops[0] as RoutingHop;
  const lastHop = route.hops[route.hops.length - 1] as RoutingHop;
  const delivered = deliveredAssetOf(route);
  const swapAt = swapPosition(route);

  // OMN-197: bind the route to the request BEFORE anything is locked. A route
  // that delivers another amount or another asset (or spends another amount
  // than the request) is refused here instead of executing and reporting a
  // settlement the caller did not ask for.
  let requestedAmount = binding?.amount;
  let requestedToken = binding?.tokenId;
  if (requestedAmount === undefined || requestedToken === undefined) {
    const requestNamesOutput = sameAsset(paymentRequest.tokenId, delivered.tokenId);
    if (requestNamesOutput) {
      requestedAmount ??= paymentRequest.amount;
      requestedToken ??= paymentRequest.tokenId;
    } else if (swapAt) {
      if (!sameAsset(swapAt.swap.tokenIn, paymentRequest.tokenId)) {
        return failed({
          success: false,
          error: `ROUTE_TOKEN_MISMATCH: request spends ${paymentRequest.tokenId}, route spends ${swapAt.swap.tokenIn}`,
          errorCode: 'ROUTE_TOKEN_MISMATCH',
          settledHops: [],
        });
      }
      if (swapAt.swap.amountIn !== paymentRequest.amount) {
        return failed({
          success: false,
          error: `ROUTE_AMOUNT_MISMATCH: request spends ${paymentRequest.amount}, route spends ${swapAt.swap.amountIn}`,
          errorCode: 'ROUTE_AMOUNT_MISMATCH',
          settledHops: [],
        });
      }
      requestedAmount ??= delivered.amount;
      requestedToken ??= delivered.tokenId;
    } else {
      // No swap hop: the delivered asset IS the spent asset, so a request in
      // another token can never be honoured.
      return failed({
        success: false,
        error: `ROUTE_TOKEN_MISMATCH: request expects ${paymentRequest.tokenId}, route delivers ${delivered.tokenId}`,
        errorCode: 'ROUTE_TOKEN_MISMATCH',
        settledHops: [],
      });
    }
  }

  // The post-swap leg carries the swap's output; a hop that quietly pays less
  // (or another asset) would otherwise settle while the recipient receives
  // neither the requested amount nor the requested token.
  if (swapAt) {
    for (const hop of route.hops.slice(swapAt.index + 1)) {
      if (!sameAsset(hop.tokenId, swapAt.swap.tokenOut)) {
        return failed({
          success: false,
          error: `ROUTE_TOKEN_MISMATCH: hop ${hop.channelId} carries ${hop.tokenId}, not the swap output ${swapAt.swap.tokenOut}`,
          errorCode: 'ROUTE_TOKEN_MISMATCH',
          settledHops: [],
        });
      }
      if (hop.amount !== swapAt.swap.amountOut) {
        return failed({
          success: false,
          error: `ROUTE_AMOUNT_MISMATCH: hop ${hop.channelId} delivers ${hop.amount}, not the swap output ${swapAt.swap.amountOut}`,
          errorCode: 'ROUTE_AMOUNT_MISMATCH',
          settledHops: [],
        });
      }
    }
  }

  if (delivered.amount !== requestedAmount) {
    return failed({
      success: false,
      error: `ROUTE_AMOUNT_MISMATCH: route delivers ${delivered.amount}, request expects ${requestedAmount}`,
      errorCode: 'ROUTE_AMOUNT_MISMATCH',
      settledHops: [],
    });
  }
  if (!sameAsset(delivered.tokenId, requestedToken)) {
    return failed({
      success: false,
      error: `ROUTE_TOKEN_MISMATCH: route delivers ${delivered.tokenId}, request expects ${requestedToken}`,
      errorCode: 'ROUTE_TOKEN_MISMATCH',
      settledHops: [],
    });
  }

  const routeValidation = validateRoute(channels, route, {
    payer: binding?.payer ?? firstHop.from,
    recipient: binding?.recipient ?? lastHop.to,
    amount: requestedAmount,
    tokenId: requestedToken,
  });
  if (!routeValidation.ok) {
    return failed({
      success: false,
      error: `ROUTE_REVALIDATION_FAILED: ${routeValidation.error}`,
      errorCode: 'ROUTE_REVALIDATION_FAILED',
      settledHops: [],
    });
  }

  // OMN-081: one lock per routing hop, two per swap hop. Derive the spread from
  // the channels' contest windows before anything is locked.
  const lockCount = route.hops.reduce((count, hop) => count + (isSwapHop(hop) ? 2 : 1), 0);
  const expiryPlan = planRouteExpiry(channels, route, paymentRequest.expiryBlock, lockCount, expiry ?? {});
  if (!expiryPlan.ok) {
    return failed({
      success: false,
      state: 'failed',
      terminal: true,
      error: `EXPIRY_PLAN_FAILED: ${expiryPlan.error}`,
      errorCode: 'EXPIRY_PLAN_FAILED',
      settledHops: [],
    });
  }

  const locked: Array<{ channelId: string; htlcId: string }> = [];
  /**
   * Every lock in route order: newly locked now or recorded as settled by an
   * earlier run (OMN-199). Only `locked` participates in rollback.
   */
  const planned: PlannedSegment[] = [];

  /**
   * Lock a single HTLC, add it to `locked`, and return the htlcId.
   * Throws on any error so callers can handle rollback uniformly.
   */
  async function lockHTLC(
    channelId:    string,
    amount:       bigint,
    hashlock:     string,
    timeoutBlock: bigint,
    tokenId:      string,
    sender:       string,
  ): Promise<string> {
    const channel = channels.get(channelId);
    const lp      = leaseProviders.get(channelId);
    if (!channel) throw new Error(`Channel ${channelId} not found`);
    if (!lp)      throw new Error(`No lease provider for channel ${channelId}`);
    const spend = validateChannelSpend(channel, sender, amount, tokenId);
    if (!spend.ok) throw new Error(`ROUTE_REVALIDATION_FAILED: ${spend.error}`);

    // Let addHTLC exceptions propagate — they carry the original error message.
    const result = await ops.addHTLC(channel, {
      amount,
      hashlock,
      timeoutBlock,
      direction: 'offered',
      counterpartPublicKeyDigest: counterpartPkd(channel),
    }, lp);

    if (result.error) throw new Error(result.error);
    channels.set(channelId, result.channel);
    locked.push({ channelId, htlcId: result.htlcId });
    planned.push({ channelId, htlcId: result.htlcId, alreadySettled: false });
    return result.htlcId;
  }

  // ── Lock HTLCs in full route order with monotonically decreasing timeouts ──
  //
  // Correct HTLC safety requires timeouts to DECREASE toward the recipient:
  //   sender (highest timeout) → ... → recipient (lowest timeout)
  //
  // We iterate route.hops in their declared order.  For each RoutingHop we
  // consume one position.  For each SwapHop we consume two consecutive
  // positions: inbound channel first (higher timeout), outbound second (lower).
  //
  //   position 0: preHops[0]          ← highest timeout
  //   position 1: preHops[1]
  //   ...
  //   position k:   swapInbound
  //   position k+1: swapOutbound
  //   ...
  //   position n: postHops[last]      ← lowest timeout

  let pos = 0;
  for (const hop of route.hops) {
    if (isSwapHop(hop)) {
      // OMN-199: a swap whose inbound segment already settled recorded its
      // outbound reveal first (settlement runs backwards), so the whole swap is
      // done and must not be locked again.
      if (hop.htlcId && await settledSegments?.isSettled?.(hop.inboundChannelId, hop.htlcId)) {
        planned.push({ channelId: hop.inboundChannelId, htlcId: hop.htlcId, alreadySettled: true });
        pos += 2;
        continue;
      }
      // R2-RTR-3: a rebuilt route has no htlcId, so the check above cannot
      // match — ask by the hashlock this swap is about to lock instead.
      if (
        !hop.htlcId
        && await settledSegments?.isSettledByHashlock?.(hop.inboundChannelId, paymentRequest.hashlock)
      ) {
        planned.push({ channelId: hop.inboundChannelId, alreadySettled: true });
        pos += 2;
        continue;
      }
      // Inbound channel (sender → intermediary, tokenIn side)
      const inTimeout = hopTimeout(paymentRequest.expiryBlock, expiryPlan.plan.delta, pos++);
      try {
        hop.htlcId = await lockHTLC(
          hop.inboundChannelId,
          hop.amountIn,
          paymentRequest.hashlock,
          inTimeout,
          hop.tokenIn,
          hop.from,
        );
      } catch (err) {
        await cancelHtlcs(ops, channels, locked, leaseProviders, pendingRefunds);
        return failed({ success: false, error: `Inbound HTLC lock failed: ${String(err)}`, ...(revalidationErrorCode(String(err)) ? { errorCode: 'ROUTE_REVALIDATION_FAILED' } : {}), settledHops: [] });
      }

      // Outbound channel (intermediary → recipient, tokenOut side)
      const outTimeout = hopTimeout(paymentRequest.expiryBlock, expiryPlan.plan.delta, pos++);
      const intermediary = swapIntermediary(channels, hop);
      if (!intermediary) {
        await cancelHtlcs(ops, channels, locked, leaseProviders, pendingRefunds);
        return failed({
          success: false,
          error: `ROUTE_REVALIDATION_FAILED: no intermediary for ${hop.inboundChannelId}`,
          errorCode: 'ROUTE_REVALIDATION_FAILED',
          settledHops: [],
        });
      }
      try {
        await lockHTLC(
          hop.outboundChannelId,
          hop.amountOut,
          paymentRequest.hashlock,
          outTimeout,
          hop.tokenOut,
          intermediary,
        );
      } catch (err) {
        await cancelHtlcs(ops, channels, locked, leaseProviders, pendingRefunds);
        return failed({ success: false, error: `Outbound HTLC lock failed: ${String(err)}`, ...(revalidationErrorCode(String(err)) ? { errorCode: 'ROUTE_REVALIDATION_FAILED' } : {}), settledHops: [] });
      }
    } else {
      // OMN-199: never re-lock a segment the ledger already records as settled.
      if (hop.htlcId && await settledSegments?.isSettled?.(hop.channelId, hop.htlcId)) {
        planned.push({ channelId: hop.channelId, htlcId: hop.htlcId, alreadySettled: true });
        pos += 1;
        continue;
      }
      // R2-RTR-3: same hole as the swap branch — a rebuilt hop has no htlcId,
      // so match it by the hashlock it is about to lock onto this channel.
      if (
        !hop.htlcId
        && await settledSegments?.isSettledByHashlock?.(hop.channelId, paymentRequest.hashlock)
      ) {
        planned.push({ channelId: hop.channelId, alreadySettled: true });
        pos += 1;
        continue;
      }
      const timeout = hopTimeout(paymentRequest.expiryBlock, expiryPlan.plan.delta, pos++);
      try {
        hop.htlcId = await lockHTLC(
          hop.channelId,
          hop.amount,
          paymentRequest.hashlock,
          timeout,
          hop.tokenId,
          hop.from,
        );
      } catch (err) {
        await cancelHtlcs(ops, channels, locked, leaseProviders, pendingRefunds);
        return failed({ success: false, error: `Hop HTLC lock failed: ${String(err)}`, ...(revalidationErrorCode(String(err)) ? { errorCode: 'ROUTE_REVALIDATION_FAILED' } : {}), settledHops: [] });
      }
    }
  }

  // ── Reveal preimage backward ──────────────────────────────────────────────
  const settled: string[]   = [];
  const fulfilledSet        = new Set<string>();

  for (const segment of [...planned].reverse()) {
    if (segment.alreadySettled) {
      // R2-RTR-3: a hashlock-matched segment has no htlcId to report — it was
      // locked and revealed by the run that recorded it.
      if (segment.htlcId !== undefined) {
        settled.push(segment.htlcId);
        fulfilledSet.add(segment.htlcId);
      }
      continue;
    }

    const { channelId, htlcId } = segment;
    const channel = channels.get(channelId)!;
    const lp      = leaseProviders.get(channelId)!;

    // R2-CON-12: write-ahead the reveal (same reasoning as executeMultiHopPayment).
    if (settledSegments?.beginSettled) {
      const lockedHtlc = channel.pendingHTLCs.find(h => h.htlcId === htlcId);
      const intent: SettledSegment = {
        channelId,
        htlcId,
        preimage,
        settledAt: Date.now(),
        hashlock: lockedHtlc?.hashlock ?? paymentRequest.hashlock,
        tokenId: channel.tokenId,
        ...(lockedHtlc
          ? {
              senderPublicKeyDigest: lockedHtlc.senderPublicKeyDigest,
              recipientPublicKeyDigest: lockedHtlc.recipientPublicKeyDigest,
            }
          : {}),
      };
      try {
        await settledSegments.beginSettled(intent);
      } catch (err) {
        const stillPending = locked.filter(h => !fulfilledSet.has(h.htlcId));
        await cancelHtlcs(ops, channels, stillPending, leaseProviders, pendingRefunds);
        return failed({
          success: false,
          error: `SETTLEMENT_JOURNAL_FAILED: ${String(err)}`,
          settledHops: settled,
        });
      }
    }

    let fulfillResult: Awaited<ReturnType<ChannelOps['fulfillHTLC']>>;
    try {
      fulfillResult = await ops.fulfillHTLC(channel, htlcId, preimage, lp);
    } catch (err) {
      const stillPending = locked.filter(h => !fulfilledSet.has(h.htlcId));
      await cancelHtlcs(ops, channels, stillPending, leaseProviders, pendingRefunds);
      return failed({ success: false, error: String(err), settledHops: settled });
    }

    if (fulfillResult.error) {
      // R2-CON-12: nothing was revealed, so drop the write-ahead record.
      try {
        await settledSegments?.discardSettlement?.(channelId, htlcId);
      } catch {
        // Recovery drops an intent whose HTLC is still pending anyway.
      }
      const stillPending = locked.filter(h => !fulfilledSet.has(h.htlcId));
      await cancelHtlcs(ops, channels, stillPending, leaseProviders, pendingRefunds);
      return failed({ success: false, error: fulfillResult.error, settledHops: settled });
    }

    channels.set(channelId, fulfillResult.channel);
    settled.push(htlcId);
    fulfilledSet.add(htlcId);

    // OMN-199: durable before the next reveal, fail closed if it cannot be.
    try {
      const settledHtlc = fulfillResult.channel.pendingHTLCs.find(h => h.htlcId === htlcId);
      await settledSegments?.recordSettled({
        channelId,
        htlcId,
        preimage,
        settledAt: Date.now(),
        // R2-RTR-3: index the hashlock this lock settled so a re-route that
        // lost the htlcId still sees the segment as settled.
        hashlock: settledHtlc?.hashlock ?? paymentRequest.hashlock,
        tokenId: fulfillResult.channel.tokenId,
        ...(settledHtlc
          ? {
              senderPublicKeyDigest: settledHtlc.senderPublicKeyDigest,
              recipientPublicKeyDigest: settledHtlc.recipientPublicKeyDigest,
            }
          : {}),
      });
    } catch (err) {
      const stillPending = locked.filter(h => !fulfilledSet.has(h.htlcId));
      await cancelHtlcs(ops, channels, stillPending, leaseProviders, pendingRefunds);
      return failed({
        success: false,
        error: `SETTLEMENT_JOURNAL_FAILED: ${String(err)}`,
        settledHops: settled,
      });
    }
  }

  return { success: true, preimage, settledHops: settled };
}
