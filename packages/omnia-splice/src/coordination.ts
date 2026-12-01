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
  QuiescedChannel,
  SplicedChannel,
} from './types.js';
import { proposeSpliceIn, proposeSpliceOut, acceptSplice, validateSpliceProposal, previewQuiescedChannel } from './splice.js';
import { finalizeSplice, type FinalizeSpliceOptions } from './finalize.js';
import { quiesceChannel } from './quiesce.js';
import { computeSpliceTxDigest } from './splice-tx.js';
import { SpliceProposalReplayError } from './errors.js';

export type VerifySignature = (signature: Uint8Array, digest: Uint8Array, publicKeyDigest: string) => boolean;
export type ChannelStore = Map<string, OmniaChannel | QuiescedChannel>;

export interface SpliceApprovalRequest {
  channelId: string;
  spliceId: string;
  proposer: string;
  params: SpliceParams;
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
   */
  const assertPublishable = (options: FinalizeSpliceOptions): void => {
    if (typeof options.broadcast !== 'function') {
      if (requireBroadcast) {
        throw new Error(
          'splice coordination requires a broadcast function ' +
          '(deps.finalizeOptions.broadcast or deps.leaseProvider.broadcast)',
        );
      }
      return;
    }
    if (!options.coinProofs?.length || !options.scriptProofs?.length) {
      throw new Error(
        'splice coordination requires coin and script proofs before quiescing ' +
        '(supply deps.proofProvider)',
      );
    }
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
  // concurrently, each believing it was the only splice in flight.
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

  const burnPending = (spliceId: string, reason: string): void => {
    const pending = pendingAcceptances.get(spliceId);
    if (!pending) return;
    pendingAcceptances.delete(spliceId);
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

    // OMN-131: authenticate and validate the proposal before quiescing. A
    // hostile proposal must not be able to freeze the channel on its own.
    const { localPartyId } = validateSpliceProposal(
      previewQuiescedChannel(channel),
      proposal,
      leaseProvider.signer.publicKeyDigest,
      verify,
    );

    if (!ctx.policy.autoAccept) {
      const approved = approval
        ? await approval({
            channelId: proposal.channelId,
            spliceId: proposal.spliceId,
            proposer: proposal.proposerPublicKeyDigest,
            params: proposal.params,
          })
        : false;
      if (!approved) throw new Error('splice acceptance rejected: approval required');
    }

    // OMN-203: prove we can publish before spending a WOTS leaf.
    assertPublishable(await resolveFinalizeOptions({ channel, proposal }));

    // OMN-157: a local entitlement reduction needs the approval above to be
    // presented to acceptSplice as the explicit authorization.
    const localBefore = channel.balances[localPartyId] ?? 0n;
    const localAfter = proposal.params.newBalances[localPartyId] ?? 0n;
    const authorize = localAfter < localBefore ? async () => undefined : undefined;

    const previous = channel;
    const wasQuiesced = channel.status === 'quiesced';
    let acceptance;
    let local: QuiescedChannel | undefined;
    try {
      local = await ensureQuiesced(channel, leaseProvider);
      channels.set(local.channelId, local);
      acceptance = await acceptSplice(local, proposal, leaseProvider, {
        verifySignature: verify,
        ...(authorize ? { authorize } : {}),
      });
    } catch (error) {
      // R2-SPL-1: quiescing already signed a state, so its watermark is sealed
      // and the pre-quiesce sequence can never be signed again. Restoring the
      // old object stranded the channel permanently. Re-open on the signed
      // quiesce state instead — same balances, sequence advanced, and quiesce
      // refuses to run while an HTLC is pending, so no HTLC is lost.
      if (local && !wasQuiesced) {
        const { quiesceSignedState, ...rest } = local;
        const reopened = {
          ...rest,
          status: 'active',
          latestState: (quiesceSignedState as OmniaChannel['latestState']) ?? rest.latestState,
          updatedAt: Date.now(),
        } as OmniaChannel;
        channels.set(reopened.channelId, reopened);
      } else {
        channels.set(previous.channelId, previous);
      }
      throw error;
    }

    // Record the acceptance under (spliceId, digest) before replying. A
    // concurrent delivery that lost the race burns its own reservation.
    const claimed = await ctx.store.recordAcceptance(proposal.spliceId, acceptanceTag(digestHex), {
      type: 'SPLICE_ACCEPT',
      channelId: proposal.channelId,
      correlationId: proposal.spliceId,
      nonce: ctx.message.nonce,
      payload: acceptance,
    });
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
    armBurnTimer(proposal.spliceId);

    await ctx.send('SPLICE_ACCEPT', acceptance);
  };

  const handleProposal = async (ctx: CoordinationContext): Promise<void> => {
    const proposal = ctx.message.payload as SpliceProposal;
    if (!proposal || typeof proposal.spliceId !== 'string') {
      throw new Error('splice proposal is missing a spliceId');
    }
    await withChannelSpliceLock(`channel:${proposal.channelId}`, () => handleProposalOnce(ctx, proposal));
  };

  const handleAccept = async (ctx: CoordinationContext): Promise<void> => {
    const acceptance = ctx.message.payload as SpliceAcceptance;
    const record = await ctx.store.getProposal(ctx.correlationId);
    if (!record) throw new Error(`no stored splice proposal for ${ctx.correlationId}`);
    const proposal = record.payload as SpliceProposal;

    const channel = channels.get(proposal.channelId);
    if (!channel) throw new Error(`splice acceptance for unknown channel ${proposal.channelId}`);

    // OMN-203: per-splice proofs and broadcaster, resolved before finalizing.
    const options = await resolveFinalizeOptions({ channel, proposal, acceptance });
    assertPublishable(options);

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
    await ctx.send('SPLICE_FINALIZED', { spliceId: proposal.spliceId });
  };

  const handleFinalized = async (ctx: CoordinationContext): Promise<void> => {
    const spliceId = (ctx.message.payload as { spliceId?: string })?.spliceId ?? ctx.correlationId;
    const pending = pendingAcceptances.get(spliceId);
    if (!pending) return;
    pendingAcceptances.delete(spliceId);
    const timer = burnTimers.get(spliceId);
    if (timer) {
      clearTimeout(timer);
      burnTimers.delete(spliceId);
    }
    await leaseProvider.wotsLease.commitKeyUse(pending.acceptorReservationId, `splice-finalized:${spliceId}`);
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
