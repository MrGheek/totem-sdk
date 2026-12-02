/**
 * Splice peer round-trip (RFC-035 B1).
 *
 * Two-party splice over the coordination transport:
 *
 *   proposer ── SPLICE_PROPOSAL ─▶ acceptor
 *   proposer ◀─ SPLICE_ACCEPT   ── acceptor   (acceptor reserves a WOTS leaf)
 *   proposer ── SPLICE_FINALIZED ─▶ acceptor  (acceptor commits its leaf)
 *
 * Verify-before-sign: the acceptor cryptographically verifies the proposer's
 * signature over the splice digest (and `acceptSplice` binds the draft to the
 * local channel) before it signs. Each party commits/burns its **own** lease:
 * the proposer on `finalizeSplice`, the acceptor on `SPLICE_FINALIZED` (or burns
 * it when no confirmation arrives within the TTL).
 *
 * R2-SPL-2: SPLICE_FINALIZED is a *claim*, not evidence. Before the acceptor
 * treats the splice as done it resolves the predecessor from its own channel
 * store and observes the successor on chain itself (OMN-158, which the host
 * already did); a peer-named coin is never adopted.
 */

import { bytesToHex } from '@totemsdk/core';
import { verifyChannelSignature } from '@totemsdk/omnia';
import type {
  OmniaChannel,
  OmniaPeer,
  OmniaCoordination,
  CoordinationContext,
  CoordinationHandlers,
  CoordinationStore,
} from '@totemsdk/omnia';
import type {
  SpliceProposal,
  SpliceAcceptance,
  SpliceLeaseProvider,
  SpliceParams,
  SpliceTxDraft,
  QuiescedChannel,
  SplicedChannel,
} from './types.js';
import { proposeSpliceIn, proposeSpliceOut, acceptSplice, validateSpliceProposal, previewQuiescedChannel } from './splice.js';
import { finalizeSplice, assertSpliceProofCoverage, type FinalizeSpliceOptions } from './finalize.js';
import { quiesceChannel } from './quiesce.js';
import { computeSpliceTxDigest, spliceAmountToRaw } from './splice-tx.js';
import { observeSpliceSuccessor, type SpliceChainObserver } from './successor.js';
import { SpliceProposalReplayError } from './errors.js';

export type VerifySignature = (signature: Uint8Array, digest: Uint8Array, publicKeyDigest: string) => boolean;
export type ChannelStore = Map<string, OmniaChannel | QuiescedChannel>;

export interface SpliceApprovalRequest {
  channelId: string;
  spliceId: string;
  proposer: string;
  params: SpliceParams;
  /** R2-SPL-5: the local party the decision is taken for. */
  localPartyId: string;
  /** R2-SPL-5: the local entitlement before the splice, in channel units. */
  localBalanceBefore: bigint;
  /** R2-SPL-5: the local entitlement the proposal asks us to sign. */
  localBalanceAfter: bigint;
}
export type SpliceApproval = (request: SpliceApprovalRequest) => Promise<boolean>;

/** Per-splice material handed to the finalize step. */
export interface SpliceFinalizeContext {
  channel: OmniaChannel | QuiescedChannel;
  proposal: SpliceProposal;
  acceptance?: SpliceAcceptance;
}

/** Serialized spending proof material for one splice (OMN-053/OMN-203). */
export interface SpliceSpendingProofs {
  coinProofs: Uint8Array[];
  scriptProofs: Uint8Array[];
}

/**
 * R2-SPL-2: the SPLICE_FINALIZED payload.
 *
 * The proposer hands over the splice transaction id only. The successor coin id
 * is deliberately absent: it cannot be derived from the draft (the channel
 * input floats, COINID_ELTOO) and a peer-named coin is not evidence, so the
 * acceptor observes it itself. `channel`/`channelId`, when present, are treated
 * as claims to validate against local state, never as authority.
 */
export interface SpliceFinalizedPayload {
  spliceId?: unknown;
  channelId?: unknown;
  txId?: unknown;
  channel?: unknown;
}

/**
 * R2-SPL-2: what the acceptor co-signed for one splice. `channelId` mirrors the
 * acceptance; the rest is the outcome the successor coin must match on chain.
 */
interface AcceptedSpliceExpectation {
  channelId: string;
  totalValue: bigint;
  balances: Record<string, bigint>;
  nextSequence?: number;
}

/**
 * Finalize options may be static or a per-splice factory. The factory form is
 * how a coordinator supplies data that only exists for a specific splice
 * (spending proofs, a per-channel broadcaster) — OMN-203.
 */
export type SpliceFinalizeOptionsSource =
  | FinalizeSpliceOptions
  | ((context: SpliceFinalizeContext) => FinalizeSpliceOptions | Promise<FinalizeSpliceOptions>);

export interface SpliceCoordinationDeps {
  /** This peer's known channels (its own quiesced copies). */
  channels: ChannelStore;
  /** This peer's signer + WOTS lease provider. */
  leaseProvider: SpliceLeaseProvider;
  /** Signature verifier; defaults to `verifyChannelSignature` (RFC-037). */
  verifySignature?: VerifySignature;
  /**
   * R2-SPL-2: chain surface the *acceptor* uses to observe the successor coin
   * on SPLICE_FINALIZED. Optional so in-process constructions still compile,
   * but an acceptor without it fails closed: it will not activate a channel it
   * cannot verify on chain (the message carries a transaction id, not a coin).
   */
  chainProvider?: SpliceChainObserver;
  /** R2-SPL-2: successor observation timeout for the acceptor. Default 30s. */
  successorTimeoutMs?: number;
  /** R2-SPL-2: successor observation poll interval. Default 1s. */
  successorPollMs?: number;
  /** R2-SPL-2: confirmations required before the acceptor marks the splice active. Default 1. */
  confirmations?: number;
  /**
   * Finalize options (broadcast, mineDifficulty) — either fixed or resolved per
   * splice. The `broadcast` function defaults to `leaseProvider.broadcast`.
   */
  finalizeOptions?: SpliceFinalizeOptionsSource;
  /**
   * Supply the coin/script proofs for a specific splice (OMN-203). Without it a
   * coordinator can only finalize splices whose static finalize options already
   * carry proofs.
   */
  proofProvider?: (context: SpliceFinalizeContext) => Promise<SpliceSpendingProofs> | SpliceSpendingProofs;
  /**
   * Require a working broadcaster before the acceptor quiesces and signs
   * (default true). Set false only for in-process tests that do not publish.
   */
  requireBroadcast?: boolean;
  /** Consent gate for signing an acceptance (RFC-014 §6.3). */
  approval?: SpliceApproval;
  /** Called on the proposer when the splice finalizes. */
  onFinalized?: (channel: SplicedChannel, peer: OmniaPeer) => void;
  /** Acceptor reservation TTL before burn (default 24h). */
  ttlMs?: number;
}

export interface SpliceProposeParams {
  type: 'in' | 'out';
  additionalCoinId?: string;
  additionalAmount?: bigint;
  /** OMN-052: address of the coin being added; required for splice-in. */
  additionalCoinAddress?: string;
  withdrawAmount?: bigint;
  withdrawAddress?: string;
}

export interface SpliceCoordination {
  handlers: CoordinationHandlers;
  propose(
    peer: OmniaPeer,
    coordination: OmniaCoordination,
    channel: OmniaChannel | QuiescedChannel,
    params: SpliceProposeParams,
  ): Promise<SpliceProposal>;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

async function ensureQuiesced(
  channel: OmniaChannel | QuiescedChannel,
  leaseProvider: SpliceLeaseProvider,
): Promise<QuiescedChannel> {
  return channel.status === 'quiesced'
    ? (channel as QuiescedChannel)
    : quiesceChannel(channel as OmniaChannel, leaseProvider);
}

export function createSpliceCoordination(deps: SpliceCoordinationDeps): SpliceCoordination {
  const { channels, leaseProvider, approval, onFinalized } = deps;
  const verify: VerifySignature =
    deps.verifySignature ?? ((sig, digest, pkd) => verifyChannelSignature(sig, digest, pkd));
  const requireBroadcast = deps.requireBroadcast ?? true;
  const ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS;

  /**
   * OMN-203: resolve the finalize options for one splice. Per-splice data
   * (proofs, broadcaster) can now be supplied even though the coordination
   * object itself is constructed once.
   */
  const resolveFinalizeOptions = async (
    context: SpliceFinalizeContext,
  ): Promise<FinalizeSpliceOptions> => {
    const base: FinalizeSpliceOptions =
      typeof deps.finalizeOptions === 'function'
        ? await deps.finalizeOptions(context)
        : deps.finalizeOptions ?? {};
    const options: FinalizeSpliceOptions = {
      ...base,
      verifySignature: base.verifySignature ?? verify,
    };
    const broadcast = base.broadcast ?? leaseProvider.broadcast;
    if (broadcast) options.broadcast = broadcast;
    if (deps.proofProvider) {
      const proofs = await deps.proofProvider(context);
      options.coinProofs = proofs.coinProofs;
      options.scriptProofs = proofs.scriptProofs;
    }
    return options;
  };

  /**
   * OMN-203: fail before the acceptor quiesces and signs when this peer cannot
   * actually publish the splice. A configured broadcast must be able to
   * produce a real transaction, otherwise the acceptor would burn signing
   * capacity for a splice that can never confirm.
   *
   * R2-SPL-8: "has proofs" is not enough — the witness needs one coin/script
   * proof pair per spending input, and a splice-in spends two coins.
   */
  const assertPublishable = (
    options: FinalizeSpliceOptions,
    draft: Pick<SpliceTxDraft, 'inputs'>,
  ): void => {
    if (typeof options.broadcast !== 'function') {
      if (requireBroadcast) {
        throw new Error(
          'splice coordination requires a broadcast function ' +
          '(deps.finalizeOptions.broadcast or deps.leaseProvider.broadcast)',
        );
      }
      return;
    }
    assertSpliceProofCoverage(draft, options, 'splice coordination');
  };

  // OMN-201: acceptance dedupe keyed by (spliceId, digest). The acceptance is
  // recorded in the coordination store, so it survives a restart when a durable
  // store is supplied and is an in-process cache otherwise.
  const acceptanceTag = (digestHex: string): string =>
    `${leaseProvider.signer.publicKeyDigest}:${digestHex}`;

  const recordedAcceptance = async (
    store: CoordinationStore,
    spliceId: string,
  ): Promise<{ digestHex: string; acceptance: SpliceAcceptance } | undefined> => {
    const prefix = `${leaseProvider.signer.publicKeyDigest}:`;
    for (const record of await store.listAcceptances(spliceId)) {
      if (!record.partyId.startsWith(prefix)) continue;
      const acceptance = record.message.payload as SpliceAcceptance | undefined;
      if (!acceptance || acceptance.spliceId !== spliceId) continue;
      return { digestHex: record.partyId.slice(prefix.length), acceptance };
    }
    return undefined;
  };

  // OMN-201/R2-SPL-7: serialise handling per *channel*, not per spliceId. Two
  // different proposals for one channel could otherwise quiesce/un-quiesce it
  // concurrently, each believing it was the only splice in flight. The proposal,
  // accept (proposer-side finalize) and finalized paths all take this lock.
  const spliceLocks = new Map<string, Promise<unknown>>();
  const withChannelSpliceLock = async <T>(lockKey: string, fn: () => Promise<T>): Promise<T> => {
    const previous = spliceLocks.get(lockKey) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    spliceLocks.set(lockKey, tail);
    try {
      return await run;
    } finally {
      if (spliceLocks.get(lockKey) === tail) spliceLocks.delete(lockKey);
    }
  };

  // Acceptor-side reservations awaiting confirmation (commit) or TTL (burn).
  const pendingAcceptances = new Map<string, SpliceAcceptance>();
  const burnTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * R2-SPL-2: the outcome the acceptor co-signed for a splice, remembered next
   * to its reservation. The coordination store keeps our *acceptance*, not the
   * proposal, so without this the acceptor could not tell which total the
   * successor coin must pay — and falling back to the current channel total
   * would be wrong for a splice-in (it is larger) or a splice-out (smaller).
   */
  const acceptedExpectations = new Map<string, AcceptedSpliceExpectation>();

  const burnPending = (spliceId: string, reason: string): void => {
    const pending = pendingAcceptances.get(spliceId);
    if (!pending) return;
    pendingAcceptances.delete(spliceId);
    acceptedExpectations.delete(spliceId);
    const timer = burnTimers.get(spliceId);
    if (timer) {
      clearTimeout(timer);
      burnTimers.delete(spliceId);
    }
    void leaseProvider.wotsLease.burnReservation(pending.acceptorReservationId, reason).catch(() => {});
  };

  /**
   * Arm the reservation TTL. The timer is unref'd so a pending splice never
   * keeps the host process alive: a restart simply re-reads the reservation's
   * expiry from the lease journal.
   */
  const armBurnTimer = (spliceId: string): void => {
    const timer = setTimeout(() => burnPending(spliceId, 'splice-finalize-timeout'), ttlMs);
    if (typeof timer === 'object' && timer !== null && typeof timer.unref === 'function') {
      timer.unref();
    }
    burnTimers.set(spliceId, timer);
  };

  const handleProposalOnce = async (
    ctx: CoordinationContext,
    proposal: SpliceProposal,
  ): Promise<void> => {
    const channel = channels.get(proposal.channelId);
    if (!channel) throw new Error(`splice proposal for unknown channel ${proposal.channelId}`);

    const digestHex = bytesToHex(computeSpliceTxDigest(proposal.spliceTxDraft));

    // OMN-201: an identical retry resends the recorded acceptance and reserves
    // nothing; a different digest for the same spliceId is rejected outright.
    const recorded = await recordedAcceptance(ctx.store, proposal.spliceId);
    if (recorded) {
      if (recorded.digestHex !== digestHex) {
        throw new SpliceProposalReplayError(proposal.spliceId);
      }
      await ctx.send('SPLICE_ACCEPT', recorded.acceptance);
      return;
    }

    // R2-SPL-7/CONC-9: only one splice may be in flight per channel. The
    // per-channel lock serialises deliveries, but without this check the next
    // proposal would still be accepted from the same quiesced predecessor: both
    // acceptances would later finalize against one coin and the second would
    // overwrite the first's successor. Fail closed before consent, quiesce or
    // signing; a retry is admissible once the in-flight splice finalizes or is
    // burned at its TTL.
    const inFlight = [...pendingAcceptances.values()].find(
      (accepted) => accepted.channelId === proposal.channelId,
    );
    if (inFlight) {
      throw new Error(
        `splice ${inFlight.spliceId} is already in flight for channel ${proposal.channelId}; `
        + `refusing concurrent splice proposal ${proposal.spliceId} (R2-SPL-7)`,
      );
    }

    // OMN-131: authenticate and validate the proposal before quiescing. A
    // hostile proposal must not be able to freeze the channel on its own.
    const { localPartyId } = validateSpliceProposal(
      previewQuiescedChannel(channel),
      proposal,
      leaseProvider.signer.publicKeyDigest,
      verify,
    );

    // OMN-157/R2-SPL-5: a reduction of the local entitlement needs an informed
    // decision — and `policy.autoAccept` is not one. It covers the routine case
    // (a splice that leaves us at least as well off), not consent to hand part
    // of the local balance to a peer. Without this, autoAccept plus any
    // `authorize` callback the coordination supplied itself was enough for a
    // peer to take an arbitrary part of the local balance.
    const localBefore = channel.balances[localPartyId] ?? 0n;
    const localAfter = proposal.params.newBalances[localPartyId] ?? 0n;
    const reducesLocalBalance = localAfter < localBefore;

    if (!ctx.policy.autoAccept || reducesLocalBalance) {
      const approved = approval
        ? await approval({
            channelId: proposal.channelId,
            spliceId: proposal.spliceId,
            proposer: proposal.proposerPublicKeyDigest,
            params: proposal.params,
            localPartyId,
            localBalanceBefore: localBefore,
            localBalanceAfter: localAfter,
          })
        : false;
      // R2-SPL-5/AUTH-9: only an explicit `true` authorises the movement. A
      // no-op callback (undefined/void) or a truthy non-decision is not consent.
      if (approved !== true) {
        throw new Error(
          reducesLocalBalance
            ? `splice acceptance rejected: the proposal reduces the local balance `
              + `(${localBefore} -> ${localAfter}) and requires explicit approval`
            : 'splice acceptance rejected: approval required',
        );
      }
    }

    // OMN-203: prove we can publish before spending a WOTS leaf.
    assertPublishable(await resolveFinalizeOptions({ channel, proposal }), proposal.spliceTxDraft);

    // OMN-157/R2-SPL-5: `authorize` records the decision taken above — it is
    // only supplied when the reduction was actually approved, never fabricated
    // to satisfy `acceptSplice`'s gate.
    const authorize = reducesLocalBalance
      ? async () => undefined
      : undefined;

    const previous = channel;
    const wasQuiesced = channel.status === 'quiesced';

    /**
     * R2-SPL-1 / R2-SPL-9: put the channel back into a usable state.
     *
     * Quiescing already signed a state, so its watermark is sealed and the
     * pre-quiesce sequence can never be signed again. Restoring the old object
     * stranded the channel permanently. Re-open on the signed quiesce state
     * instead — same balances, sequence advanced, and quiesce refuses to run
     * while an HTLC is pending, so no HTLC is lost.
     */
    const restoreChannel = (local: QuiescedChannel | undefined): void => {
      if (local && !wasQuiesced) {
        const { quiesceSignedState, ...rest } = local;
        const reopened = {
          ...rest,
          status: 'active',
          latestState: (quiesceSignedState as OmniaChannel['latestState']) ?? rest.latestState,
          updatedAt: Date.now(),
        } as OmniaChannel;
        channels.set(reopened.channelId, reopened);
        return;
      }
      channels.set(previous.channelId, previous);
    };

    /** R2-SPL-9: drop the in-memory attempt state for a splice we gave up on. */
    const forgetAttempt = (spliceId: string): void => {
      pendingAcceptances.delete(spliceId);
      acceptedExpectations.delete(spliceId);
      const timer = burnTimers.get(spliceId);
      if (timer) {
        clearTimeout(timer);
        burnTimers.delete(spliceId);
      }
    };

    let acceptance: SpliceAcceptance;
    let local: QuiescedChannel | undefined;
    try {
      local = await ensureQuiesced(channel, leaseProvider);
      channels.set(local.channelId, local);
      acceptance = await acceptSplice(local, proposal, leaseProvider, {
        verifySignature: verify,
        ...(authorize ? { authorize } : {}),
      });
    } catch (error) {
      restoreChannel(local);
      throw error;
    }

    // Record the acceptance under (spliceId, digest) before replying. A
    // concurrent delivery that lost the race burns its own reservation.
    let claimed: boolean;
    try {
      claimed = await ctx.store.recordAcceptance(proposal.spliceId, acceptanceTag(digestHex), {
        type: 'SPLICE_ACCEPT',
        channelId: proposal.channelId,
        correlationId: proposal.spliceId,
        nonce: ctx.message.nonce,
        payload: acceptance,
      });
    } catch (error) {
      // R2-SPL-9: the acceptance leaf is already spent but nothing durable
      // refers to it, and the peer never heard from us. Release the leaf and
      // re-open the channel so a retried proposal can sign from a fresh leaf
      // instead of leaving a reserved key and a quiesced channel behind.
      forgetAttempt(proposal.spliceId);
      await leaseProvider.wotsLease
        .burnReservation(acceptance.acceptorReservationId, 'splice-acceptance-not-recorded')
        .catch(() => undefined);
      restoreChannel(local);
      throw error;
    }
    if (!claimed) {
      await leaseProvider.wotsLease.burnReservation(
        acceptance.acceptorReservationId,
        'splice-proposal-superseded',
      );
      const winner = await recordedAcceptance(ctx.store, proposal.spliceId);
      if (winner) await ctx.send('SPLICE_ACCEPT', winner.acceptance);
      return;
    }

    pendingAcceptances.set(proposal.spliceId, acceptance);
    // R2-SPL-2: remember what we just signed up for, so SPLICE_FINALIZED can be
    // checked against the splice outcome rather than the pre-splice totals.
    acceptedExpectations.set(proposal.spliceId, {
      channelId: proposal.channelId,
      totalValue: proposal.params.newTotalValue,
      balances: { ...proposal.params.newBalances },
      ...(proposal.spliceTxDraft?.nextSequence !== undefined
        ? { nextSequence: proposal.spliceTxDraft.nextSequence }
        : {}),
    });
    armBurnTimer(proposal.spliceId);

    // R2-SPL-9: if delivery fails, the acceptance is already journaled and the
    // reservation stays bound to it — committed on SPLICE_FINALIZED, burned when
    // the TTL above expires. A retried proposal resends the recorded acceptance,
    // and `handleFinalized` recovers this attempt from the store after a
    // restart. Burning here would leave a resendable acceptance whose leaf could
    // never be committed.
    await ctx.send('SPLICE_ACCEPT', acceptance);
  };

  const handleProposal = async (ctx: CoordinationContext): Promise<void> => {
    const proposal = ctx.message.payload as SpliceProposal;
    if (!proposal || typeof proposal.spliceId !== 'string') {
      throw new Error('splice proposal is missing a spliceId');
    }
    await withChannelSpliceLock(`channel:${proposal.channelId}`, () => handleProposalOnce(ctx, proposal));
  };

  const handleAcceptOnce = async (
    ctx: CoordinationContext,
    acceptance: SpliceAcceptance,
    proposal: SpliceProposal,
  ): Promise<void> => {
    const channel = channels.get(proposal.channelId);
    if (!channel) throw new Error(`splice acceptance for unknown channel ${proposal.channelId}`);

    // OMN-203: per-splice proofs and broadcaster, resolved before finalizing.
    const options = await resolveFinalizeOptions({ channel, proposal, acceptance });
    // R2-SPL-8: one coin/script proof pair per spending input.
    assertPublishable(options, proposal.spliceTxDraft);

    // finalizeSplice verifies both signatures + draft binding, then commits the
    // proposer's OWN reservation.
    const spliced = await finalizeSplice(channel, proposal, acceptance, {
      ...options,
      proposerLeaseProvider: leaseProvider.wotsLease,
    });
    if (!spliced.splicePublished && requireBroadcast) {
      // OMN-203: never advance the channel or announce a splice whose
      // transaction is not on the network.
      throw new Error(
        'splice finalize produced an unpublished transaction; refusing to advance the channel',
      );
    }
    channels.set(spliced.channelId, spliced);
    await ctx.store.setProposalState(ctx.correlationId, 'committed');
    onFinalized?.(spliced, ctx.peer);
    // R2-SPL-2: hand over the transaction id, not a coin id. The acceptor must
    // observe the successor itself; without the tx id it cannot check lineage.
    // `channel` is included for interoperability with peers that validate the
    // resulting state (the host does), but it is only a claim: our own acceptor
    // re-derives the channel from local state and the chain.
    await ctx.send('SPLICE_FINALIZED', {
      spliceId: proposal.spliceId,
      channelId: spliced.channelId,
      txId: spliced.spliceFundingTxId,
      channel: spliced,
    });
  };

  /**
   * R2-SPL-7: the accept path mutates the same channel object the proposal path
   * quiesces, so it takes the same per-channel lock. Two accepted splices for
   * one channel would otherwise both pass the quiesce gate on the same
   * predecessor snapshot, both publish, and the second would overwrite the
   * first's successor.
   */
  const handleAccept = async (ctx: CoordinationContext): Promise<void> => {
    const acceptance = ctx.message.payload as SpliceAcceptance;
    const record = await ctx.store.getProposal(ctx.correlationId);
    if (!record) throw new Error(`no stored splice proposal for ${ctx.correlationId}`);
    const proposal = record.payload as SpliceProposal;
    await withChannelSpliceLock(
      `channel:${proposal.channelId}`,
      () => handleAcceptOnce(ctx, acceptance, proposal),
    );
  };

  /**
   * R2-SPL-2: does the claim's transaction id agree with the transaction the
   * peer also names on its (untrusted) channel object? A mismatch anywhere is a
   * reason to refuse, not to pick one.
   */
  const sameHex = (a: string, b: string): boolean =>
    a.replace(/^0x/i, '').toLowerCase() === b.replace(/^0x/i, '').toLowerCase();

  /**
   * R2-SPL-2 / OMN-158: an accepted splice that the proposer says finalized is a
   * *claim*. Resolve the predecessor from our own channel store, observe the
   * successor on chain (lineage-bound to the claimed transaction), store the
   * coin we actually saw, and only then commit the acceptor's lease.
   *
   * Everything is resolved from local state — the channel the acceptance covers
   * and the proposal we co-signed — so a peer cannot redirect the update to a
   * channel, total or coin of its choosing.
   */
  const handleFinalizedOnce = async (
    ctx: CoordinationContext,
    spliceId: string,
    pending: SpliceAcceptance,
  ): Promise<void> => {
    const payload = (ctx.message.payload ?? {}) as SpliceFinalizedPayload;

    const channelId = pending.channelId;
    if (typeof payload.channelId === 'string' && payload.channelId !== channelId) {
      throw new Error(
        `SPLICE_FINALIZED channel ${payload.channelId} does not match the accepted channel ${channelId}`,
      );
    }
    if (ctx.message.channelId && ctx.message.channelId !== channelId) {
      throw new Error(
        `SPLICE_FINALIZED routed for channel ${ctx.message.channelId}, `
        + `but the acceptance covers ${channelId}`,
      );
    }

    const claimedTxId = typeof payload.txId === 'string' && payload.txId.length > 0
      ? payload.txId
      : undefined;
    const claimedChannel = payload.channel && typeof payload.channel === 'object'
      ? payload.channel as { channelId?: unknown; spliceFundingTxId?: unknown }
      : undefined;
    if (claimedChannel) {
      if (typeof claimedChannel.channelId === 'string' && claimedChannel.channelId !== channelId) {
        throw new Error('SPLICE_FINALIZED channel does not match the channel that was accepted');
      }
      if (
        claimedTxId
        && typeof claimedChannel.spliceFundingTxId === 'string'
        && !sameHex(claimedChannel.spliceFundingTxId, claimedTxId)
      ) {
        throw new Error('SPLICE_FINALIZED txId does not match the channel funding transaction');
      }
    }
    if (!claimedTxId) {
      throw new Error('SPLICE_FINALIZED carries no splice transaction id');
    }

    const predecessor = channels.get(channelId);
    if (!predecessor) throw new Error(`SPLICE_FINALIZED for unknown channel ${channelId}`);

    // The expectation we recorded when we signed the acceptance is the only
    // source of truth for what this splice was allowed to change; the store's
    // proposal record is a fallback for a caller that persists inbound
    // proposals. Without either, refuse rather than widen the update.
    let expectation = acceptedExpectations.get(spliceId);
    if (!expectation) {
      const record = await ctx.store.getProposal(spliceId);
      const stored = record?.payload as SpliceProposal | undefined;
      if (stored) {
        expectation = {
          channelId: stored.channelId,
          totalValue: stored.params.newTotalValue,
          balances: { ...stored.params.newBalances },
          ...(stored.spliceTxDraft?.nextSequence !== undefined
            ? { nextSequence: stored.spliceTxDraft.nextSequence }
            : {}),
        };
      }
    }
    if (!expectation || expectation.channelId !== channelId) {
      throw new Error(
        `SPLICE_FINALIZED for splice ${spliceId} has no locally signed expectation`,
      );
    }
    const expectedAmount = spliceAmountToRaw(predecessor, expectation.totalValue);

    const chain = deps.chainProvider;
    if (!chain) {
      // Fail closed: without the chain we cannot tell the successor coin from
      // any other coin at the channel address, and a quiesced channel is safer
      // than one pointed at a stale (or peer-chosen) coin.
      throw new Error(
        'SPLICE_FINALIZED requires a chain provider to observe the splice successor (R2-SPL-2)',
      );
    }

    const observed = await observeSpliceSuccessor(chain, {
      address: predecessor.fundingAddress,
      tokenId: predecessor.tokenId,
      amount: expectedAmount,
      confirmations: deps.confirmations ?? 1,
      timeoutMs: deps.successorTimeoutMs ?? 30_000,
      pollIntervalMs: deps.successorPollMs ?? 1_000,
      spliceTxId: claimedTxId,
      // OMN-216: an updated channel spends `latestCoinId`, not the funding coin.
      predecessorCoinId: predecessor.latestCoinId ?? predecessor.fundingCoinId,
      requireLineage: true,
    });
    if (!observed) {
      throw new Error('Splice successor was not observed on chain; channel left unchanged');
    }

    // Drop the pre-splice quiesce material: it belongs to the funding coin the
    // successor replaced.
    const { quiesceSignedState: _preSpliceState, ...predecessorBase } =
      predecessor as QuiescedChannel;
    const nextSequence = expectation.nextSequence;
    const successor = {
      ...predecessorBase,
      fundingCoinId: observed.coinId,
      spliceFundingCoinId: observed.coinId,
      latestCoinId: observed.coinId,
      ...(nextSequence !== undefined ? { onChainSequence: nextSequence } : {}),
      status: observed.confirmed ? 'active' : 'funding_pending',
      // The observed coin is the post-splice coin (lineage and amount were
      // proven above), so it carries exactly the totals and split we co-signed.
      totalValue: expectation.totalValue,
      balances: { ...expectation.balances },
      currentSequence: nextSequence ?? predecessor.currentSequence,
      latestState: null,
      updatedAt: Date.now(),
    } as OmniaChannel;

    channels.set(successor.channelId, successor);

    // Only now is the splice real from this peer's point of view: retire the
    // reservation TTL and commit the leaf. A failed observation above leaves
    // both in place, so the reservation still burns at its TTL rather than being
    // recorded as used for a splice we could not verify.
    pendingAcceptances.delete(spliceId);
    acceptedExpectations.delete(spliceId);
    const timer = burnTimers.get(spliceId);
    if (timer) {
      clearTimeout(timer);
      burnTimers.delete(spliceId);
    }
    await leaseProvider.wotsLease.commitKeyUse(pending.acceptorReservationId, `splice-finalized:${spliceId}`);
  };

  const handleFinalized = async (ctx: CoordinationContext): Promise<void> => {
    const payload = (ctx.message.payload ?? {}) as SpliceFinalizedPayload;
    const spliceId = typeof payload.spliceId === 'string' && payload.spliceId.length > 0
      ? payload.spliceId
      : ctx.correlationId;
    let pending = pendingAcceptances.get(spliceId);
    if (!pending) {
      // R2-SPL-9: the acceptance is journaled *before* it is announced, so an
      // undelivered acceptance (or a restart between signing and SPLICE_FINALIZED)
      // must remain recoverable from that record. Previously this returned
      // early, leaving the channel quiesced forever while the peer held the
      // successor and the acceptor's reservation was never committed.
      const recorded = await recordedAcceptance(ctx.store, spliceId);
      if (!recorded) return;
      // Only recover while this channel is still the quiesced predecessor; once
      // the splice is applied, a replayed FINALIZED must stay a no-op.
      const predecessor = channels.get(recorded.acceptance.channelId);
      if (!predecessor || predecessor.status !== 'quiesced') return;
      pending = recorded.acceptance;
    }
    // R2-SPL-2: same per-channel lock as the proposal path — finalizing must not
    // race a second splice quiescing the same channel.
    await withChannelSpliceLock(`channel:${pending.channelId}`, async () => {
      const current = pendingAcceptances.get(spliceId) ?? pending;
      if (!current) return;
      await handleFinalizedOnce(ctx, spliceId, current);
    });
  };

  const handlers: CoordinationHandlers = {
    SPLICE_PROPOSAL: handleProposal,
    SPLICE_ACCEPT: handleAccept,
    SPLICE_FINALIZED: handleFinalized,
  };

  const propose = async (
    peer: OmniaPeer,
    coordination: OmniaCoordination,
    channel: OmniaChannel | QuiescedChannel,
    params: SpliceProposeParams,
  ): Promise<SpliceProposal> => {
    // OMN-203: a coordinator that cannot publish must not quiesce its own
    // channel. A per-splice factory is validated at finalize time instead.
    if (requireBroadcast && typeof deps.finalizeOptions !== 'function') {
      const broadcast = deps.finalizeOptions?.broadcast ?? leaseProvider.broadcast;
      if (typeof broadcast !== 'function') {
        throw new Error(
          'splice coordination requires a broadcast function ' +
          '(deps.finalizeOptions.broadcast or deps.leaseProvider.broadcast)',
        );
      }
    }
    const local = await ensureQuiesced(channel, leaseProvider);
    channels.set(local.channelId, local);
    const proposal =
      params.type === 'in'
        ? await proposeSpliceIn(
            local,
            params.additionalCoinId!,
            params.additionalAmount!,
            leaseProvider,
            undefined,
            params.additionalCoinAddress,
          )
        : await proposeSpliceOut(local, params.withdrawAmount!, params.withdrawAddress!, leaseProvider);
    await coordination.sendProposal({
      peer,
      kind: 'SPLICE_PROPOSAL',
      correlationId: proposal.spliceId,
      channelId: proposal.channelId,
      payload: proposal,
    });
    return proposal;
  };

  return { handlers, propose };
}
