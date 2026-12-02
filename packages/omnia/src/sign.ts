import { HTLCHelper, bytesToHex, hexToBytes, sha3_256 } from '@totemsdk/core';
import type { WotsLeaseProvider, SigningIndices } from '@totemsdk/wots-lease';
import type {
  OmniaChannel,
  OmniaTxDraft,
  SignedChannelState,
  ChannelSigner,
  ChannelSignature,
  ProgramTransition,
  VerifyStateOptions,
  HTLCRecord,
} from './types.js';
import {
  BalanceConservationError,
  SequenceError,
  SequenceJumpError,
  SignerOutcomeUnknownError,
  SignerRefusalError,
} from './errors.js';
import { serializeTxDraft, computeOmniaTxDigest, stateVariablesEqual, stateCommitmentV2Matches } from './transactions.js';
import {
  abandonSigningAttempt,
  markSigningAttemptAmbiguous,
  beginSigningAttempt,
  commitSigningAttempt,
  enforceUpdateGuards,
  releaseUpdateGuard,
  sealUpdateGuard,
  partyIdentityError,
} from './guards.js';
import { flatSigningIndex, MAX_SEQUENCE_ADVANCE } from './capacity.js';
import { addClosePackageSignature, buildUnsignedClosePackage, verifyClosePackage, verifyPartialClosePackage } from './close-package.js';
import { validateChannelStateWithKissvm } from './kissvm.js';
import { buildProgramUpdateTx, computeProgramUpdateDigestHex, resolveChannelProgram } from './program.js';
import { canonicalizeProgramTransition } from './transition.js';
import { verifyRegistryRootCommitment } from './registry-anchor.js';
import { deriveSignatureLeafBinding, verifyChannelSignature } from './wots.js';
import { makeSelfCustody, type SignDomain, type SignRequest, type SignerPort } from './custody.js';

function resolveSignerOrThrow(channel: OmniaChannel, signer?: ChannelSigner): ChannelSigner {
  const effective = signer ?? channel.localSigner;
  if (!effective) throw new Error('No signer provided and channel.localSigner is not set');
  return effective;
}

/** Request context for a custody-gated signature. */
export interface CustodySignDigestOptions {
  channel: OmniaChannel;
  digest: Uint8Array;
  indices: SigningIndices;
  purpose: string;
  signer: ChannelSigner;
  /** When supplied, every signature is routed through the policy/custody gate. */
  signerPort?: SignerPort;
  domain?: SignDomain;
  /** Value being moved, for the signer's spending policy. */
  amount?: bigint;
}

/**
 * R2-SET-8: route a chain-digest signature through the `SignerPort`.
 *
 * The peer-driven settlement co-sign path signed with the raw `ChannelSigner`,
 * so a hosted wallet's policy engine and custody gate were never consulted: any
 * settlement the peer asked for was signed whatever the wallet's limits said.
 * Every chain signature must go through the port when one is configured, with a
 * `settlement`/`channel` domain and the moved amount in the request context.
 */
export async function signDigestWithCustody(options: CustodySignDigestOptions): Promise<ChannelSignature> {
  const { signerPort } = options;
  if (!signerPort) return options.signer.sign(options.digest, options.indices);
  if (signerPort.publicKeyDigest !== options.signer.publicKeyDigest) {
    throw new Error('signer port does not match the channel signer');
  }
  const request: SignRequest = {
    requestId: `channel-${options.channel.channelId}-${options.purpose}-${Date.now()}`,
    kind: 'chain',
    domain: options.domain ?? 'channel',
    digest: options.digest,
    context: {
      summary: options.purpose,
      asset: options.channel.tokenId,
      ...(options.amount !== undefined ? { amount: options.amount.toString() } : {}),
    },
    signers: [signerPort.publicKeyDigest],
    signingIndices: options.indices,
    custody: makeSelfCustody(),
    expiresAt: Date.now() + 60_000,
  };
  return signerPort.sign(request);
}

/**
 * Core signing primitive used by both update and settlement paths.
 * Handles the full wots-lease reserve → sign → commit cycle for any OmniaTxDraft.
 *
 * The signed digest is the canonical Minima transaction digest, matching the
 * domain Minima validates in TxPoWChecker.checkSignatures().
 *
 * @param channel      - The channel context (used for treeId and localSigner fallback).
 * @param draft        - Pre-built TX draft to sign (update TX or settlement TX).
 * @param purpose      - Human-readable purpose label stored with the lease reservation.
 * @param leaseProvider - WOTS lease provider for key slot reservation/commit.
 * @param signer       - Optional explicit signer; falls back to channel.localSigner.
 */
export interface SignTxDraftOptions {
  /** Route the signature through the policy/custody gate (R2-SET-8). */
  signerPort?: SignerPort;
  domain?: SignDomain;
  amount?: bigint;
}

export async function signTxDraft(
  channel: OmniaChannel,
  draft: OmniaTxDraft,
  purpose: string,
  leaseProvider: WotsLeaseProvider,
  signer?: ChannelSigner,
  options: SignTxDraftOptions = {},
): Promise<{ signature: ChannelSignature; indices: SigningIndices; transactionHex: string }> {
  const effectiveSigner = resolveSignerOrThrow(channel, signer);
  const digest = computeOmniaTxDigest(draft);

  const reservation = await leaseProvider.reserveKeyUse({
    treeId: `omnia-channel-${channel.channelId}`,
    purpose,
    payloadHash: Buffer.from(digest).toString('hex'),
  });

  const signature = await signDigestWithCustody({
    channel,
    digest,
    indices: reservation.indices,
    purpose,
    signer: effectiveSigner,
    signerPort: options.signerPort,
    domain: options.domain ?? 'channel',
    ...(options.amount !== undefined ? { amount: options.amount } : {}),
  });
  await leaseProvider.commitKeyUse(reservation.reservationId, bytesToHex(digest));

  const transactionHex = serializeTxDraft(draft);
  return { signature, indices: reservation.indices, transactionHex };
}

/**
 * Signs a channel update state and returns the full partial `SignedChannelState`.
 *
 * Signs the canonical Minima update transaction digest. The full off-chain state
 * is bound through StateCommitmentV2 embedded in STATE(102), making the digest
 * both L1-visible and KISSVM-visible.
 *
 * Executes the full reserve → sign → commit WOTS lease cycle and returns a
 * `Partial<SignedChannelState>` with `signatures` and `signingIndices` keyed by the
 * signer's `partyId`, ready to be forwarded to the counterparty for co-signing.
 *
 * @param channel       - The channel context (used for treeId, localSigner fallback, pendingHTLCs).
 * @param update        - New sequence number and balance split for this state.
 * @param leaseProvider - WOTS lease provider.
 * @param signer        - Optional explicit signer; falls back to channel.localSigner.
 */
export interface UnsignedStateUpdate {
  channel: OmniaChannel;
  newSequence: number;
  newBalances: Record<string, bigint>;
  pendingHTLCs: OmniaChannel['pendingHTLCs'];
  stateVariables: OmniaTxDraft['stateVariables'];
  programTransition: ProgramTransition | undefined;
  transactionHex: string;
  updateDigest: Uint8Array;
  settlementDigest: Uint8Array;
  payloadHash: string;
  signerPartyId: string;
  unsignedClosePackage: ReturnType<typeof buildUnsignedClosePackage>;
}

export interface PreparedStateUpdate extends UnsignedStateUpdate {
  updateReservation: { reservationId: string; indices: SigningIndices };
  settlementReservation: { reservationId: string; indices: SigningIndices };
}

/**
 * Build a channel update without reserving a lease or signing.
 *
 * Used by coordinator/wallet flows: the wallet reserves and signs, then returns
 * the signatures and indices to `finalizeStateUpdateWithIndices`.
 */
export function buildStateUpdate(
  channel: OmniaChannel,
  update: { newSequence: number; newBalances: Record<string, bigint>; programTransition?: ProgramTransition },
  signer?: Pick<ChannelSigner, 'publicKeyDigest'>,
): UnsignedStateUpdate {
  const { newSequence, newBalances } = update;
  const signerDigest = signer?.publicKeyDigest ?? channel.localSigner?.publicKeyDigest;
  if (!signerDigest) throw new Error('No signer public key digest provided and channel.localSigner is not set');
  const signerParty = channel.parties.find(p => p.publicKeyDigest === signerDigest);
  if (!signerParty) throw new Error('Signer public key digest not found in channel parties');

  // R2-WIT-1: the signed state carries the channel's whole HTLC history. The
  // transaction and the commitment cover only pending records, but a state that
  // drops terminal ones is rejected by the next co-signer ("terminal HTLC …
  // was removed from history"), so every ordinary update after the first
  // settled HTLC failed until the host patched the payload after signing.
  const pendingHTLCs = channel.pendingHTLCs.filter(h => h.status === 'pending');
  const htlcTotal = pendingHTLCs.reduce((sum, h) => sum + h.amount, 0n);
  const balanceSum = Object.values(newBalances).reduce((sum, value) => sum + value, 0n);
  if (balanceSum + htlcTotal !== channel.totalValue) {
    throw new BalanceConservationError(channel.totalValue, balanceSum + htlcTotal);
  }
  for (const [partyId, balance] of Object.entries(newBalances)) {
    if (balance < 0n) throw new Error(`Negative balance for ${partyId}: ${balance}`);
  }
  const programTransition = canonicalizeProgramTransition(update.programTransition);
  const draft = buildProgramUpdateTx(channel, newSequence, newBalances, channel.pendingHTLCs, programTransition);
  // R2-CH-3: bound a single message's sequence advance. `newSequence` comes from
  // the caller (and, on the co-sign path, from the peer); without this one state
  // could seal the channel's entire remaining sequence range.
  const advance = newSequence - channel.currentSequence;
  if (Number.isFinite(advance) && advance > MAX_SEQUENCE_ADVANCE) {
    throw new SequenceJumpError(channel.currentSequence, newSequence, MAX_SEQUENCE_ADVANCE);
  }
  // R2-SIGN-5: the local signing path never ran the program validator, so a
  // local caller could sign (and broadcast) a state the program's own rules
  // forbid — a meter reading at a caller-chosen price, a vault release before
  // its sequence, a treasury spend over its cap. The peer rejects it and the
  // value is stranded behind an unusable state. Validate before the lease is
  // reserved: nothing is signed for a state the program refuses.
  const program = resolveChannelProgram({ id: channel.programId, version: channel.programVersion });
  const programVerdict = program.validateTransition?.({
    channel,
    previousState: channel.latestState,
    nextState: {
      sequence: newSequence,
      balances: newBalances,
      pendingHTLCs: channel.pendingHTLCs,
      stateVariables: draft.stateVariables,
      transactionHex: '',
      signatures: {},
      signingIndices: {},
      programTransition,
    },
    transition: programTransition,
  });
  if (programVerdict && !programVerdict.valid) {
    throw new Error(`program validation failed: ${programVerdict.error ?? 'invalid transition'}`);
  }
  const updateDigest = computeOmniaTxDigest(draft);
  const payloadHash = computeProgramUpdateDigestHex(
    channel,
    newSequence,
    newBalances,
    channel.pendingHTLCs,
    programTransition,
  );

  const unsignedClosePackage = buildUnsignedClosePackage(channel, {
    sequence: newSequence,
    balances: newBalances,
    pendingHTLCs: channel.pendingHTLCs,
    stateVariables: draft.stateVariables,
    programTransition,
  });

  return {
    channel,
    newSequence,
    newBalances,
    pendingHTLCs: channel.pendingHTLCs,
    stateVariables: draft.stateVariables,
    programTransition,
    transactionHex: serializeTxDraft(draft),
    updateDigest,
    settlementDigest: hexToBytes(unsignedClosePackage.settlement.txDigest),
    payloadHash,
    signerPartyId: signerParty.partyId,
    unsignedClosePackage,
  };
}

/**
 * Build and reserve a channel update without signing it.
 *
 * The caller owns the reservations: sign `updateDigest` and `settlementDigest`
 * with the reserved indices, then call `finalizeStateUpdate` and commit the
 * leases. On any failure before returning, the reservations are burned.
 */
export async function prepareStateUpdate(
  channel: OmniaChannel,
  update: { newSequence: number; newBalances: Record<string, bigint>; programTransition?: ProgramTransition },
  leaseProvider: WotsLeaseProvider,
  signer?: ChannelSigner,
): Promise<PreparedStateUpdate> {
  const unsigned = buildStateUpdate(channel, update, signer);

  const updateReservation = await leaseProvider.reserveKeyUse({
    treeId: `omnia-channel-${channel.channelId}`,
    purpose: `channel-update-seq-${unsigned.newSequence}`,
    payloadHash: Buffer.from(unsigned.updateDigest).toString('hex'),
  });

  let settlementReservation: { reservationId: string; indices: SigningIndices } | undefined;
  try {
    settlementReservation = await leaseProvider.reserveKeyUse({
      treeId: `omnia-channel-${channel.channelId}`,
      purpose: `channel-settlement-seq-${unsigned.newSequence}`,
      payloadHash: unsigned.unsignedClosePackage.settlement.txDigest,
    });
    return { ...unsigned, updateReservation, settlementReservation };
  } catch (err) {
    await leaseProvider.burnReservation(updateReservation.reservationId, 'channel-update-prepare-failed').catch(() => {});
    if (settlementReservation) {
      await leaseProvider.burnReservation(settlementReservation.reservationId, 'channel-update-prepare-failed').catch(() => {});
    }
    throw err;
  }
}

/** Assemble a `SignedChannelState` from unsigned data and wallet-supplied indices. */
export function finalizeStateUpdateWithIndices(
  unsigned: UnsignedStateUpdate,
  updateSignature: ChannelSignature,
  updateIndices: SigningIndices,
  settlementSignature: ChannelSignature,
  settlementIndices: SigningIndices,
): Partial<SignedChannelState> {
  // OMN-137: one one-time leaf must never sign two different digests. The
  // update and its pre-signed settlement are different digests, so they must
  // use different leaves at every call site (the host's submitPay guard is not
  // enough on its own).
  const leafKey = (indices: SigningIndices): string =>
    `${indices.addressIndex}:${indices.l1}:${indices.l2}`;
  if (leafKey(updateIndices) === leafKey(settlementIndices)) {
    throw new Error('update and settlement signatures must use different WOTS leaves');
  }
  const closePackage = addClosePackageSignature(
    unsigned.unsignedClosePackage,
    unsigned.signerPartyId,
    updateSignature,
    updateIndices,
    settlementSignature,
    settlementIndices,
  );

  return {
    sequence: unsigned.newSequence,
    balances: unsigned.newBalances,
    pendingHTLCs: unsigned.pendingHTLCs,
    stateVariables: unsigned.stateVariables,
    transactionHex: unsigned.transactionHex,
    signatures: { [unsigned.signerPartyId]: updateSignature },
    signingIndices: { [unsigned.signerPartyId]: updateIndices },
    closePackage,
    programTransition: unsigned.programTransition,
  };}

/** Assemble a `SignedChannelState` from a prepared update and its signatures. */
export function finalizeStateUpdate(
  prepared: PreparedStateUpdate,
  updateSignature: ChannelSignature,
  settlementSignature: ChannelSignature,
): Partial<SignedChannelState> {
  return finalizeStateUpdateWithIndices(
    prepared,
    updateSignature,
    prepared.updateReservation.indices,
    settlementSignature,
    prepared.settlementReservation.indices,
  );
}

/**
 * Signs a channel update state and returns the full partial `SignedChannelState`.
 *
 * This is the local-signer path: prepare -> sign both digests -> commit -> finalize.
 * For a wallet/coordinator flow use `prepareStateUpdate` + `finalizeStateUpdate`.
 */
export async function signState(
  channel: OmniaChannel,
  update: { newSequence: number; newBalances: Record<string, bigint>; programTransition?: ProgramTransition },
  leaseProvider: WotsLeaseProvider,
  signer?: ChannelSigner,
  signerPort?: SignerPort,
): Promise<Partial<SignedChannelState>> {
  const effectiveSigner = resolveSignerOrThrow(channel, signer);
  // OMN-121: a policy signer needs the amount being signed. Derive it from the
  // transition itself (largest balance move or the pending HTLC value) instead
  // of leaving it to caller metadata, so a spending limit cannot be bypassed by
  // omitting `context.amount`.
  let movedAmount = 0n;
  for (const [partyId, next] of Object.entries(update.newBalances)) {
    const previous = channel.balances[partyId] ?? 0n;
    const delta = next > previous ? next - previous : previous - next;
    if (delta > movedAmount) movedAmount = delta;
  }
  const pendingHtlcAmount = channel.pendingHTLCs
    .filter((htlc) => htlc.status === 'pending')
    .reduce((sum, htlc) => sum + htlc.amount, 0n);
  if (pendingHtlcAmount > movedAmount) movedAmount = pendingHtlcAmount;

  const signDigest = async (
    digest: Uint8Array,
    indices: SigningIndices,
    purpose: string,
  ): Promise<ChannelSignature> => {
    // R2-SET-8: the same custody/policy gate applies to channel updates, so a
    // hosted signer's limits cover both pay and co-sign.
    return signDigestWithCustody({
      channel,
      digest,
      indices,
      purpose,
      signer: effectiveSigner,
      signerPort,
      domain: 'channel',
      amount: movedAmount,
    });
  };

  // The co-sign path enters here directly, so the guard must be enforced for
  // every caller, not only for `updateState`'s pre-check.
  const payloadHash = computeProgramUpdateDigestHex(
    channel,
    update.newSequence,
    update.newBalances,
    channel.pendingHTLCs,
    canonicalizeProgramTransition(update.programTransition),
  );
  const prepared = await (async () => {
    const guardError = enforceUpdateGuards(
      channel.channelId,
      update.newSequence,
      payloadHash,
      channel.pendingProposal,
    );
    if (guardError) throw new Error(guardError);
    // OMN-039: the durable intent must exist before the signer is invoked, so a
    // crash after signature production still blocks a conflicting payload.
    try {
      await beginSigningAttempt({
        channelId: channel.channelId,
        sequence: update.newSequence,
        payloadHash,
        purpose: `channel-update-seq-${update.newSequence}`,
      });
    } catch (err) {
      // R2-CH-8 / OMN-205: the watermark release used to live only in
      // `updateState`, so the peer co-sign path — which calls `signState`
      // directly — leaked the sequence on a journal fault. Nothing has been
      // signed here, so the guard (and any intent) must be released for a
      // retry. The durable journal, when it holds a conflicting payload, stays
      // authoritative: `releaseUpdateGuard` never unseals a signed sequence.
      releaseUpdateGuard(channel.channelId, update.newSequence, payloadHash);
      await abandonSigningAttempt(channel.channelId, update.newSequence, payloadHash).catch(() => {});
      throw err;
    }
    try {
      return prepareStateUpdate(channel, update, leaseProvider, signer);
    } catch (err) {
      releaseUpdateGuard(channel.channelId, update.newSequence, payloadHash);
      await abandonSigningAttempt(channel.channelId, update.newSequence, payloadHash).catch(() => {});
      throw err;
    }
  })();
  /**
   * OMN-109: an external signer that throws has an unknown outcome — it may
   * already have produced (and even released) a signature. Only a definite
   * refusal may release the guard; everything else seals the sequence.
   */
  const signKnownOutcome = async (
    digest: Uint8Array,
    indices: typeof prepared.updateReservation.indices,
    purpose: string,
    external: boolean,
  ): Promise<Uint8Array> => {
    try {
      return await signDigest(digest, indices, purpose);
    } catch (err) {
      if (err instanceof SignerRefusalError) throw err;
      if (err instanceof SignerOutcomeUnknownError) {
        sealUpdateGuard(channel.channelId, prepared.newSequence);
        await markSigningAttemptAmbiguous(channel.channelId, prepared.newSequence, payloadHash).catch(() => {});
        throw err;
      }
      if (!external) {
        // A local in-process signer that throws never returned a signature, so
        // the failure is definite and the attempt may be retried.
        throw err;
      }
      sealUpdateGuard(channel.channelId, prepared.newSequence);
      await markSigningAttemptAmbiguous(channel.channelId, prepared.newSequence, payloadHash).catch(() => {});
      throw new SignerOutcomeUnknownError(
        `signer outcome is unknown for channel ${channel.channelId} sequence ${prepared.newSequence}; `
        + 'the signing guard stays sealed until the attempt is reconciled',
        err,
      );
    }
  };

  try {
    const updateSignature = await signKnownOutcome(
      prepared.updateDigest,
      prepared.updateReservation.indices,
      `channel-update-seq-${prepared.newSequence}`,
      Boolean(signerPort),
    );
    // From the first signature onward a different payload at this sequence must
    // never be signed, even if the rest of the flow fails.
    sealUpdateGuard(channel.channelId, prepared.newSequence);
    const settlementSignature = await signKnownOutcome(
      prepared.settlementDigest,
      prepared.settlementReservation.indices,
      `channel-settlement-seq-${prepared.newSequence}`,
      Boolean(signerPort),
    );
    await leaseProvider.commitKeyUse(
      prepared.updateReservation.reservationId,
      bytesToHex(prepared.updateDigest),
    );
    await leaseProvider.commitKeyUse(
      prepared.settlementReservation.reservationId,
      bytesToHex(prepared.settlementDigest),
    );
    await commitSigningAttempt(channel.channelId, prepared.newSequence, payloadHash).catch(() => {});
    return finalizeStateUpdate(prepared, updateSignature, settlementSignature);
  } catch (err) {
    // No signature was produced if the guard was never sealed, so both the
    // watermark and the durable intent may be released for a retry.
    releaseUpdateGuard(channel.channelId, prepared.newSequence, payloadHash);
    await abandonSigningAttempt(channel.channelId, prepared.newSequence, payloadHash).catch(() => {});
    await leaseProvider.burnReservation(prepared.updateReservation.reservationId, 'channel-update-sign-failed').catch(() => {});
    await leaseProvider.burnReservation(prepared.settlementReservation.reservationId, 'channel-settlement-sign-failed').catch(() => {});
    throw err;
  }
}

/**
 * OMN-098: sign the sequence-0 state a channel must hold before its funding is
 * broadcast. The returned partial state carries this party's update, settlement
 * and close-package signatures; the counterparty's partial state is merged with
 * `attachCounterpartySignature`, then `verifyClosePackage` must pass.
 */
export async function signInitialChannelState(
  channel: OmniaChannel,
  leaseProvider: WotsLeaseProvider,
  signer?: ChannelSigner,
  signerPort?: SignerPort,
): Promise<Partial<SignedChannelState>> {
  if (channel.currentSequence !== 0 || channel.latestState) {
    throw new Error('signInitialChannelState only applies to a channel that has no state yet');
  }
  return signState(
    channel,
    { newSequence: 0, newBalances: { ...channel.balances } },
    leaseProvider,
    signer,
    signerPort,
  );
}

/**
 * Verify a channel state signature using off-chain WOTS verification.
 *
  * Rebuilds the canonical Minima update transaction digest and verifies it
  * against the party's stored public key digest using `verifyChannelSignature`
  * (the wallet's hierarchical TreeKey scheme, RFC-037).
 *
 * Because the commitment covers the full off-chain state (sequence + balance split +
 * pending HTLCs), any tampering with these fields after signing will cause verification
 * to fail, preserving the integrity of dispute evidence.
 */
export function verifyStateSignature(
  channel: OmniaChannel,
  state: SignedChannelState,
  partyId: string,
  publicKeyDigest: string,
): boolean {
  const party = channel.parties.find(p => p.partyId === partyId);
  if (!party) return false;

  const sig = state.signatures[partyId];
  if (!sig || !(sig instanceof Uint8Array)) return false;

  try {
    const draft = buildProgramUpdateTx(channel, state.sequence, state.balances, state.pendingHTLCs, state.programTransition);
    const digest = computeOmniaTxDigest(draft);
    // The signed payload is the update transaction, whose state variables and
    // bytes are derived from the state fields. The carried copies must match:
    // otherwise a validly signed state can be re-labelled with arbitrary
    // stateVariables/transactionHex and the signature would still verify.
    if (!stateVariablesEqual(state.stateVariables, draft.stateVariables)) return false;
    if (state.transactionHex !== serializeTxDraft(draft)) return false;
    if (!verifyChannelSignature(sig, digest, publicKeyDigest)) return false;

    // The signature proof itself encodes the signing leaf. Bind it to the
    // claimed indices so a peer cannot record a safe index while actually
    // spending a different (e.g. already-reused) WOTS leaf. Non-tree signature
    // encodings carry no recoverable path and are governed by verification
    // alone.
    const indices = state.signingIndices?.[partyId];
    if (!indices) return false;
    const binding = deriveSignatureLeafBinding(sig);
    if (binding && (binding.high !== 0 || binding.l1 !== indices.l1 || binding.l2 !== indices.l2)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates a proposed state transition without requiring signing indices.
 * Checks: sequence monotonicity, balance conservation.
 * Double-sign detection is handled at the updateState level using pendingProposal.
 */
export function validateStateTransition(
  channel: OmniaChannel,
  newSequence: number,
  newBalances: Record<string, bigint>,
  pendingHTLCDelta: bigint,
): void {
  if (newSequence <= channel.currentSequence) {
    throw new SequenceError(channel.currentSequence, newSequence);
  }

  const totalValue = channel.totalValue;
  const htlcTotal = channel.pendingHTLCs
    .filter(h => h.status === 'pending')
    .reduce((a, h) => a + h.amount, 0n) + pendingHTLCDelta;
  const balanceSum = Object.values(newBalances).reduce((a, b) => a + b, 0n);
  if (balanceSum + htlcTotal !== totalValue) {
    throw new BalanceConservationError(totalValue, balanceSum + htlcTotal);
  }
}

function validateBalanceShape(
  channel: OmniaChannel,
  state: SignedChannelState,
  errors: string[],
): void {
  // R2-CH-9: the participant set itself must be valid before the balance map is
  // compared against it (two parties sharing one id collapse into one key).
  const identityError = partyIdentityError(channel.parties);
  if (identityError) errors.push(identityError);
  const partyIds = new Set(channel.parties.map(p => p.partyId));
  const keys = Object.keys(state.balances);
  if (keys.length !== partyIds.size || keys.some(k => !partyIds.has(k))) {
    errors.push('balance map does not match the channel participant set');
  }
  for (const [partyId, balance] of Object.entries(state.balances)) {
    if (balance < 0n) errors.push(`negative balance for party ${partyId}`);
  }
}

const HTLC_HASHLOCK = /^(0x)?[0-9a-fA-F]{64}$/;

function normalizePreimage(preimage: string | Uint8Array | undefined): string | undefined {
  if (!preimage) return undefined;
  if (preimage instanceof Uint8Array) {
    return Buffer.from(preimage).toString('hex');
  }
  const raw = preimage.replace(/^0x/i, '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(raw) ? raw : undefined;
}

function normalizeHashlock(hashlock: string): string {
  return hashlock.replace(/^0x/i, '').toLowerCase();
}

function sha3HexNormalized(preimageHex: string): string {
  return Buffer.from(sha3_256(Uint8Array.from(Buffer.from(preimageHex, 'hex')))).toString('hex');
}

function normalizeAddressValue(value: string): string {
  return value.replace(/^0x/i, '').toLowerCase();
}

/** R2-CH-1: the locked terms of an HTLC, independent of its status. */
function htlcTermsChanged(a: HTLCRecord, b: HTLCRecord): boolean {
  return a.amount !== b.amount
    || a.hashlock.toLowerCase() !== b.hashlock.toLowerCase()
    || a.timeoutBlock !== b.timeoutBlock
    || a.direction !== b.direction
    || a.senderPublicKeyDigest !== b.senderPublicKeyDigest
    || a.recipientPublicKeyDigest !== b.recipientPublicKeyDigest
    || normalizeAddressValue(a.htlcAddress) !== normalizeAddressValue(b.htlcAddress);
}

function partyIdForDigest(channel: OmniaChannel, digest: string): string | undefined {
  return channel.parties.find(
    (party) => normalizeAddressValue(party.publicKeyDigest) === normalizeAddressValue(digest),
  )?.partyId;
}

/**
 * Structural and lifecycle validation for peer-supplied pending HTLCs.
 *
 * Conservation alone is insufficient: a malformed HTLC can preserve the sum
 * while moving value, and a peer-supplied status change can remove a local
 * lock without proof. This is separate from the economic `CoSignPolicy`.
 */
function validateHtlcSet(
  channel: OmniaChannel,
  state: SignedChannelState,
  errors: string[],
  opts?: VerifyStateOptions,
): void {
  const partyDigests = new Set(channel.parties.map(p => p.publicKeyDigest));
  const seen = new Set<string>();
  const previous = new Map(channel.pendingHTLCs.map(h => [h.htlcId, h]));

  for (const h of state.pendingHTLCs) {
    if (!h.htlcId || seen.has(h.htlcId)) {
      errors.push(`duplicate or empty HTLC id '${String(h.htlcId)}'`);
    }
    seen.add(h.htlcId);
    if (!(h.amount > 0n)) errors.push(`HTLC ${h.htlcId} amount must be positive`);
    if (!HTLC_HASHLOCK.test(h.hashlock)) errors.push(`HTLC ${h.htlcId} hashlock is not 32-byte hex`);
    if (!(h.timeoutBlock > 0n)) errors.push(`HTLC ${h.htlcId} timeoutBlock must be positive`);
    if (h.direction !== 'offered' && h.direction !== 'received') {
      errors.push(`HTLC ${h.htlcId} has invalid direction`);
    }
    if (!['pending', 'fulfilled', 'timed_out'].includes(h.status)) {
      errors.push(`HTLC ${h.htlcId} has invalid status '${String(h.status)}'`);
    }
    if (!partyDigests.has(h.senderPublicKeyDigest) || !partyDigests.has(h.recipientPublicKeyDigest)) {
      errors.push(`HTLC ${h.htlcId} sender/recipient is not a channel party`);
    }
    if (h.senderPublicKeyDigest === h.recipientPublicKeyDigest) {
      errors.push(`HTLC ${h.htlcId} sender and recipient are the same party`);
    }
    // OMN-128: the payout target is part of the HTLC's terms, not a free field.
    // A peer must not be able to redirect a pending HTLC at settlement.
    if (h.status === 'pending') {
      const derived = HTLCHelper.createHTLC(
        h.senderPublicKeyDigest,
        h.recipientPublicKeyDigest,
        h.hashlock,
        h.timeoutBlock,
      ).address;
      if (normalizeAddressValue(h.htlcAddress) !== normalizeAddressValue(derived)) {
        errors.push(`HTLC ${h.htlcId} payout address does not match its terms`);
      }
    }

    const prior = previous.get(h.htlcId);
    if (prior) {
      if (prior.status !== 'pending' && h.status === 'pending') {
        errors.push(`HTLC ${h.htlcId} cannot be revived from '${prior.status}'`);
      }
      if (prior.status === 'pending' && h.status === 'pending') {
        if (htlcTermsChanged(prior, h)) {
          errors.push(`HTLC ${h.htlcId} terms changed while still pending`);
        }
      }
      // R2-CH-1: the transition out of `pending` is where the money moves. The
      // terms that were locked must be the terms that are released; without
      // this, a payer can shrink `amount` (or swap the hashlock) at fulfilment
      // and the recipient co-signs the smaller credit.
      if (prior.status === 'pending' && h.status !== 'pending') {
        if (htlcTermsChanged(prior, h)) {
          errors.push(`HTLC ${h.htlcId} terms changed when it became '${h.status}'`);
        }
      }
      // OMN-164: a terminal record is historical fact; it cannot be relabelled
      // or edited by a later co-signed state.
      if (prior.status !== 'pending') {
        if (prior.status !== h.status || htlcTermsChanged(prior, h)) {
          errors.push(`HTLC ${h.htlcId} terminal record was rewritten`);
        }
      }
      // OMN-061/133: a terminal transition releases the lock, so it needs both
      // proof and the matching balance credit. Without the credit a payer can
      // "fulfil" its own payment while keeping the value.
      if (prior.status === 'pending' && h.status === 'fulfilled') {
        const revealed = normalizePreimage(opts?.preimage);
        if (!revealed) {
          errors.push(`HTLC ${h.htlcId} cannot be fulfilled without a revealed preimage`);
        } else if (sha3HexNormalized(revealed) !== normalizeHashlock(prior.hashlock)) {
          errors.push(`HTLC ${h.htlcId} preimage does not match its hashlock`);
        }
        const recipientPartyId = partyIdForDigest(channel, h.recipientPublicKeyDigest);
        if (
          recipientPartyId !== undefined
          && (state.balances[recipientPartyId] ?? 0n)
            // R2-CH-1: credit the amount that was locked, never the claimed one.
            !== (channel.balances[recipientPartyId] ?? 0n) + prior.amount
        ) {
          errors.push(`HTLC ${h.htlcId} fulfilment does not credit its recipient`);
        }
      }
      if (prior.status === 'pending' && h.status === 'timed_out') {
        if (opts?.chainHeight === undefined) {
          errors.push(`HTLC ${h.htlcId} cannot time out without authoritative chain height`);
        } else if (BigInt(opts.chainHeight) < prior.timeoutBlock) {
          errors.push(`HTLC ${h.htlcId} timed out before block ${prior.timeoutBlock}`);
        }
        const senderPartyId = partyIdForDigest(channel, h.senderPublicKeyDigest);
        if (
          senderPartyId !== undefined
          && (state.balances[senderPartyId] ?? 0n)
            // R2-CH-1: refund the amount that was locked, never the claimed one.
            !== (channel.balances[senderPartyId] ?? 0n) + prior.amount
        ) {
          errors.push(`HTLC ${h.htlcId} timeout does not refund its sender`);
        }
      }
    } else if (h.status !== 'pending') {
      errors.push(`new HTLC ${h.htlcId} cannot appear already '${h.status}'`);
    }
  }

  for (const prior of channel.pendingHTLCs) {
    if (!seen.has(prior.htlcId)) {
      errors.push(
        prior.status === 'pending'
          ? `pending HTLC ${prior.htlcId} was removed without a terminal transition`
          : `terminal HTLC ${prior.htlcId} was removed from history`,
      );
    }
  }
}

export async function verifyState(
  channel: OmniaChannel,
  state: SignedChannelState,
  opts?: VerifyStateOptions,
): Promise<{ valid: boolean; errors: string[] }> {
  const errors: string[] = [];

  if (state.sequence <= channel.currentSequence) {
    errors.push(`sequence ${state.sequence} not > current ${channel.currentSequence}`);
  } else if (state.sequence - channel.currentSequence > MAX_SEQUENCE_ADVANCE) {
    // R2-CH-3: a peer-chosen jump consumes the channel's remaining sequence
    // range (and the WOTS budget that indexes it) in one message.
    errors.push(
      `sequence ${state.sequence} jumps ${state.sequence - channel.currentSequence} ahead of `
      + `${channel.currentSequence}; at most ${MAX_SEQUENCE_ADVANCE} per update`,
    );
  }

  const balanceSum = Object.values(state.balances).reduce((a, b) => a + b, 0n);
  const htlcSum = state.pendingHTLCs
    .filter(h => h.status === 'pending')
    .reduce((a, h) => a + h.amount, 0n);
  if (balanceSum + htlcSum !== channel.totalValue) {
    errors.push(`balance conservation: ${balanceSum + htlcSum} !== ${channel.totalValue}`);
  }

  validateBalanceShape(channel, state, errors);
  validateHtlcSet(channel, state, errors, opts);

  if (!stateCommitmentV2Matches(channel, state, false)) {
    errors.push('state commitment v2 mismatch');
  }

  // R2-SIGN-6: a registry root the transition claims must be the root the
  // signed state commits, and a root already committed must not vanish.
  const registryRootVerdict = verifyRegistryRootCommitment(
    state.programTransition,
    state.stateVariables,
    channel.latestState?.stateVariables,
  );
  if (!registryRootVerdict.valid) {
    errors.push(`registry root commitment failed: ${registryRootVerdict.error ?? 'invalid'}`);
  }

  const program = resolveChannelProgram({ id: channel.programId, version: channel.programVersion });
  const programTransition = canonicalizeProgramTransition(state.programTransition);
  const programResult = program.validateTransition?.({
    channel,
    previousState: channel.latestState,
    nextState: state,
    transition: programTransition,
  });
  if (programResult && !programResult.valid) {
    errors.push(`program validation failed: ${programResult.error ?? 'invalid transition'}`);
  }

  const closePackageResult = verifyClosePackage(channel, state);
  if (!closePackageResult.valid) {
    errors.push(...closePackageResult.errors);
  }

  for (const party of channel.parties) {
    const sig = state.signatures[party.partyId];
    const indices = state.signingIndices[party.partyId];
    if (!sig || !indices) {
      errors.push(`missing signature/indices for party ${party.partyId}`);
      continue;
    }

    const valid = verifyStateSignature(channel, state, party.partyId, party.publicKeyDigest);
    if (!valid) {
      errors.push(`invalid WOTS signature for party ${party.partyId}`);
    }

    if (channel.latestState) {
      const prevIndices = channel.latestState.signingIndices[party.partyId];
      if (prevIndices) {
        const prevFlat = flatSigningIndex(prevIndices.l1, prevIndices.l2);
        const newFlat = flatSigningIndex(indices.l1, indices.l2);
        if (newFlat <= prevFlat) {
          errors.push(`signing index not monotone for party ${party.partyId}: ${newFlat} <= ${prevFlat}`);
        }
      }
    }
  }

  if (opts?.kissvm) {
    const result = validateChannelStateWithKissvm(
      channel,
      state,
      typeof opts.kissvm === 'boolean' ? undefined : opts.kissvm,
    );
    if (!result.valid) errors.push(`kissvm pre-validation failed: ${result.error ?? 'unknown'}`);
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Validate a one-party state update before this node adds its co-signature.
 *
 * This performs the sequence, conservation, V2 commitment, program-hook,
 * partial close-package, and present-signature checks needed by the co-sign
 * path. It intentionally does not require every channel party to have signed.
 * After co-signing and merging, use `verifyState()` on the completed state.
 */
export interface ValidateStateForCoSignOptions extends VerifyStateOptions {
  /**
   * Require `state.sequence > channel.currentSequence` (the co-signer's view).
   * The initiator attaching a counterparty signature already advanced its own
   * channel to this sequence, so it passes `false` and only stale states are
   * rejected.
   */
  requireSequenceAdvance?: boolean;
}

export function validateStateForCoSign(
  channel: OmniaChannel,
  state: SignedChannelState,
  opts?: ValidateStateForCoSignOptions,
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const requireAdvance = opts?.requireSequenceAdvance ?? true;

  if (requireAdvance) {
    if (state.sequence <= channel.currentSequence) {
      errors.push(`sequence ${state.sequence} not > current ${channel.currentSequence}`);
    } else if (state.sequence - channel.currentSequence > MAX_SEQUENCE_ADVANCE) {
      // R2-CH-3: the co-signer is the party that pays for a peer-chosen jump.
      errors.push(
        `sequence ${state.sequence} jumps ${state.sequence - channel.currentSequence} ahead of `
        + `${channel.currentSequence}; at most ${MAX_SEQUENCE_ADVANCE} per update`,
      );
    }
  } else if (state.sequence < channel.currentSequence) {
    errors.push(`stale sequence ${state.sequence} is behind current ${channel.currentSequence}`);
  }

  const balanceSum = Object.values(state.balances).reduce((a, b) => a + b, 0n);
  const htlcSum = state.pendingHTLCs
    .filter(h => h.status === 'pending')
    .reduce((a, h) => a + h.amount, 0n);
  if (balanceSum + htlcSum !== channel.totalValue) {
    errors.push(`balance conservation: ${balanceSum + htlcSum} !== ${channel.totalValue}`);
  }

  validateBalanceShape(channel, state, errors);
  validateHtlcSet(channel, state, errors, opts);

  if (!stateCommitmentV2Matches(channel, state, false)) {
    errors.push('state commitment v2 mismatch');
  }

  // R2-SIGN-6: the co-signer must reject a claimed registry root that the
  // state does not commit (and a committed root that silently vanishes).
  const registryRootVerdict = verifyRegistryRootCommitment(
    state.programTransition,
    state.stateVariables,
    channel.latestState?.stateVariables,
  );
  if (!registryRootVerdict.valid) {
    errors.push(`registry root commitment failed: ${registryRootVerdict.error ?? 'invalid'}`);
  }

  const program = resolveChannelProgram({ id: channel.programId, version: channel.programVersion });
  const programTransition = canonicalizeProgramTransition(state.programTransition);
  const programResult = program.validateTransition?.({
    channel,
    previousState: channel.latestState,
    nextState: state,
    transition: programTransition,
  });
  if (programResult && !programResult.valid) {
    errors.push(`program validation failed: ${programResult.error ?? 'invalid transition'}`);
  }

  const partialClosePackageResult = verifyPartialClosePackage(channel, state);
  if (!partialClosePackageResult.valid) {
    errors.push(...partialClosePackageResult.errors);
  }

  const signedPartyIds = Object.keys(state.signatures ?? {});
  if (signedPartyIds.length === 0) {
    errors.push('missing state signature for co-sign');
  }
  for (const partyId of signedPartyIds) {
    const party = channel.parties.find(p => p.partyId === partyId);
    if (!party) {
      errors.push(`unknown signing party ${partyId}`);
      continue;
    }
    const indices = state.signingIndices[partyId];
    if (!indices) {
      errors.push(`missing signing indices for party ${partyId}`);
      continue;
    }
    if (!verifyStateSignature(channel, state, partyId, party.publicKeyDigest)) {
      errors.push(`invalid WOTS signature for party ${partyId}`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/** Async wrapper kept for API compatibility. */
export async function verifyStateForCoSign(
  channel: OmniaChannel,
  state: SignedChannelState,
  opts?: ValidateStateForCoSignOptions,
): Promise<{ valid: boolean; errors: string[] }> {
  return validateStateForCoSign(channel, state, opts);
}
