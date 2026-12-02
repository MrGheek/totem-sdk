import { concatBytes } from '@totemsdk/core';
import { serializeTxBody, mineTxPoW, TX_POW_MIN_DIFFICULTY } from '@totemsdk/txpow';
import { serializeOmniaWitness, verifyChannelSignature } from '@totemsdk/omnia';
import type { OmniaChannel } from '@totemsdk/omnia';
import type { WotsLeaseProvider } from '@totemsdk/wots-lease';
import type {
  SpliceProposal,
  SpliceAcceptance,
  SplicedChannel,
  QuiescedChannel,
  SpliceTxDraft,
} from './types.js';
import { buildSpliceTx, computeSpliceTxDigest, spliceAmountToRaw, spliceDraftToMinimaBytes } from './splice-tx.js';
import {
  observeSpliceSuccessor,
  type PendingSpliceRecord,
  type PendingSpliceStore,
  type SpliceChainObserver,
} from './successor.js';
import {
  SpliceSignatureMismatchError,
  SpliceMissingPartyError,
  SpliceChannelStatusError,
} from './errors.js';

/**
 * Options for `finalizeSplice`.
 *
 * @property broadcast              - Broadcast the mined TxPoW hex to the network.
 *                                    `finalizeSplice` throws if `broadcast` returns
 *                                    `{ success: false }` without a `txpowid`.
 * @property mineDifficulty         - Override PoW difficulty (pass `MAX_HASH` in tests).
 * @property verifySignature        - Custom signature verifier called for both the
 *                                    proposer and acceptor signatures before state
 *                                    transition. Defaults to `verifyChannelSignature`.
 *                                    **Override in test environments** that use mock
 *                                    signers (mock signatures are not real WOTS sigs
 *                                    and will not pass the default verifier).
 *
 *                                    ```ts
 *                                    // Example test helper:
 *                                    verifySignature: (sig, digest, pkd) => {
 *                                      const expected = sha3_256(concatBytes(hexToBytes(pkd), digest));
 *                                      return expected.length === sig.length
 *                                        && expected.every((b, i) => b === sig[i]);
 *                                    }
 *                                    ```
 *
 * @property proposerLeaseProvider  - Proposer's WOTS lease provider. If supplied,
 *                                    `finalizeSplice` will call `commitKeyUse` on the
 *                                    proposer's reservation after a confirmed splice TX,
 *                                    or `burnReservation` if finalization fails after
 *                                    security checks pass. Prevents one-time-key reuse.
 *
 * @property acceptorLeaseProvider  - Acceptor's WOTS lease provider. Same commit/burn
 *                                    semantics as `proposerLeaseProvider`.
 */
export interface FinalizeSpliceOptions {
  broadcast?: (txHex: string) => Promise<{ txpowid?: string; success?: boolean }>;
  mineDifficulty?: Uint8Array;
  verifySignature?: (
    signature: Uint8Array,
    digest: Uint8Array,
    publicKeyDigest: string,
  ) => boolean;
  proposerLeaseProvider?: WotsLeaseProvider;
  acceptorLeaseProvider?: WotsLeaseProvider;
  /**
   * Chain surface used to observe the successor coin. When supplied the
   * returned channel is only `active` after the successor is visible with the
   * required confirmation depth; otherwise it is `funding_pending`.
   */
  chainProvider?: SpliceChainObserver;
  /** Confirmations required before activation. Default 1. */
  confirmations?: number;
  /**
   * Require proof that the successor is an output of this splice transaction
   * before the channel is reported active (OMN-074). Default true: without that
   * binding, any coin with a matching address, token and amount would activate
   * the channel. Set false only when provenance is established elsewhere.
   */
  requireSuccessorLineage?: boolean;
  /** Successor observation timeout. Default 30s. */
  successorTimeoutMs?: number;
  /** Observation poll interval. Default 1s. */
  successorPollMs?: number;
  /** Durable journal written before broadcast, cleared after confirmation. */
  pendingSpliceStore?: PendingSpliceStore;
  /**
   * Persist the successor channel before the recovery journal is cleared
   * (OMN-076). The host owns the channel store, so it supplies this hook;
   * `finalizeSplice` calls it after the successor is constructed and before
   * `pendingSpliceStore.clear`, so a crash in between leaves a recoverable
   * journal entry rather than an on-chain successor with no local record.
   */
  persistSuccessor?: (channel: SplicedChannel) => Promise<void> | void;
  /** Serialized Minima CoinProof for every spending input (OMN-053). */
  coinProofs?: Uint8Array[];
  /** Serialized Minima ScriptProof for every spending input (OMN-053). */
  scriptProofs?: Uint8Array[];
}

function defaultWotsVerify(sig: Uint8Array, digest: Uint8Array, pkd: string): boolean {
  return verifyChannelSignature(sig, digest, pkd);
}

function assembleSpliceWitness(
  channel: OmniaChannel | QuiescedChannel,
  proposal: SpliceProposal,
  acceptance: SpliceAcceptance,
  proofs: { coinProofs?: Uint8Array[]; scriptProofs?: Uint8Array[] },
): Uint8Array {
  // OMN-053: use the shared canonical witness encoder (MiniNumber counts and
  // serialized proof objects) instead of a bespoke 4-byte layout.
  // Minima's MULTISIG verification reads witnesses in key order.
  const byParty = new Map<string, Uint8Array>([
    [proposal.proposerPublicKeyDigest, proposal.proposerSignature],
    [acceptance.acceptorPublicKeyDigest, acceptance.acceptorSignature],
  ]);
  const signatures = channel.parties
    .map((party) => byParty.get(party.publicKeyDigest))
    .filter((signature): signature is Uint8Array => Boolean(signature));
  if (signatures.length !== 2) {
    throw new SpliceSignatureMismatchError('splice witness requires both party signatures');
  }
  return serializeOmniaWitness({
    signatures,
    coinProofs: proofs.coinProofs ?? [],
    scriptProofs: proofs.scriptProofs ?? [],
  });
}

/**
 * Structural authorization checks: both parties must be distinct channel
 * members and both signatures must be non-empty Uint8Arrays.
 * Cryptographic WOTS verification is performed separately by
 * `verifySpliceSignatures`.
 */
function validateSpliceAuthorization(
  channel: OmniaChannel | QuiescedChannel,
  proposal: SpliceProposal,
  acceptance: SpliceAcceptance,
): void {
  const proposerParty = channel.parties.find(
    p => p.publicKeyDigest === proposal.proposerPublicKeyDigest,
  );
  if (!proposerParty) throw new SpliceMissingPartyError(proposal.proposerPublicKeyDigest);

  const acceptorParty = channel.parties.find(
    p => p.publicKeyDigest === acceptance.acceptorPublicKeyDigest,
  );
  if (!acceptorParty) throw new SpliceMissingPartyError(acceptance.acceptorPublicKeyDigest);

  if (proposal.proposerPublicKeyDigest === acceptance.acceptorPublicKeyDigest) {
    throw new Error('Proposer and acceptor must be different channel parties');
  }

  if (!proposal.proposerSignature || proposal.proposerSignature.length === 0) {
    throw new SpliceSignatureMismatchError('Proposer signature is empty');
  }
  if (!acceptance.acceptorSignature || acceptance.acceptorSignature.length === 0) {
    throw new SpliceSignatureMismatchError('Acceptor signature is empty');
  }
}

/**
 * Cryptographically verify both parties' signatures against the splice TX
 * digest. Called after structural checks; fails closed — throws on any
 * invalid signature.
 *
 * The digest covers the full canonical TX structure AND `newBalances` (sorted
 * by partyId), so signatures are bound to the exact per-party balance split.
 */
function verifySpliceSignatures(
  proposal: SpliceProposal,
  acceptance: SpliceAcceptance,
  verifier: (sig: Uint8Array, digest: Uint8Array, pkd: string) => boolean,
): void {
  const digest = computeSpliceTxDigest(proposal.spliceTxDraft);

  if (!verifier(proposal.proposerSignature, digest, proposal.proposerPublicKeyDigest)) {
    throw new SpliceSignatureMismatchError(
      'Proposer signature failed cryptographic verification — digest or key mismatch',
    );
  }
  if (!verifier(acceptance.acceptorSignature, digest, acceptance.acceptorPublicKeyDigest)) {
    throw new SpliceSignatureMismatchError(
      'Acceptor signature failed cryptographic verification — digest or key mismatch',
    );
  }
}

/**
 * Cryptographically bind the proposal's spliceTxDraft to its params by
 * recomputing the draft deterministically and comparing digests.
 *
 * Prevents state divergence: finalizeSplice uses spliceTxDraft for the
 * on-chain TX but applies channel state changes from params. If they are
 * inconsistent, the new channel state would not match what was actually mined.
 */
function bindFinalizeParamsToDraft(
  channel: OmniaChannel | QuiescedChannel,
  proposal: SpliceProposal,
): void {
  const recomputed = buildSpliceTx(channel as OmniaChannel, proposal.params);
  const expected = computeSpliceTxDigest(recomputed);
  const actual = computeSpliceTxDigest(proposal.spliceTxDraft);
  if (!expected.every((b, i) => b === actual[i])) {
    throw new Error(
      'finalizeSplice: proposal.spliceTxDraft is inconsistent with proposal.params — ' +
      'rejecting to prevent on-chain/off-chain state divergence',
    );
  }
}

/**
 * R2-SPL-8: a splice witness carries one serialized CoinProof and one
 * ScriptProof per spending input (`OmniaWitnessProofs`), and a splice-in spends
 * two coins (channel coin + added coin). The OMN-203 gate only checked
 * `length > 0`, so a single proof pair passed for a two-input splice and both
 * parties signed a TxPoW that can never be validated on chain.
 *
 * Shared by `finalizeSplice` and the coordination pre-sign gate so both reject
 * the same shapes before a leaf is spent.
 *
 * @param context Label used in the error message (`finalizeSplice`, coordination).
 */
export function assertSpliceProofCoverage(
  draft: Pick<SpliceTxDraft, 'inputs'>,
  proofs: { coinProofs?: Uint8Array[]; scriptProofs?: Uint8Array[] },
  context = 'finalizeSplice',
): void {
  const required = draft.inputs.length;
  const coinProofs = proofs.coinProofs?.length ?? 0;
  const scriptProofs = proofs.scriptProofs?.length ?? 0;
  if (required > 0 && coinProofs >= required && scriptProofs >= required) return;
  throw new Error(
    `${context} requires coin and script proofs for every spending input `
    + `(${required} input${required === 1 ? '' : 's'}, got ${coinProofs} coin proof(s) `
    + `and ${scriptProofs} script proof(s))`,
  );
}

/**
 * Finalize a splice by assembling both parties' signatures, mining PoW,
 * optionally broadcasting the TX, and returning the new active channel.
 *
 * **Quiesce gate**: the channel must be in `'quiesced'` state. Call
 * `quiesceChannel` first to settle all HTLCs and sign the pre-splice state.
 *
 * **Security checks** (all verified before mining):
 *  1. `channel.status === 'quiesced'`
 *  2. `proposal.spliceId === acceptance.spliceId`
 *  3. `proposal.channelId` and `acceptance.channelId` match `channel.channelId`
 *  4. Proposer and acceptor are distinct, non-empty-keyed channel parties
 *  5. Both signatures are non-empty byte arrays
 *  6. Both signatures pass cryptographic verification against the splice TX
 *     digest (WOTS by default; override with `options.verifySignature` in tests)
 *  7. `spliceTxDraft` digest matches what `buildSpliceTx(channel, params)` produces
 *
 * **WOTS lease lifecycle**:
 *  - If `options.proposerLeaseProvider` is supplied: `commitKeyUse` is called
 *    after a confirmed splice TX, or `burnReservation` on failure.
 *  - Same for `options.acceptorLeaseProvider`.
 *  - Reservations are tracked independently; only uncommitted ones are burned.
 *
 * **Broadcast failure**: if `broadcast()` returns `{ success: false }` without
 * a `txpowid`, `finalizeSplice` throws and burns any open reservations.
 *
 * **Side effect**: the `channel` object passed in is mutated to
 * `status: 'spliced'` after a successful finalize. This marks the old
 * quiesced channel as invalid; only the returned `SplicedChannel` is live.
 *
 * **Returned SplicedChannel**:
 *  - `status: 'active'`          — ready for new payments immediately
 *  - `totalValue`                 — updated to `proposal.params.newTotalValue`
 *  - `balances`                   — updated to `proposal.params.newBalances`
 *  - `currentSequence: nextSequence` — successor state (must exceed the old channel)
 *  - `latestState: null`          — no cosigned state yet
 *  - `splicedFrom`                — old channel's `channelId`
 *  - `spliceFundingTxId`          — mined (or broadcast) TX ID
 *  - `spliceFundingCoinId`        — `<txId>-0`
 *
 * @param channel    - Quiesced channel (mutated to 'spliced' on success).
 * @param proposal   - Splice proposal from the initiating party.
 * @param acceptance - Co-signature from the accepting party.
 * @param options    - Broadcast, difficulty, verifier, and lease providers.
 * @returns SplicedChannel (`status: 'active'`) with updated value and provenance.
 */
export async function finalizeSplice(
  channel: OmniaChannel | QuiescedChannel,
  proposal: SpliceProposal,
  acceptance: SpliceAcceptance,
  options?: FinalizeSpliceOptions,
): Promise<SplicedChannel> {
  if (channel.status !== 'quiesced') {
    throw new SpliceChannelStatusError('quiesced', channel.status);
  }

  if (proposal.spliceId !== acceptance.spliceId) {
    throw new SpliceSignatureMismatchError(
      `proposal spliceId '${proposal.spliceId}' !== acceptance spliceId '${acceptance.spliceId}'`,
    );
  }
  if (proposal.channelId !== channel.channelId) {
    throw new Error(
      `proposal.channelId '${proposal.channelId}' does not match channel '${channel.channelId}'`,
    );
  }
  if (acceptance.channelId !== channel.channelId) {
    throw new Error(
      `acceptance.channelId '${acceptance.channelId}' does not match channel '${channel.channelId}'`,
    );
  }

  validateSpliceAuthorization(channel, proposal, acceptance);

  const verifier = options?.verifySignature ?? defaultWotsVerify;
  verifySpliceSignatures(proposal, acceptance, verifier);

  bindFinalizeParamsToDraft(channel, proposal);

  const proposerLease = options?.proposerLeaseProvider;
  const acceptorLease = options?.acceptorLeaseProvider;

  // Track which reservations have been committed so we know which to burn on failure.
  const committed = new Set<string>();

  const txBytes = spliceDraftToMinimaBytes(proposal.spliceTxDraft);
  // OMN-053: a broadcast splice must carry proof material for its inputs.
  // R2-SPL-8: one pair per input — a splice-in spends the channel coin and the
  // added coin, so a single pair cannot cover it.
  if (options?.broadcast) {
    assertSpliceProofCoverage(proposal.spliceTxDraft, options);
  }
  const witnessBytes = assembleSpliceWitness(channel, proposal, acceptance, {
    ...(options?.coinProofs ? { coinProofs: options.coinProofs } : {}),
    ...(options?.scriptProofs ? { scriptProofs: options.scriptProofs } : {}),
  });

  // OMN-202: the successor is observed in raw atoms, like every on-chain coin.
  const rawNewTotal = spliceAmountToRaw(
    { tokenScale: (channel as unknown as OmniaChannel).tokenScale ?? 0 },
    proposal.params.newTotalValue,
  );

  let spliceFundingTxId: string;
  let txHex: string;
  let published = false;
  let journal: PendingSpliceRecord | undefined;

  try {
    const difficulty = options?.mineDifficulty ?? TX_POW_MIN_DIFFICULTY;
    const txBody = serializeTxBody(txBytes, witnessBytes);
    const mined = await mineTxPoW(txBody, difficulty);
    const fullTxPoW = concatBytes(concatBytes(mined.minedHeaderBytes, new Uint8Array([0x01])), txBody);
    txHex = Buffer.from(fullTxPoW).toString('hex');

    spliceFundingTxId = Buffer.from(mined.txpowId).toString('hex');

    // OMN-203: journal every mined splice, not only the broadcast branch. The
    // exact TxPoW hex is the only way to publish or reconcile this transaction
    // after a restart, so it must be recorded before the first publish attempt.
    journal = {
      spliceId: proposal.spliceId,
      channelId: channel.channelId,
      txHex,
      txpowId: spliceFundingTxId,
      broadcastAt: Date.now(),
      published: false,
      // OMN-075: name the successor this splice must produce. Recovery prefers
      // this over the caller's global observation parameters, so two
      // interrupted splices can never be reconciled against each other.
      expected: {
        address: (channel as unknown as OmniaChannel).fundingAddress,
        tokenId: (channel as unknown as OmniaChannel).tokenId,
        amount: rawNewTotal.toString(),
      },
    };
    await options?.pendingSpliceStore?.save(journal);

    if (options?.broadcast) {
      const result = await options.broadcast(txHex);
      if (result.txpowid) spliceFundingTxId = result.txpowid;
      if (result.success === false && !result.txpowid) {
        throw new Error(
          'Splice TX broadcast rejected by the network — channel state not advanced',
        );
      }
      published = true;
      journal = { ...journal, txpowId: spliceFundingTxId, published };
      await options.pendingSpliceStore?.save(journal);
    }

    // Commit leases on confirmed splice TX
    if (proposerLease) {
      await proposerLease.commitKeyUse(proposal.proposerReservationId, spliceFundingTxId);
      committed.add(proposal.proposerReservationId);
    }
    if (acceptorLease) {
      await acceptorLease.commitKeyUse(acceptance.acceptorReservationId, spliceFundingTxId);
      committed.add(acceptance.acceptorReservationId);
    }
  } catch (err) {
    // Burn any reservations that were not yet committed (fail-close lease accounting)
    await Promise.allSettled([
      proposerLease && !committed.has(proposal.proposerReservationId)
        ? proposerLease.burnReservation(proposal.proposerReservationId, 'finalize-failed')
        : undefined,
      acceptorLease && !committed.has(acceptance.acceptorReservationId)
        ? acceptorLease.burnReservation(acceptance.acceptorReservationId, 'finalize-failed')
        : undefined,
    ].filter((x): x is Promise<void> => x !== undefined));
    throw err;
  }

  const params = proposal.params;

  // Observe the actual successor. The old channel coin is spent by the splice,
  // so `txid-0` is only a placeholder; the live coin id comes from the funding
  // address. Until it is confirmed the channel must not be reported active —
  // with no observer we cannot know, so it stays funding_pending (CAN-011).
  let spliceFundingCoinId = `${spliceFundingTxId}-0`;
  let successorStatus: 'active' | 'funding_pending' = 'funding_pending';
  let successorObserved = false;
  let observationError: string | undefined;
  if (options?.chainProvider) {
    const predecessorCoinId =
      (channel as unknown as OmniaChannel).latestCoinId
      ?? (channel as unknown as OmniaChannel).fundingCoinId;
    try {
      const observed = await observeSpliceSuccessor(options.chainProvider, {
        address: (channel as unknown as OmniaChannel).fundingAddress,
        tokenId: (channel as unknown as OmniaChannel).tokenId,
        amount: rawNewTotal,
        confirmations: options.confirmations ?? 1,
        timeoutMs: options.successorTimeoutMs ?? 30_000,
        pollIntervalMs: options.successorPollMs ?? 1_000,
        // OMN-074: the successor must be an output of this splice and the splice
        // must consume the predecessor coin.
        spliceTxId: spliceFundingTxId,
        // OMN-216: an updated channel spends `latestCoinId`, not the funding
        // coin, so lineage must be anchored to the coin the splice actually
        // consumed.
        ...(predecessorCoinId ? { predecessorCoinId } : {}),
        requireLineage: options.requireSuccessorLineage ?? true,
      });
      if (observed) {
        spliceFundingCoinId = observed.coinId;
        successorObserved = true;
        successorStatus = observed.confirmed ? 'active' : 'funding_pending';
      } else {
        successorStatus = 'funding_pending';
      }
    } catch (err) {
      // OMN-216: once the transaction is published the splice cannot be
      // un-published, so a lineage/observation failure must leave a recoverable
      // journal entry and a `funding_pending` channel rather than discard the
      // successor and orphan the on-chain coin. A mine-only finalize (nothing
      // broadcast) still fails closed.
      if (!published) throw err;
      observationError = err instanceof Error ? err.message : String(err);
      if (journal) {
        journal = { ...journal, txpowId: spliceFundingTxId, published, lastError: observationError };
        await options.pendingSpliceStore?.save(journal);
      }
      successorStatus = 'funding_pending';
    }
  }

  const splicedChannel: SplicedChannel = {
    ...(channel as unknown as OmniaChannel),
    status: successorStatus,
    splicedFrom: channel.channelId,
    spliceType: params.type,
    spliceFundingTxId,
    spliceFundingCoinId,
    fundingTxId: spliceFundingTxId,
    fundingCoinId: spliceFundingCoinId,
    // R2-SPL-3: the successor is the channel's live coin from now on. Leaving
    // the predecessor's `latestCoinId`/`onChainSequence` in place made the next
    // splice anchor lineage to a coin the previous splice had already spent, so
    // a second splice could never activate.
    ...(published || successorObserved
      ? {
          latestCoinId: spliceFundingCoinId,
          onChainSequence: proposal.spliceTxDraft.nextSequence,
        }
      : {}),
    // OMN-203: the mined TxPoW is always part of the result, so a caller that
    // only mined (or whose broadcast failed later) can still publish it.
    spliceTxHex: txHex,
    splicePublished: published,
    ...(observationError ? { spliceObservationError: observationError } : {}),
    totalValue: params.newTotalValue,
    balances: params.newBalances,
    currentSequence: proposal.spliceTxDraft.nextSequence,
    latestState: null,
    pendingHTLCs: [],
    stateLog: [
      ...channel.stateLog,
      {
        sequence: proposal.spliceTxDraft.nextSequence,
        timestamp: Date.now(),
        balances: { ...params.newBalances },
        htlcCount: 0,
        event: 'update',
      },
    ],
    updatedAt: Date.now(),
  };

  // OMN-076: persist the successor, retire the predecessor, then complete the
  // journal entry — in that order. Clearing the journal first left a crash
  // window where the successor was on chain, the predecessor was still local,
  // and no recovery record existed. With `persistSuccessor` supplied by the
  // caller (the host owns the channel store), that window is closed.
  if (options?.persistSuccessor) {
    await options.persistSuccessor(splicedChannel);
  }

  // OMN-203: never retire a predecessor for a transaction that is not on the
  // network. A mine-only finalize is the supported test/dry-run path (the hex
  // is returned above) and leaves the quiesced channel intact.
  if (published) {
    // Mark the old (quiesced) channel as spliced — it is now invalidated.
    // Any further operations on `channel` should be rejected by status checks.
    (channel as unknown as OmniaChannel).status = 'spliced';
  }

  if (published && successorStatus === 'active') {
    await options?.pendingSpliceStore?.clear(proposal.spliceId);
  }

  return splicedChannel;
}
