import {
  DefaultEltooPaymentProgram,
  computeOmniaTxDigest,
  minimaOutputCoinIdsForDraft,
  toRawMinima,
  verifyChannelSignature,
  type OmniaChannel,
  type ChannelParticipant,
  type StateValue,
} from '@totemsdk/omnia';
import type { ChannelFactory, FactoryLogEntry, WotsLeaseBundle } from './types.js';
import { enforceConservation } from './factory.js';
import { computeFactoryStateCommitment } from './commitment.js';
import { buildFactoryCheckpoint, type FactoryCheckpoint } from './checkpoint.js';
import { computeFactoryBalanceRoot, FACTORY_BALANCE_PORT_BASE } from './script.js';

// ─── Internal helpers ─────────────────────────────────────────────────────────

function generateChannelId(factoryId: string, partyAId: string, partyBId: string): string {
  const nonce = Array.from(
    globalThis.crypto?.getRandomValues?.(new Uint8Array(8)) ?? new Uint8Array(8),
  ).map(b => b.toString(16).padStart(2, '0')).join('');
  return `vc-${factoryId.slice(0, 8)}-${partyAId}-${partyBId}-${nonce}`;
}

/** Run the WOTS lease cycle for one party and verify the produced signature. */
async function leaseSign(
  factoryId: string,
  commitment: Uint8Array,
  purpose: string,
  partyId: string,
  publicKeyDigest: string,
  bundle: WotsLeaseBundle,
): Promise<void> {
  const reservation = await bundle.leaseProvider.reserveKeyUse({
    treeId:      `omnia-factory-${factoryId}`,
    purpose,
    payloadHash: Buffer.from(commitment).toString('hex'),
  });

  let sig: Uint8Array;
  try {
    sig = await bundle.signer.sign(commitment, reservation.indices);
  } catch (err) {
    await bundle.leaseProvider.burnReservation(reservation.reservationId, 'sign-failed').catch(() => {});
    throw err;
  }

  const verifyFn = bundle.verify ?? verifyChannelSignature;
  if (!verifyFn(sig, commitment, publicKeyDigest)) {
    await bundle.leaseProvider.burnReservation(reservation.reservationId, 'verification-failed').catch(() => {});
    throw new Error(
      `Signature verification failed for party '${partyId}' — aborting virtual channel operation`,
    );
  }

  await bundle.leaseProvider.commitKeyUse(reservation.reservationId, `factory-vc-${factoryId}`);
}

/**
 * Collect N-of-N signatures from all factory participants for a state commitment.
 * Commitment is bound to `newSequence` (the post-commit sequence) for replay resistance.
 */
async function collectNofN(
  factoryId: string,
  commitment: Uint8Array,
  purpose: string,
  participants: Array<{ partyId: string; publicKeyDigest: string }>,
  leaseProviders: Record<string, WotsLeaseBundle>,
): Promise<void> {
  for (const p of participants) {
    if (!leaseProviders[p.partyId]) {
      throw new Error(
        `Missing WotsLeaseBundle for party '${p.partyId}' — all N participants must provide one`,
      );
    }
  }
  for (const p of participants) {
    await leaseSign(factoryId, commitment, purpose, p.partyId, p.publicKeyDigest, leaseProviders[p.partyId]);
  }
}

// ─── openVirtualChannel ───────────────────────────────────────────────────────

/**
 * Open a virtual channel between two factory participants.
 *
 * ALL N factory participants must agree (N-of-N WOTS signature collection)
 * before the virtual channel is committed and allocations deducted. This ensures
 * the shared factory UTXO's off-chain state is consistent and dispute-provable.
 *
 * The commitment is bound to `currentSequence + 1` — the post-commit sequence —
 * preventing replay of the same openVC commitment against a future factory state.
 * For a checkpoint-mode factory (what the host creates) the signed digest is the
 * **checkpoint transaction** that commits the new coin split at that sequence, so
 * the same signatures spend the factory coin; see `VirtualChannelOpenPlan`.
 *
 * The returned `OmniaChannel` has `channelType: 'virtual'` and `factoryRef` set.
 * Its `fundingTxId`/`fundingCoinId` reference the factory's shared UTXO.
 * It is ready for off-chain state updates via `@totemsdk/omnia` primitives
 * (`updateState`, `addHTLC`, `signState`, etc.).
 *
 * @param factory        - Active factory.
 * @param parties        - Tuple `[partyAId, partyBId]` of the two channel parties.
 * @param amounts        - Capacity per party: `Record<partyId, bigint>`.
 * @param leaseProviders - WOTS lease bundles for ALL N factory participants.
 * @param channelId      - Optional explicit channel ID; auto-generated if omitted.
 * @param options        - R2-FAC-9: checkpoint binding (derived from the factory
 *                         record when omitted).
 */
/** Deterministic virtual-channel open plan (RFC-035 B3). */
export interface VirtualChannelOpenPlan {
  vcId: string;
  parties: [string, string];
  amounts: Record<string, bigint>;
  newSequence: number;
  newAllocations: Record<string, bigint>;
  newVcIds: string[];
  /**
   * The digest every participant signs (R2-FAC-9).
   *
   * - checkpoint-bound plan: the **checkpoint transaction digest**, so the same
   *   N-of-N signatures are exactly the MULTISIG witness that spends the factory
   *   coin into the successor carrying each party's claim;
   * - off-chain plan: the factory state commitment, as before.
   */
  commitment: Uint8Array;
  /** R2-FAC-9: how the allocation change is anchored. */
  binding: VirtualChannelBindingMode;
  /** R2-FAC-9: the off-chain state commitment (always computed). */
  stateCommitment: Uint8Array;
  /**
   * R2-FAC-9: the on-chain checkpoint that commits the coin split. Present for
   * checkpoint-mode factories, whose unilateral escape pays only what the coin's
   * state carries.
   */
  checkpoint?: FactoryCheckpoint;
  /**
   * R2-FAC-9: the coin the checkpoint creates — the factory's next funding UTXO.
   * The record must be updated to it once the checkpoint is broadcast (the coin
   * this plan spent is then consumed).
   */
  successorCoinId?: string;
}

/**
 * R2-FAC-9: how an allocation change is anchored on chain.
 *
 * - `checkpoint` — the factory is in checkpoint mode (OMN-058); the change is
 *   only enforceable once the factory coin is replaced by a same-script,
 *   same-value successor at `sequence + 1`. The plan therefore carries the
 *   checkpoint transaction, and the signed commitment is its digest.
 * - `off-chain` — the factory recorded `allocationEnforcement: 'none'` (the
 *   OMN-095 release restriction), so there is no on-chain artifact and the plan
 *   is bound by the N-of-N state commitment alone.
 */
export type VirtualChannelBindingMode = 'checkpoint' | 'off-chain';

/** R2-FAC-9: the factory coin a checkpoint-bound plan consumes. */
export interface FactoryCheckpointBinding {
  fundingAddress: string;
  fundingCoinId: string;
  /** Escape clock of the coin being consumed; defaults to `factory.escapeBlock`. */
  escapeBlock?: bigint | number;
  /** Previous state variables of the spent coin (PREVSTATE continuity). */
  previousStateVariables?: StateValue[];
}

export interface VirtualChannelOpenOptions {
  /**
   * R2-FAC-9: override/extend the checkpoint binding. Omit to derive it from the
   * factory record (`fundingAddress`, `fundingCoinId`, `escapeBlock`), which is
   * what the host normally wants.
   */
  checkpoint?: FactoryCheckpointBinding;
}

/** True when the factory's covenant only accepts checkpointed allocation changes. */
function requiresCheckpointBinding(factory: ChannelFactory): boolean {
  return factory.enforceCheckpoints === true || factory.allocationEnforcement === 'checkpoint';
}

/**
 * R2-FAC-9: the per-party split the factory **coin** commits.
 *
 * `ChannelFactory.allocations` excludes capacity locked in virtual channels, but
 * the coin holds the full value and the escape branch pays its ports directly.
 * The checkpoint therefore commits each party's *claim* — its allocation plus its
 * balance inside every channel still backed by the coin — which conserves
 * `totalValue` by construction.
 */
function claimAllocations(
  allocations: Record<string, bigint>,
  virtualChannels: readonly OmniaChannel[],
): Record<string, bigint> {
  const claims: Record<string, bigint> = { ...allocations };
  for (const channel of virtualChannels) {
    for (const [partyId, amount] of Object.entries(channel.latestState?.balances ?? channel.balances)) {
      claims[partyId] = (claims[partyId] ?? 0n) + amount;
    }
  }
  return claims;
}

/** R2-FAC-9: case-insensitive hex/address equality. */
function sameHexBinding(a: string | undefined, b: string | undefined): boolean {
  return String(a ?? '').replace(/^0x/i, '').toLowerCase() === String(b ?? '').replace(/^0x/i, '').toLowerCase();
}

/**
 * R2-FAC-9: the factory coin a checkpoint binds to. The record normally carries
 * every fact (funding address/coin, escape clock); an explicit binding may
 * override or extend it (e.g. the spent coin's state variables) but never
 * contradict the committed factory.
 */
function resolveCheckpointBinding(
  factory: ChannelFactory,
  action: string,
  binding?: FactoryCheckpointBinding,
): Required<Pick<FactoryCheckpointBinding, 'fundingAddress' | 'fundingCoinId' | 'escapeBlock'>> {
  const fundingAddress = binding?.fundingAddress ?? factory.fundingAddress;
  const fundingCoinId = binding?.fundingCoinId ?? factory.fundingCoinId;
  const escapeBlock = binding?.escapeBlock ?? factory.escapeBlock;
  // A peer-supplied plan carries its binding, so validate it against the local
  // record: a checkpoint at another script or spending another coin would not be
  // this factory's successor, and a changed escape clock is an OMN-207 failure.
  if (binding) {
    if (!sameHexBinding(binding.fundingAddress, factory.fundingAddress)) {
      throw new Error(
        `${action}: checkpoint binding is at ${binding.fundingAddress}, not the factory script ${factory.fundingAddress}`,
      );
    }
    if (factory.fundingCoinId && !sameHexBinding(binding.fundingCoinId, factory.fundingCoinId)) {
      throw new Error(
        `${action}: checkpoint binding spends ${binding.fundingCoinId}, not the factory funding coin ${factory.fundingCoinId}`,
      );
    }
    if (factory.escapeBlock !== undefined && Number(binding.escapeBlock) !== factory.escapeBlock) {
      throw new Error(
        `${action}: checkpoint binding changes the committed escape clock `
        + `(${factory.escapeBlock} → ${String(binding.escapeBlock)})`,
      );
    }
  }
  if (!fundingCoinId) {
    throw new Error(
      `factory ${factory.factoryId} uses checkpoint mode: ${action} changes the committed allocation and must be `
      + 'committed with a factory checkpoint transaction, but the factory names no funding coin. Pass '
      + '{ checkpoint: { fundingAddress, fundingCoinId } } for the coin being consumed.',
    );
  }
  if (escapeBlock === undefined) {
    throw new Error(
      `factory ${factory.factoryId} uses checkpoint mode: ${action} needs the committed escape clock `
      + '(STATE(103)) to build its checkpoint, but the factory record has none. Pass '
      + '{ checkpoint: { fundingAddress, fundingCoinId, escapeBlock } }.',
    );
  }
  return { fundingAddress, fundingCoinId, escapeBlock };
}

function buildBoundCheckpoint(
  factory: ChannelFactory,
  claims: Record<string, bigint>,
  sequence: number,
  action: string,
  binding?: FactoryCheckpointBinding,
): FactoryCheckpoint {
  if (!requiresCheckpointBinding(factory)) {
    throw new Error(`${action}: internal error — checkpoint built for a non-checkpoint factory`);
  }
  const { fundingAddress, fundingCoinId, escapeBlock } = resolveCheckpointBinding(factory, action, binding);
  const checkpoint = buildFactoryCheckpoint({
    participants: factory.participants,
    allocations: claims,
    tokenId: factory.tokenId,
    tokenScale: factory.tokenScale,
    totalValue: factory.totalValue,
    fundingAddress,
    fundingCoinId,
    escapeBlock,
    sequence,
    previousSequence: factory.currentSequence,
    ...(binding?.previousStateVariables
      ? { previousStateVariables: binding.previousStateVariables }
      : {}),
  });
  assertCheckpointCommitsAllocations(factory, checkpoint, claims, sequence, action);
  return checkpoint;
}

/**
 * R2-FAC-9: the checkpoint must commit exactly the coin split the plan implies —
 * same sequence, same raw-atom claim in the ports, same balance root. Anything
 * else means the transaction the participants would broadcast does not carry the
 * state they agreed to.
 */
function assertCheckpointCommitsAllocations(
  factory: ChannelFactory,
  checkpoint: FactoryCheckpoint,
  claims: Record<string, bigint>,
  sequence: number,
  action: string,
): void {
  if (checkpoint.sequence !== BigInt(sequence)) {
    throw new Error(`${action}: checkpoint sequence ${checkpoint.sequence} does not match plan sequence ${sequence}`);
  }
  const expectedRoot = computeFactoryBalanceRoot(claims, factory.tokenScale);
  if (checkpoint.balanceRoot !== expectedRoot) {
    throw new Error(`${action}: checkpoint balance root does not commit the plan allocations`);
  }
  factory.participants.forEach((participant, index) => {
    const entry = checkpoint.stateVariables.find(
      (variable) => variable.port === FACTORY_BALANCE_PORT_BASE + index,
    );
    const expected = toRawMinima(claims[participant.partyId] ?? 0n, factory.tokenScale);
    if (!entry || BigInt(String(entry.value)) !== expected) {
      throw new Error(
        `${action}: checkpoint port ${FACTORY_BALANCE_PORT_BASE + index} does not pay `
        + `'${participant.partyId}' its committed share`,
      );
    }
  });
}

/** R2-FAC-9: the binding to rebuild a peer's plan from (never trust its draft). */
function planBinding(plan: { checkpoint?: FactoryCheckpoint }): VirtualChannelOpenOptions {
  if (!plan.checkpoint) return {};
  const input = plan.checkpoint.draft.inputs[0];
  return {
    checkpoint: {
      fundingAddress: plan.checkpoint.output.address,
      fundingCoinId: input?.coinId ?? '',
      escapeBlock: plan.checkpoint.escapeBlock,
      ...(input?.stateVariables ? { previousStateVariables: input.stateVariables } : {}),
    },
  };
}

/** R2-FAC-9: the coin a checkpoint creates (the factory's next UTXO). */
function checkpointSuccessorCoinId(checkpoint: FactoryCheckpoint): string {
  const coinIds = minimaOutputCoinIdsForDraft(checkpoint.draft);
  const coinId = coinIds[0];
  if (!coinId) throw new Error('checkpoint transaction creates no output coin');
  return coinId;
}

/** A participant's VC-open signature, held until the open is confirmed. */
export interface VirtualChannelOpenSignature {
  partyId: string;
  signature: Uint8Array;
  reservationId: string;
}

/** Validate + build the VC-open plan (no signing). Exported so peers can bind. */
export function buildVirtualChannelOpen(
  factory: ChannelFactory,
  parties: [string, string],
  amounts: Record<string, bigint>,
  channelId?: string,
  options: VirtualChannelOpenOptions = {},
): VirtualChannelOpenPlan {
  if (factory.status !== 'active') {
    throw new Error(`openVirtualChannel requires factory status 'active', got '${factory.status}'`);
  }
  const [partyAId, partyBId] = parties;
  // OMN-127: identical participants would make both allocation deductions write
  // the same key, silently overwriting one side.
  if (!partyAId || !partyBId || partyAId === partyBId) {
    throw new Error('Virtual channel participants must be two distinct party ids');
  }
  const amountA = amounts[partyAId] ?? 0n;
  const amountB = amounts[partyBId] ?? 0n;
  if (amountA < 0n || amountB < 0n) throw new Error('Virtual channel amounts must be non-negative');
  if (amountA + amountB === 0n) throw new Error('Virtual channel must have positive total value');

  const partyAMeta = factory.participants.find(p => p.partyId === partyAId);
  const partyBMeta = factory.participants.find(p => p.partyId === partyBId);
  if (!partyAMeta) throw new Error(`Party '${partyAId}' not found in factory`);
  if (!partyBMeta) throw new Error(`Party '${partyBId}' not found in factory`);

  const allocA = factory.allocations[partyAId] ?? 0n;
  const allocB = factory.allocations[partyBId] ?? 0n;
  if (allocA < amountA) throw new Error(`Party '${partyAId}' has insufficient allocation: ${allocA} < ${amountA}`);
  if (allocB < amountB) throw new Error(`Party '${partyBId}' has insufficient allocation: ${allocB} < ${amountB}`);

  const vcId = channelId ?? generateChannelId(factory.factoryId, partyAId, partyBId);
  const newSequence = factory.currentSequence + 1;
  const newAllocations: Record<string, bigint> = {
    ...factory.allocations,
    [partyAId]: allocA - amountA,
    [partyBId]: allocB - amountB,
  };
  const newVcIds = [...factory.virtualChannels.map(vc => vc.channelId), vcId];
  const stateCommitment = computeFactoryStateCommitment(factory.factoryId, newSequence, newAllocations, newVcIds);

  // R2-FAC-9: a checkpoint-mode factory's allocation change is only enforceable
  // through a successor coin, so the plan carries that transaction and signs its
  // digest. Off-chain factories keep the state-commitment domain.
  const checkpoint = requiresCheckpointBinding(factory)
    ? buildBoundCheckpoint(
        factory,
        claimAllocations(newAllocations, [
          ...factory.virtualChannels,
          { balances: { [partyAId]: amountA, [partyBId]: amountB }, latestState: null } as OmniaChannel,
        ]),
        newSequence,
        'virtual-channel open',
        options.checkpoint,
      )
    : undefined;
  const commitment = checkpoint ? computeOmniaTxDigest(checkpoint.draft) : stateCommitment;

  return {
    vcId,
    parties,
    amounts: { [partyAId]: amountA, [partyBId]: amountB },
    newSequence,
    newAllocations,
    newVcIds,
    commitment,
    binding: checkpoint ? 'checkpoint' : 'off-chain',
    stateCommitment,
    ...(checkpoint
      ? { checkpoint, successorCoinId: checkpointSuccessorCoinId(checkpoint) }
      : {}),
  };
}

/**
 * Produce this party's VC-open signature WITHOUT committing the lease
 * (RFC-035 B3). The caller commits on `VC_FINALIZED` or burns on expiry.
 */
export async function signVirtualChannelOpen(
  factory: ChannelFactory,
  plan: VirtualChannelOpenPlan,
  bundle: WotsLeaseBundle,
): Promise<VirtualChannelOpenSignature> {
  const participant = factory.participants.find(
    p => p.publicKeyDigest === bundle.signer.publicKeyDigest,
  );
  if (!participant) {
    throw new Error('signer.publicKeyDigest does not match any registered factory participant');
  }
  const reservation = await bundle.leaseProvider.reserveKeyUse({
    treeId:      `omnia-factory-${factory.factoryId}`,
    purpose:     'factory-vc-open',
    payloadHash: Buffer.from(plan.commitment).toString('hex'),
  });
  let sig: Uint8Array;
  try {
    sig = await bundle.signer.sign(plan.commitment, reservation.indices);
  } catch (err) {
    await bundle.leaseProvider.burnReservation(reservation.reservationId, 'sign-failed').catch(() => {});
    throw err;
  }
  const verifyFn = bundle.verify ?? verifyChannelSignature;
  if (!verifyFn(sig, plan.commitment, participant.publicKeyDigest)) {
    await bundle.leaseProvider.burnReservation(reservation.reservationId, 'verification-failed').catch(() => {});
    throw new Error(`Virtual-channel signature verification failed for party '${participant.partyId}'`);
  }
  return { partyId: participant.partyId, signature: sig, reservationId: reservation.reservationId };
}

export function verifyVirtualChannelOpenSignature(
  factory: ChannelFactory,
  commitment: Uint8Array,
  partyId: string,
  signature: Uint8Array,
  verify?: (sig: Uint8Array, digest: Uint8Array, pkd: string) => boolean,
): boolean {
  const participant = factory.participants.find(p => p.partyId === partyId);
  if (!participant) return false;
  const verifyFn = verify ?? verifyChannelSignature;
  try {
    return verifyFn(signature, commitment, participant.publicKeyDigest);
  } catch {
    return false;
  }
}

/**
 * OMN-171: a plan is only valid against the factory it was built from. A peer
 * that replays an accepted plan (or ships one built from an older base) must
 * not roll the factory back to that snapshot.
 */
function assertPlanMatchesFactory(
  label: string,
  factory: ChannelFactory,
  plan: { newSequence: number; commitment: Uint8Array },
  rebuilt: { newSequence: number; commitment: Uint8Array },
): void {
  if (plan.newSequence !== factory.currentSequence + 1
    || rebuilt.newSequence !== plan.newSequence
    || Buffer.from(rebuilt.commitment).toString('hex') !== Buffer.from(plan.commitment).toString('hex')) {
    throw new Error(
      `${label} plan does not match the current factory state `
      + `(plan sequence ${plan.newSequence}, factory sequence ${factory.currentSequence}); rebuild the plan`,
    );
  }
}

/**
 * Assemble N-of-N VC-open signatures into the updated factory + virtual channel.
 *
 * R2-FAC-9: for a checkpoint-mode factory the plan carries the checkpoint that
 * commits the new allocation, and `commitment` is that transaction's digest — so
 * the returned `checkpoint` can be broadcast with the same signatures as its
 * MULTISIG witness. A plan whose checkpoint does not rebuild from the current
 * factory is refused by the commitment comparison.
 */
export function assembleVirtualChannelOpen(
  factory: ChannelFactory,
  plan: VirtualChannelOpenPlan,
  signatures: Record<string, VirtualChannelOpenSignature>,
  verify?: (sig: Uint8Array, digest: Uint8Array, pkd: string) => boolean,
): { factory: ChannelFactory; channel: OmniaChannel; checkpoint?: FactoryCheckpoint; successorCoinId?: string } {
  // OMN-171: rebuild from the *current* factory and apply only the rebuilt
  // plan. Nothing peer-supplied (allocations, VC ids, sequence) is stored.
  const current = buildVirtualChannelOpen(
    factory,
    plan.parties,
    plan.amounts,
    plan.vcId,
    planBinding(plan),
  );
  assertPlanMatchesFactory('virtual-channel open', factory, plan, current);

  for (const p of factory.participants) {
    const s = signatures[p.partyId];
    if (!s) throw new Error(`Missing virtual-channel signature for party '${p.partyId}' — open requires all N`);
    if (!verifyVirtualChannelOpenSignature(factory, current.commitment, p.partyId, s.signature, verify)) {
      throw new Error(`Virtual-channel signature verification failed for party '${p.partyId}'`);
    }
  }

  const [partyAId, partyBId] = current.parties;
  const partyAMeta = factory.participants.find(p => p.partyId === partyAId)!;
  const partyBMeta = factory.participants.find(p => p.partyId === partyBId)!;
  const now = Date.now();

  const partyA: ChannelParticipant = {
    partyId:           partyAId,
    publicKeyDigest:   partyAMeta.publicKeyDigest,
    addressIndex:      partyAMeta.addressIndex,
    settlementAddress: partyAMeta.settlementAddress,
    transportPubkey:   partyAMeta.transportPubkey,
  };
  const partyB: ChannelParticipant = {
    partyId:           partyBId,
    publicKeyDigest:   partyBMeta.publicKeyDigest,
    addressIndex:      partyBMeta.addressIndex,
    settlementAddress: partyBMeta.settlementAddress,
    transportPubkey:   partyBMeta.transportPubkey,
  };

  const channel: OmniaChannel = {
    channelId:       current.vcId,
    fundingTxId:     factory.fundingTxId ?? '',
    fundingCoinId:   factory.fundingCoinId ?? '',
    fundingScript:   factory.fundingScript,
    programId:       DefaultEltooPaymentProgram.id,
    programVersion:  DefaultEltooPaymentProgram.version,
    fundingAddress:  factory.fundingAddress,
    tokenId:         factory.tokenId,
    tokenScale:      factory.tokenScale,
    totalValue:      current.amounts[partyAId] + current.amounts[partyBId],
    parties:         [partyA, partyB],
    balances:        { [partyAId]: current.amounts[partyAId], [partyBId]: current.amounts[partyBId] },
    pendingHTLCs:    [],
    currentSequence: 0,
    latestState:     null,
    stateLog:        [],
    status:          'active',
    channelType:     'virtual',
    factoryRef:      factory.factoryId,
    createdAt:       now,
    updatedAt:       now,
  };

  const logEntry: FactoryLogEntry = {
    sequence:          current.newSequence,
    timestamp:         now,
    event:             'virtual_open',
    allocations:       current.newAllocations,
    virtualChannelIds: current.newVcIds,
  };

  const updated: ChannelFactory = {
    ...factory,
    allocations:     current.newAllocations,
    virtualChannels: [...factory.virtualChannels, channel],
    currentSequence: current.newSequence,
    stateLog:        [...factory.stateLog, logEntry],
  };

  enforceConservation(updated);
  return {
    factory: updated,
    channel,
    ...(current.checkpoint
      ? { checkpoint: current.checkpoint, successorCoinId: current.successorCoinId }
      : {}),
  };
}

export async function openVirtualChannel(
  factory: ChannelFactory,
  parties: [string, string],
  amounts: Record<string, bigint>,
  leaseProviders: Record<string, WotsLeaseBundle>,
  channelId?: string,
  options: VirtualChannelOpenOptions = {},
): Promise<{ factory: ChannelFactory; channel: OmniaChannel; checkpoint?: FactoryCheckpoint; successorCoinId?: string }> {
  for (const p of factory.participants) {
    if (!leaseProviders[p.partyId]) {
      throw new Error(`Missing WotsLeaseBundle for party '${p.partyId}' — openVirtualChannel requires all N`);
    }
  }

  const plan = buildVirtualChannelOpen(factory, parties, amounts, channelId, options);
  const signatures: Record<string, VirtualChannelOpenSignature> = {};
  for (const p of factory.participants) {
    const sig = await signVirtualChannelOpen(factory, plan, leaseProviders[p.partyId]);
    await leaseProviders[p.partyId].leaseProvider.commitKeyUse(
      sig.reservationId,
      `factory-vc-open-${factory.factoryId}`,
    );
    signatures[p.partyId] = sig;
  }

  return assembleVirtualChannelOpen(factory, plan, signatures, (sig, digest, pkd) => {
    const participant = factory.participants.find(p => p.publicKeyDigest === pkd);
    const bundle = participant ? leaseProviders[participant.partyId] : undefined;
    return (bundle?.verify ?? verifyChannelSignature)(sig, digest, pkd);
  });
}

// ─── closeVirtualChannel ─────────────────────────────────────────────────────

/** Deterministic VC-close plan (no signing). Exported for peer co-signing. */
export interface VirtualChannelClosePlan {
  vcId: string;
  finalAllocations: Record<string, bigint>;
  newSequence: number;
  newAllocations: Record<string, bigint>;
  newVcIds: string[];
  /** R2-FAC-9: checkpoint digest when bound, else the state commitment. */
  commitment: Uint8Array;
  /** R2-FAC-9: how the allocation change is anchored. */
  binding: VirtualChannelBindingMode;
  /** R2-FAC-9: the off-chain state commitment (always computed). */
  stateCommitment: Uint8Array;
  /** R2-FAC-9: the checkpoint that commits the post-close allocation. */
  checkpoint?: FactoryCheckpoint;
  /** R2-FAC-9: the coin the checkpoint creates (the factory's next UTXO). */
  successorCoinId?: string;
}

export function buildVirtualChannelClose(
  factory: ChannelFactory,
  channel: OmniaChannel,
  options: VirtualChannelOpenOptions = {},
): VirtualChannelClosePlan {
  const existing = factory.virtualChannels.find(c => c.channelId === channel.channelId);
  if (!existing) throw new Error(`Virtual channel '${channel.channelId}' not found in factory`);
  // R2-FAC-9: the mode is the decisive fact, so report it before anything about
  // the channel body — including when the record cannot be checkpoint-bound.
  if (requiresCheckpointBinding(factory)) {
    resolveCheckpointBinding(factory, 'virtual-channel close', options.checkpoint);
  }

  const finalAllocations: Record<string, bigint> =
    channel.latestState?.balances ?? { ...channel.balances };
  const finalSum = Object.values(finalAllocations).reduce((a, b) => a + b, 0n);
  if (finalSum !== channel.totalValue) {
    throw new Error(
      `Final balance sum (${finalSum}) !== channel totalValue (${channel.totalValue})`,
    );
  }

  const newSequence = factory.currentSequence + 1;
  const newAllocations: Record<string, bigint> = { ...factory.allocations };
  for (const [partyId, amount] of Object.entries(finalAllocations)) {
    newAllocations[partyId] = (newAllocations[partyId] ?? 0n) + amount;
  }
  const newVcIds = factory.virtualChannels
    .filter(c => c.channelId !== channel.channelId)
    .map(c => c.channelId);
  const stateCommitment = computeFactoryStateCommitment(
    factory.factoryId,
    newSequence,
    newAllocations,
    newVcIds,
  );
  // R2-FAC-9: the mirror of the open path — closing returns capacity to the
  // allocation, so a checkpoint-mode factory must anchor the new split too. The
  // closed channel is gone, so its balances are already in `newAllocations`.
  const checkpoint = requiresCheckpointBinding(factory)
    ? buildBoundCheckpoint(
        factory,
        claimAllocations(
          newAllocations,
          factory.virtualChannels.filter(c => c.channelId !== channel.channelId),
        ),
        newSequence,
        'virtual-channel close',
        options.checkpoint,
      )
    : undefined;

  return {
    vcId: channel.channelId,
    finalAllocations,
    newSequence,
    newAllocations,
    newVcIds,
    commitment: checkpoint ? computeOmniaTxDigest(checkpoint.draft) : stateCommitment,
    binding: checkpoint ? 'checkpoint' : 'off-chain',
    stateCommitment,
    ...(checkpoint
      ? { checkpoint, successorCoinId: checkpointSuccessorCoinId(checkpoint) }
      : {}),
  };
}

/** Produce this party's VC-close signature without committing the lease. */
export async function signVirtualChannelClose(
  factory: ChannelFactory,
  plan: VirtualChannelClosePlan,
  bundle: WotsLeaseBundle,
): Promise<VirtualChannelOpenSignature> {
  const participant = factory.participants.find(
    p => p.publicKeyDigest === bundle.signer.publicKeyDigest,
  );
  if (!participant) {
    throw new Error('signer.publicKeyDigest does not match any registered factory participant');
  }
  const reservation = await bundle.leaseProvider.reserveKeyUse({
    treeId: `omnia-factory-${factory.factoryId}`,
    purpose: 'factory-vc-close',
    payloadHash: Buffer.from(plan.commitment).toString('hex'),
  });
  let sig: Uint8Array;
  try {
    sig = await bundle.signer.sign(plan.commitment, reservation.indices);
  } catch (err) {
    await bundle.leaseProvider.burnReservation(reservation.reservationId, 'sign-failed').catch(() => {});
    throw err;
  }
  const verifyFn = bundle.verify ?? verifyChannelSignature;
  if (!verifyFn(sig, plan.commitment, participant.publicKeyDigest)) {
    await bundle.leaseProvider.burnReservation(reservation.reservationId, 'verification-failed').catch(() => {});
    throw new Error(`Virtual-channel close signature verification failed for party '${participant.partyId}'`);
  }
  return { partyId: participant.partyId, signature: sig, reservationId: reservation.reservationId };
}

/** Assemble N-of-N VC-close signatures into the updated factory. */
export function assembleVirtualChannelClose(
  factory: ChannelFactory,
  plan: VirtualChannelClosePlan,
  signatures: Record<string, VirtualChannelOpenSignature>,
  verify?: (sig: Uint8Array, digest: Uint8Array, pkd: string) => boolean,
): ChannelFactory {
  // OMN-171: rebuild the close from the *current* factory (and the channel it
  // still holds) so a stale or replayed plan cannot regress the sequence or
  // reopen a closed channel at its old split.
  const existing = factory.virtualChannels.find(c => c.channelId === plan.vcId);
  if (!existing) throw new Error(`Virtual channel '${plan.vcId}' not found in factory`);
  const current = buildVirtualChannelClose(factory, {
    ...existing,
    balances: { ...plan.finalAllocations },
    latestState: { balances: { ...plan.finalAllocations } } as OmniaChannel['latestState'],
  }, planBinding(plan));
  assertPlanMatchesFactory('virtual-channel close', factory, plan, current);

  for (const p of factory.participants) {
    const s = signatures[p.partyId];
    if (!s) throw new Error(`Missing virtual-channel close signature for party '${p.partyId}' — close requires all N`);
    if (!verifyVirtualChannelOpenSignature(factory, current.commitment, p.partyId, s.signature, verify)) {
      throw new Error(`Virtual-channel close signature verification failed for party '${p.partyId}'`);
    }
  }

  const logEntry: FactoryLogEntry = {
    sequence: current.newSequence,
    timestamp: Date.now(),
    event: 'virtual_close',
    allocations: current.newAllocations,
    virtualChannelIds: current.newVcIds,
  };

  const updated: ChannelFactory = {
    ...factory,
    allocations: current.newAllocations,
    virtualChannels: factory.virtualChannels.filter(c => c.channelId !== current.vcId),
    currentSequence: current.newSequence,
    stateLog: [...factory.stateLog, logEntry],
  };

  enforceConservation(updated);
  return updated;
}

/**
 * Close a virtual channel and return its final balances to factory allocations.
 *
 * ALL N factory participants must agree (N-of-N WOTS signature collection).
 * The commitment is bound to `currentSequence + 1`.
 *
 * Final balances are taken from `channel.latestState.balances` (the last agreed
 * off-chain state from `@totemsdk/omnia`'s state machine) or fall back to
 * `channel.balances` (the initial opening split) if no state updates have occurred.
 *
 * No on-chain TX is needed: the factory's shared UTXO remains intact.
 *
 * @param factory        - Active factory.
 * @param channel        - The virtual `OmniaChannel` to close (with `latestState` set if updated).
 * @param leaseProviders - WOTS lease bundles for ALL N factory participants.
 */
export async function closeVirtualChannel(
  factory: ChannelFactory,
  channel: OmniaChannel,
  leaseProviders: Record<string, WotsLeaseBundle>,
): Promise<ChannelFactory> {
  const existing = factory.virtualChannels.find(c => c.channelId === channel.channelId);
  if (!existing) throw new Error(`Virtual channel '${channel.channelId}' not found in factory`);

  // R2-FAC-9: this helper returns only the factory record, so it cannot hand
  // back the checkpoint transaction a checkpoint-mode close must broadcast.
  // Completing the close here would leave the successor allocation unanchored
  // (the escape branch would pay the pre-close split). Use the plan path.
  if (requiresCheckpointBinding(factory)) {
    throw new Error(
      `factory ${factory.factoryId} uses checkpoint mode: closing a virtual channel must be committed with a factory `
      + 'checkpoint transaction. Use buildVirtualChannelClose + signVirtualChannelClose + assembleVirtualChannelClose, '
      + 'then broadcast plan.checkpoint.',
    );
  }

  // Use latest agreed state's balances; fall back to initial balances.
  const finalAllocations: Record<string, bigint> =
    channel.latestState?.balances ?? { ...channel.balances };

  const finalSum = Object.values(finalAllocations).reduce((a, b) => a + b, 0n);
  if (finalSum !== channel.totalValue) {
    throw new Error(
      `Final balance sum (${finalSum}) !== channel totalValue (${channel.totalValue})`,
    );
  }

  const newSequence = factory.currentSequence + 1;

  const newAllocations: Record<string, bigint> = { ...factory.allocations };
  for (const [partyId, amount] of Object.entries(finalAllocations)) {
    newAllocations[partyId] = (newAllocations[partyId] ?? 0n) + amount;
  }

  const remainingVcIds = factory.virtualChannels
    .filter(c => c.channelId !== channel.channelId)
    .map(c => c.channelId);

  const commitment = computeFactoryStateCommitment(
    factory.factoryId,
    newSequence,
    newAllocations,
    remainingVcIds,
  );

  await collectNofN(
    factory.factoryId,
    commitment,
    'factory-vc-close',
    factory.participants,
    leaseProviders,
  );

  const logEntry: FactoryLogEntry = {
    sequence:          newSequence,
    timestamp:         Date.now(),
    event:             'virtual_close',
    allocations:       newAllocations,
    virtualChannelIds: remainingVcIds,
  };

  const updated: ChannelFactory = {
    ...factory,
    allocations:     newAllocations,
    virtualChannels: factory.virtualChannels.filter(c => c.channelId !== channel.channelId),
    currentSequence: newSequence,
    stateLog:        [...factory.stateLog, logEntry],
  };

  enforceConservation(updated);
  return updated;
}
