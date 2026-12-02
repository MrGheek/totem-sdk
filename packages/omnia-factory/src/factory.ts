import { sha3_256 } from '@totemsdk/core/wasm';
import { concatBytes } from '@totemsdk/core/wasm';
import { amountToAtoms, buildScriptProof, computeScriptAddress, coinAmountAtoms, confirmationDepth } from '@totemsdk/core';
import {
  buildFundingTx,
  omniaDraftToMinimaBytes,
  computeOmniaTxDigest,
  minimaOutputCoinIdsForDraft,
  serializeOmniaWitness,
  toRawMinima,
  verifyChannelSignature,
} from '@totemsdk/omnia';
import { mineTxPoW, resolveTxPowTarget, serializeTxBody } from '@totemsdk/txpow';
import type { ChainStateProvider, ChainTransaction } from '@totemsdk/chain-provider';
import type {
  ChannelFactory,
  FactoryParticipant,
  FactoryFundingMaterial,
  WotsLeaseBundle,
  FactoryLogEntry,
} from './types.js';
import {
  buildAndHashFactoryScript,
  computeFactoryBalanceRoot,
  computeFactoryPartyRoot,
  factoryPayoutAddress,
  factoryBalanceRootStateVariable,
  factoryBalanceStateVariables,
  factoryEscapeStateVariable,
  factoryPartyRootStateVariable,
  FACTORY_BALANCE_PORT_BASE,
  FACTORY_BALANCE_ROOT_PORT,
  FACTORY_ESCAPE_DELAY_BLOCKS,
  FACTORY_ESCAPE_PORT,
  FACTORY_PARTY_ROOT_PORT,
} from './script.js';
import { computeFactoryStateCommitment } from './commitment.js';
// R2-FAC-4: the OMN-142 guard is applied on the factory write path, not only
// inside the durable store — see `factory-write-guard.ts`.
import { persistFactoryTransition, type FactoryTransitionStore } from './factory-write-guard.js';

// ─── Balance conservation ────────────────────────────────────────────────────

/**
 * Enforce the factory's balance conservation invariant:
 *   sum(allocations) + sum(virtualChannel.totalValue) === totalValue
 *
 * Throws on violation. Called after every committed state transition.
 */
export function enforceConservation(factory: ChannelFactory): void {
  const allocSum = Object.values(factory.allocations).reduce((a, b) => a + b, 0n);
  const vcSum = factory.virtualChannels.reduce((acc, vc) => acc + vc.totalValue, 0n);
  if (allocSum + vcSum !== factory.totalValue) {
    throw new Error(
      `Balance conservation violated: allocations(${allocSum}) + virtualChannels(${vcSum}) ` +
      `!== totalValue(${factory.totalValue})`,
    );
  }
}

// ─── Internal signing helpers ─────────────────────────────────────────────────

/**
 * Execute the full WOTS lease cycle for one party (reserve → sign → verify → commit).
 *
 * Verification uses the optional `bundle.verify` override first; falls back to
 * `verifyChannelSignature` from `@totemsdk/omnia` (RFC-037: the wallet's unified
 * WOTS scheme). If verification fails, the reservation is burned and an error is thrown.
 */
async function leaseSign(
  factoryId: string,
  commitment: Uint8Array,
  purpose: string,
  participant: FactoryParticipant,
  bundle: WotsLeaseBundle,
): Promise<Uint8Array> {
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

  // Verify the signature against the REGISTERED participant public key digest —
  // not self-reported from the signer, ensuring the signer matches the factory record.
  const verifyFn = bundle.verify ?? verifyChannelSignature;
  if (!verifyFn(sig, commitment, participant.publicKeyDigest)) {
    await bundle.leaseProvider.burnReservation(reservation.reservationId, 'verification-failed').catch(() => {});
    throw new Error(
      `Signature verification failed for party '${participant.partyId}' — refusing to commit`,
    );
  }

  await bundle.leaseProvider.commitKeyUse(reservation.reservationId, `factory-${factoryId}`);
  return sig;
}

/**
 * Collect N-of-N signatures for a given commitment from ALL factory participants.
 * Throws if any participant's bundle is missing or if any signature fails verification.
 */
async function collectNofN(
  factoryId: string,
  commitment: Uint8Array,
  purpose: string,
  participants: FactoryParticipant[],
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
    await leaseSign(factoryId, commitment, purpose, p, leaseProviders[p.partyId]);
  }
}

// ─── Factory ID ───────────────────────────────────────────────────────────────

function generateFactoryId(participants: FactoryParticipant[], tokenId: string, tokenScale: number): string {
  const sorted = [...participants].sort((a, b) => a.partyId.localeCompare(b.partyId));
  const nonce = Array.from(
    globalThis.crypto?.getRandomValues?.(new Uint8Array(8)) ?? new Uint8Array(8),
  ).map(b => b.toString(16).padStart(2, '0')).join('');
  const input = JSON.stringify({
    participants: sorted.map(p => ({ partyId: p.partyId, pkd: p.publicKeyDigest })),
    tokenId,
    tokenScale,
    nonce,
  });
  return Buffer.from(sha3_256(new TextEncoder().encode(input))).toString('hex');
}

// ─── createFactory ────────────────────────────────────────────────────────────

/**
 * Create a factory proposal (proposer step).
 *
 * The calling party (`signer.publicKeyDigest` matches one of `participants`)
 * signs the factory opening commitment via `leaseProvider`, performing the full
 * WOTS reserve → sign → verify → commit cycle.
 *
 * When ALL participants supply `fundingCoinId` and `chainProvider` is given,
 * the N-input → 1-output funding TX is built (via `@totemsdk/omnia`'s
 * `buildFundingTx`), mined (via `@totemsdk/txpow`'s `mineTxPoW`), and broadcast.
 * The TX draft digest is used as the factory opening commitment so that all
 * parties are co-signing the EXACT on-chain TX structure.
 *
 * Without `fundingCoinId`s or `chainProvider`, the factory is in-memory only
 * (useful for testing and off-chain simulation); the commitment falls back to
 * the factory state commitment hash.
 *
 * The returned factory is in `'opening'` status.  Every other participant must
 * call `acceptFactory(factory, leaseProvider, signer)` before the factory
 * transitions to `'active'`.
 *
 * @param participants  - All N factory participants with their contribution amounts.
 * @param tokenId       - Token ID (e.g. `'0x00'` for native Minima).
 * @param leaseProvider - WOTS lease provider for the proposer's key slot.
 * @param signer        - Proposer's channel signer (`signer.publicKeyDigest` must match
 *                        one of the registered participants).
 * @param chainProvider - Optional: build + mine + broadcast the factory funding TX.
 * @param tokenScale    - Token scale exponent (Minima `Token.mTokenScale`). Native Minima
 *                        is 0; coloured coins use `tokenAmount = minimaRawAmount × 10^scale`.
 *                        Defaults to 0.
 */
export async function createFactory(
  participants: FactoryParticipant[],
  tokenId: string,
  bundle: WotsLeaseBundle,
  chainProvider?: ChainStateProvider,
  tokenScale: number = 0,
  funding?: FactoryFundingMaterial[],
  scriptOptions: Parameters<typeof buildAndHashFactoryScript>[1] = { settlement: 'full-distribution', enforceCheckpoints: true },
): Promise<ChannelFactory> {
  // One plan, one factory ID: build the opening once and reuse it for the
  // proposal, the local record and the funding transaction. Rebuilding here
  // would generate a different ID (the ID includes a random nonce) and the
  // peer would accept a factory this host never stored.
  const plan = await buildFactoryOpening(participants, tokenId, tokenScale, chainProvider, funding, scriptOptions);
  return createFactoryFromPlan(plan, bundle, chainProvider);
}

function findProposer(factory: ChannelFactory, bundle: WotsLeaseBundle): FactoryParticipant {
  const proposer = factory.participants.find(p => p.publicKeyDigest === bundle.signer.publicKeyDigest);
  if (!proposer) {
    throw new Error('signer.publicKeyDigest does not match any registered factory participant');
  }
  return proposer;
}

/**
 * Sign the opening commitment for a plan and record the proposer's signature.
 * Nothing is broadcast and no funding signature is requested, so callers can
 * propose the factory to the peer first (CAN-020 ordering).
 */
export async function proposeFactoryOpening(
  plan: FactoryOpeningPlan,
  bundle: WotsLeaseBundle,
): Promise<ChannelFactory> {
  const proposer = findProposer(plan.factory, bundle);
  if (!plan.factory.pendingCommitment) {
    throw new Error('Factory plan has no pending commitment');
  }
  const commitment = Buffer.from(plan.factory.pendingCommitment.replace(/^0x/i, ''), 'hex');
  const sig = await leaseSign(plan.factory.factoryId, commitment, 'factory-open', proposer, bundle);
  return {
    ...plan.factory,
    pendingSignatures: { [proposer.partyId]: sig },
  };
}

/**
 * Finish a plan: collect the funding-witness signatures from the plan's
 * funding materials (or use the supplied ones), broadcast the funding
 * transaction when the plan is on-chain, and commit the opening once every
 * participant has signed.
 */
export async function createFactoryFromPlan(
  plan: FactoryOpeningPlan,
  bundle: WotsLeaseBundle,
  chainProvider?: ChainStateProvider,
): Promise<ChannelFactory> {
  let factory = await proposeFactoryOpening(plan, bundle);

  if (plan.onChain) {
    if (!chainProvider || !plan.fundingTxBytes || !plan.fundingDigest) {
      throw new Error('Factory funding requires a chain provider and a complete funding plan');
    }
    const materials = new Map((plan.fundingMaterials ?? []).map(m => [m.partyId, m]));
    const fundingSignatures: Record<string, Uint8Array> = {};
    for (const participant of factory.participants) {
      const material = materials.get(participant.partyId);
      if (!material) throw new Error(`Missing funding material for factory party '${participant.partyId}'`);
      if (material.signature) {
        fundingSignatures[participant.partyId] = material.signature;
      } else if (material.signer) {
        fundingSignatures[participant.partyId] = Uint8Array.from(await material.signer(plan.fundingDigest));
      } else {
        throw new Error(`Missing signature or signer for factory party '${participant.partyId}'`);
      }
    }
    factory = await finalizeFactoryOpening(
      plan,
      { fundingSignatures, openingSignatures: factory.pendingSignatures },
      chainProvider,
    );
  }

  // If proposer is the only participant (edge case), activate immediately —
  // but only for an off-chain plan. R2-FAC-3: an on-chain plan is activated
  // exclusively by the funding-evidence gate in `finalizeFactoryOpening`; if that
  // gate left it `opening`, it must stay there rather than being committed here.
  if (factory.participants.length === 1) {
    return plan.onChain ? factory : commitOpening(factory, { kind: 'in-memory' });
  }

  return factory;
}

/** A factory opening built without any signatures or broadcast. */
export interface FactoryOpeningPlan {
  factory: ChannelFactory;
  fundingTxBytes?: Uint8Array;
  fundingDigest?: Uint8Array;
  fundingCoinId?: string;
  fundingMaterials?: FactoryFundingMaterial[];
  /** State variables seeded into the funding output (OMN-060 roots included). */
  fundingStateVariables?: Array<{ port: number; value: string | bigint; type: string }>;
  onChain: boolean;
}

export interface FinalizeFactoryOpeningOptions {
  /** Funding-witness signatures for every participant (on-chain only). */
  fundingSignatures?: Record<string, Uint8Array>;
  /** Factory opening signatures to record on the proposal. */
  openingSignatures: Record<string, Uint8Array>;
  /**
   * OMN-063: confirmations required before an on-chain factory becomes active.
   * Default 1. A factory whose funding cannot be observed at depth stays
   * `opening` instead of being advertised as operational.
   */
  minConfirmations?: number;
}

/**
 * Build a factory and (when every participant supplies a funding coin) its
 * deterministic funding draft, without signing or broadcasting.
 */
export async function buildFactoryOpening(
  participants: FactoryParticipant[],
  tokenId: string,
  tokenScale: number,
  chainProvider?: ChainStateProvider,
  funding?: FactoryFundingMaterial[],
  /**
   * OMN-058: `enforceCheckpoints` uses the checkpoint-mode covenant, so every
   * allocation change must consume and recreate the factory coin (RFC-079 §4).
   */
  scriptOptions: Parameters<typeof buildAndHashFactoryScript>[1] = { settlement: 'full-distribution', enforceCheckpoints: true },
): Promise<FactoryOpeningPlan> {
  if (participants.length < 2) {
    throw new Error(`Factory requires at least 2 participants, got ${participants.length}`);
  }
  // OMN-095: without checkpoint enforcement a unilateral exit pays the funding
  // split, so the latest off-chain allocation is unenforceable. Refuse to build
  // that silently; it is allowed only as an explicit, acknowledged mode.
  if (scriptOptions.enforceCheckpoints !== true && scriptOptions.allowUnenforceableAllocations !== true) {
    throw new Error(
      'refusing to build a factory whose allocations are not checkpoint-enforced: '
      + 'a unilateral exit would pay the funding split, not the latest allocation. '
      + 'Pass { allowUnenforceableAllocations: true } only for a factory that will never rely on unilateral exits.',
    );
  }
  const totalValue = participants.reduce((sum, p) => sum + p.contributionAmount, 0n);
  const allocations: Record<string, bigint> = {};
  for (const p of participants) allocations[p.partyId] = p.contributionAmount;
  const { script, address } = buildAndHashFactoryScript(participants, scriptOptions);
  const factoryId = generateFactoryId(participants, tokenId, tokenScale);

  let fundingTxBytes: Uint8Array | undefined;
  let fundingDigest: Uint8Array | undefined;
  let fundingCoinId: string | undefined;
  let pendingCommitment: Uint8Array;
  let seededStateVariables: FactoryOpeningPlan['fundingStateVariables'];
  /** Recorded so a later cooperative close can reproduce `STATE(103)`. */
  let factoryEscapeBlock: number | undefined;

  const allHaveCoinId = participants.every(p => p.fundingCoinId);
  if (allHaveCoinId && chainProvider) {
    const materialByParty = new Map((funding ?? []).map(m => [m.partyId, m]));
    const inputAddresses = participants.map(p => {
      const m = materialByParty.get(p.partyId);
      return m?.coinAddress ?? (m?.script ? computeScriptAddress(m.script) : '');
    });
    if (inputAddresses.some(a => !a)) {
      throw new Error(
        'Factory opening on-chain requires funding material (coinAddress or script) for every participant',
      );
    }
    const tip = await chainProvider.getTip();
    const escapeBlock = tip.block + FACTORY_ESCAPE_DELAY_BLOCKS;
    factoryEscapeBlock = escapeBlock;
    const fundingStateVariables = [
      // R2-FAC-5: raw atoms, because the covenant compares these ports with the
      // coin's raw value.
      ...factoryBalanceStateVariables(participants, tokenScale),
      factoryEscapeStateVariable(escapeBlock),
      // OMN-058: the checkpoint sequence starts at zero on the funding coin.
      { port: 104, value: 0n, type: 'number' as const },
      // OMN-060: the covenant asserts SAMESTATE over these roots, so they must
      // exist in the funding output or the assertion is vacuous.
      factoryPartyRootStateVariable(computeFactoryPartyRoot(participants)),
      // R2-FAC-6: one unit system with the ports above (raw atoms).
      factoryBalanceRootStateVariable(computeFactoryBalanceRoot(allocations, tokenScale)),
    ];
    seededStateVariables = fundingStateVariables;
    const fundingDraft = buildFundingTx(
      script,
      address,
      totalValue,
      tokenId,
      tokenScale,
      participants.map(p => p.fundingCoinId!),
      participants.map(p => p.contributionAmount),
      inputAddresses,
      fundingStateVariables,
    );
    fundingDigest = computeOmniaTxDigest(fundingDraft);
    fundingTxBytes = omniaDraftToMinimaBytes(fundingDraft);
    fundingCoinId = minimaOutputCoinIdsForDraft(fundingDraft)[0];
    pendingCommitment = fundingDigest;
  } else {
    pendingCommitment = computeFactoryStateCommitment(factoryId, 1, allocations, []);
  }

  const initialEntry: FactoryLogEntry = {
    sequence: 0,
    timestamp: Date.now(),
    event: 'create',
    allocations: { ...allocations },
    virtualChannelIds: [],
  };
  const factory: ChannelFactory = {
    factoryId,
    participants,
    totalValue,
    tokenId,
    tokenScale,
    allocations: { ...allocations },
    virtualChannels: [],
    currentSequence: 0,
    status: 'opening',
    stateLog: [initialEntry],
    fundingScript: script,
    fundingAddress: address,
    fundingTxId: undefined,
    fundingCoinId: undefined,
    ...(factoryEscapeBlock !== undefined ? { escapeBlock: factoryEscapeBlock } : {}),
    pendingCommitment: Buffer.from(pendingCommitment).toString('hex'),
    pendingSignatures: {},
    enforceCheckpoints: scriptOptions.enforceCheckpoints === true,
    allocationEnforcement: scriptOptions.enforceCheckpoints === true ? 'checkpoint' : 'none',
  };
  return {
    factory,
    fundingTxBytes,
    fundingDigest,
    fundingCoinId,
    fundingMaterials: funding,
    ...(seededStateVariables ? { fundingStateVariables: seededStateVariables } : {}),
    onChain: fundingTxBytes !== undefined,
  };
}

/**
 * Broadcast the prepared factory funding (when on-chain) and record opening
 * signatures. When every participant signature is supplied the factory commits.
 */
export async function finalizeFactoryOpening(
  plan: FactoryOpeningPlan,
  opts: FinalizeFactoryOpeningOptions,
  chainProvider?: ChainStateProvider,
): Promise<ChannelFactory> {
  let factory = plan.factory;
  /** R2-FAC-3: evidence that licensed the activation, when the plan was on-chain. */
  let verifiedFunding: FactoryFundingEvidence | undefined;
  if (plan.onChain) {
    if (!chainProvider || !plan.fundingTxBytes) throw new Error('Factory funding requires a chain provider');
    const materials = new Map((plan.fundingMaterials ?? []).map(m => [m.partyId, m]));
    const signatures: Uint8Array[] = [];
    const coinProofs: Uint8Array[] = [];
    const scriptProofs: Uint8Array[] = [];
    for (const participant of factory.participants) {
      const signature = opts.fundingSignatures?.[participant.partyId];
      if (!signature) throw new Error(`Missing funding signature for factory party '${participant.partyId}'`);
      const material = materials.get(participant.partyId);
      if (!material) throw new Error(`Missing funding material for factory party '${participant.partyId}'`);
      coinProofs.push(material.coinProof);
      const scriptProof = material.scriptProof ?? (material.script ? buildScriptProof(material.script) : undefined);
      if (!scriptProof) throw new Error(`Missing script or scriptProof for factory party '${participant.partyId}'`);
      scriptProofs.push(scriptProof);
      signatures.push(signature);
    }
    const witnessBytes = serializeOmniaWitness({ signatures, coinProofs, scriptProofs });
    let fundingTxId: string;
    if (chainProvider.submitTransaction) {
      const submitted = await chainProvider.submitTransaction(plan.fundingTxBytes, witnessBytes);
      if (submitted.success === false || !submitted.txpowid) {
        throw new Error(`Factory funding submission failed: ${submitted.message ?? 'no txpowid'}`);
      }
      fundingTxId = submitted.txpowid;
    } else {
      const txnDifficulty = await resolveTxPowTarget(chainProvider);
      const txBody = serializeTxBody(plan.fundingTxBytes, witnessBytes, { txnDifficulty });
      const mined = await mineTxPoW(txBody, txnDifficulty);
      const fullTxPoW = concatBytes(concatBytes(mined.minedHeaderBytes, new Uint8Array([0x01])), txBody);
      const broadcast = await chainProvider.broadcastTxPoW(Buffer.from(fullTxPoW).toString('hex'));
      if (broadcast.success === false) {
        throw new Error(`Factory funding broadcast failed: ${broadcast.message ?? 'unknown error'}`);
      }
      fundingTxId = broadcast.txpowid ?? Buffer.from(mined.txpowId).toString('hex');
    }
    factory = {
      ...factory,
      fundingTxId,
      fundingCoinId: plan.fundingCoinId,
    };

    // OMN-063/OMN-169: submission is not finality. Only the funding coin this
    // factory built may activate it, using the same evidence predicate as the
    // peer path (address, raw amount, token, unspent, depth, and — R2-FAC-2 —
    // the factory's committed state and funding transaction).
    const required = opts.minConfirmations ?? 1;
    if (required > 0) {
      const evidence = await readFactoryFundingEvidence(chainProvider, factory, plan.fundingCoinId);
      let confirmed = false;
      if (evidence) {
        try {
          assertFactoryFundingEvidence(factory, evidence, required);
          confirmed = true;
        } catch {
          confirmed = false;
        }
      }
      if (!confirmed || !evidence) {
        return { ...factory, pendingSignatures: { ...opts.openingSignatures } };
      }
      verifiedFunding = evidence;
    }
  }

  factory = { ...factory, pendingSignatures: { ...opts.openingSignatures } };
  const allSigned = factory.participants.every(p => factory.pendingSignatures[p.partyId] !== undefined);
  if (!allSigned) return factory;
  // R2-FAC-3: the activation basis is explicit — verified funding evidence, or
  // an explicit opt-out of the confirmation gate.
  return verifiedFunding
    ? commitOpening(factory, {
        kind: 'funding-verified',
        evidence: verifiedFunding,
        minConfirmations: opts.minConfirmations ?? 1,
      })
    : commitOpening(factory, { kind: plan.onChain ? 'confirmations-disabled' : 'in-memory' });
}

// ─── acceptFactory ────────────────────────────────────────────────────────────

/**
 * Counterparty co-signs the factory proposal.
 *
 * Each non-proposing participant calls this once. When ALL N parties have
 * signed (proposer via `createFactory` + N-1 counterparties via `acceptFactory`),
 * the factory transitions from `'opening'` to `'active'`.
 *
 * Uses the full WOTS lease cycle: reserve → sign → verify → commit.
 *
 * @param factory       - Factory in `'opening'` status returned by `createFactory`.
 * @param leaseProvider - This counterparty's WOTS lease provider.
 * @param signer        - This counterparty's channel signer (`signer.publicKeyDigest`
 *                        must match a registered participant not yet signed).
 */
export interface AcceptFactoryOptions {
  deferCommit?: boolean;
  /**
   * The settlement address this signer controls for its own payout. Required
   * when the proposal names one; omit to accept the address derived from the
   * signing key.
   */
  settlementAddress?: string;
  /**
   * R2-FAC-3: chain provider used to verify the factory funding before the last
   * signature flips the factory to `'active'`.
   *
   * Supplying it turns activation into an evidence-gated step: the funding coin
   * is read from the chain (and, R2-FAC-2, bound to this factory's committed
   * state and funding transaction) and the factory stays in `'opening'` — with
   * every signature recorded — until that evidence verifies. Omitting it keeps
   * the in-memory behaviour for deliberately off-chain factories and tests.
   */
  chainProvider?: ChainStateProvider;
  /** R2-FAC-3: confirmations the funding coin needs before activation. Default 1. */
  minConfirmations?: number;
  /**
   * R2-FAC-4: durable store the resulting record is written to. The write goes
   * through the OMN-142 same-sequence guard, so a conflicting record for this
   * factory is refused instead of silently forked.
   */
  store?: FactoryTransitionStore;
}

function normalizedPayout(
  participant: Pick<FactoryParticipant, 'settlementAddress' | 'publicKeyDigest'>,
): string {
  return factoryPayoutAddress(participant).replace(/^0x/i, '').toLowerCase();
}

/**
 * R2-FAC-1: the covenant pays each participant to the address recorded in its
 * own participant entry (`VERIFYOUT(k payouts[k])`), and the proposer writes
 * every entry. Membership of the party set is therefore not enough: a proposer
 * can point the acceptor's share at itself, the acceptor co-signs, and the
 * funds are unreachable — the exact condition `factoryPayoutAddress` was
 * introduced to prevent for honest proposals.
 *
 * A co-signer refuses to sign unless its own payout is the address it controls:
 * the one it declares, or the one derived from the key it signs with.
 */
function assertLocalPayoutControlled(
  participant: FactoryParticipant,
  declaredSettlementAddress?: string,
): void {
  const expected = normalizedPayout(
    declaredSettlementAddress
      ? {
          publicKeyDigest: participant.publicKeyDigest,
          settlementAddress: declaredSettlementAddress,
        }
      : { publicKeyDigest: participant.publicKeyDigest },
  );
  const actual = normalizedPayout(participant);
  if (actual === expected) return;
  throw new Error(
    `Factory proposal sets participant '${participant.partyId}' payout to ${actual}, `
    + `but this signer controls ${expected}. Refusing to co-sign a payout the local key cannot spend.`,
  );
}

export async function acceptFactory(
  factory: ChannelFactory,
  bundle: WotsLeaseBundle,
  opts?: AcceptFactoryOptions,
): Promise<ChannelFactory> {
  if (factory.status !== 'opening') {
    throw new Error(`acceptFactory requires factory status 'opening', got '${factory.status}'`);
  }
  if (!factory.pendingCommitment) {
    throw new Error('Factory has no pending commitment — internal state error');
  }

  const participant = factory.participants.find(
    p => p.publicKeyDigest === bundle.signer.publicKeyDigest,
  );
  if (!participant) {
    throw new Error('signer.publicKeyDigest does not match any registered factory participant');
  }
  if (factory.pendingSignatures[participant.partyId]) {
    throw new Error(`Party '${participant.partyId}' has already co-signed this factory proposal`);
  }
  assertLocalPayoutControlled(participant, opts?.settlementAddress);

  const commitment = Buffer.from(factory.pendingCommitment.replace(/^0x/i, ''), 'hex');
  const sig = await leaseSign(factory.factoryId, commitment, 'factory-open', participant, bundle);

  const newSigs = { ...factory.pendingSignatures, [participant.partyId]: sig };
  const updatedFactory = { ...factory, pendingSignatures: newSigs };

  // When all N parties have signed, commit the opening unless the host is
  // waiting for funding evidence (on-chain) or the proposer's FINALIZED.
  const allSigned = factory.participants.every(p => newSigs[p.partyId] !== undefined);
  let next = updatedFactory;
  if (allSigned && !opts?.deferCommit) {
    // R2-FAC-3: with a chain provider the last signature must not be enough.
    // Activation is conditional on funding evidence; without it the factory
    // stays `opening` (all signatures retained) instead of being advertised as
    // operational.
    if (opts?.chainProvider) {
      next = await activateFactoryWithChainEvidence(updatedFactory, opts.chainProvider, {
        minConfirmations: opts.minConfirmations,
      });
    } else {
      next = commitOpening(updatedFactory, { kind: 'in-memory' });
    }
  }

  // R2-FAC-4: persist through the guarded write path when the caller supplies a
  // durable store, so the record cannot diverge from the in-memory transition.
  if (opts?.store) await persistFactoryTransition(opts.store, next);
  return next;
}

// ─── Remote opening aggregation (RFC-035 B2) ──────────────────────────────────

/** A co-signer's opening signature, held until the opening is confirmed. */
export interface FactoryOpeningSignature {
  factoryId: string;
  partyId: string;
  signature: Uint8Array;
  reservationId: string;
}

/**
 * Produce this party's opening signature WITHOUT committing the lease
 * (RFC-035 B2). The caller commits on `FACTORY_FINALIZED` or burns on expiry —
 * mirroring the splice accept round so a peer can gather N-of-N signatures
 * without stranding or prematurely committing one-time keys.
 */
export async function signFactoryOpening(
  factory: ChannelFactory,
  bundle: WotsLeaseBundle,
  opts?: { settlementAddress?: string },
): Promise<FactoryOpeningSignature> {
  if (factory.status !== 'opening' || !factory.pendingCommitment) {
    throw new Error(`signFactoryOpening requires an 'opening' factory, got '${factory.status}'`);
  }
  const participant = factory.participants.find(
    p => p.publicKeyDigest === bundle.signer.publicKeyDigest,
  );
  if (!participant) {
    throw new Error('signer.publicKeyDigest does not match any registered factory participant');
  }
  if (factory.pendingSignatures[participant.partyId]) {
    throw new Error(`Party '${participant.partyId}' has already co-signed this factory proposal`);
  }
  assertLocalPayoutControlled(participant, opts?.settlementAddress);

  const commitment = Buffer.from(factory.pendingCommitment.replace(/^0x/i, ''), 'hex');
  const reservation = await bundle.leaseProvider.reserveKeyUse({
    treeId: `omnia-factory-${factory.factoryId}`,
    purpose: 'factory-open',
    payloadHash: Buffer.from(commitment).toString('hex'),
  });

  let sig: Uint8Array;
  try {
    sig = await bundle.signer.sign(commitment, reservation.indices);
  } catch (err) {
    await bundle.leaseProvider.burnReservation(reservation.reservationId, 'sign-failed').catch(() => {});
    throw err;
  }

  const verifyFn =
    bundle.verify ?? ((s: Uint8Array, c: Uint8Array, pkd: string) => verifyChannelSignature(s, c, pkd));
  if (!verifyFn(sig, commitment, participant.publicKeyDigest)) {
    await bundle.leaseProvider.burnReservation(reservation.reservationId, 'verification-failed').catch(() => {});
    throw new Error(`Signature verification failed for party '${participant.partyId}' — refusing to commit`);
  }

  return {
    factoryId: factory.factoryId,
    partyId: participant.partyId,
    signature: sig,
    reservationId: reservation.reservationId,
  };
}

/** Verify a remote opening signature against a factory participant. */
export function verifyFactorySignature(
  factory: ChannelFactory,
  partyId: string,
  signature: Uint8Array,
  verify?: (sig: Uint8Array, commitment: Uint8Array, pkd: string) => boolean,
): boolean {
  if (!factory.pendingCommitment) return false;
  const participant = factory.participants.find(p => p.partyId === partyId);
  if (!participant) return false;
  const commitment = Buffer.from(factory.pendingCommitment.replace(/^0x/i, ''), 'hex');
  const verifyFn =
    verify ?? ((s: Uint8Array, c: Uint8Array, pkd: string) => verifyChannelSignature(s, c, pkd));
  try {
    return verifyFn(signature, commitment, participant.publicKeyDigest);
  } catch {
    return false;
  }
}

/**
 * R2-FAC-3: options for the synchronous `applyFactorySignature`.
 *
 * The local commit is a pure state-machine step, so it cannot read the chain
 * itself. Either hand it already-verified `fundingEvidence`, or pass
 * `chainProvider` — in which case the factory deliberately stays `'opening'`
 * once all signatures are in, and the caller must finish it with
 * `activateFactoryWithChainEvidence`. Omitting both keeps the in-memory
 * behaviour.
 */
export interface ApplyFactorySignatureOptions {
  /** R2-FAC-3: funding evidence already read (and re-checked here) out of band. */
  fundingEvidence?: FactoryFundingEvidence;
  /** R2-FAC-3: confirmations required of `fundingEvidence`. Default 1. */
  minConfirmations?: number;
  /**
   * R2-FAC-3: a chain provider was used by the caller. Because this function is
   * synchronous it cannot verify the evidence, so activation is deferred rather
   * than performed unverified.
   */
  chainProvider?: ChainStateProvider;
}

/**
 * Merge a co-signer's opening signature (RFC-035 B2). When all N participants
 * have signed, the opening commits (`'opening'` → `'active'`) — but only on a
 * verified basis (R2-FAC-3): verified funding evidence, or an explicit
 * in-memory factory. See `ApplyFactorySignatureOptions`.
 */
export function applyFactorySignature(
  factory: ChannelFactory,
  partyId: string,
  signature: Uint8Array,
  opts?: ApplyFactorySignatureOptions,
): ChannelFactory {
  if (factory.status !== 'opening') {
    throw new Error(`applyFactorySignature requires factory status 'opening', got '${factory.status}'`);
  }
  if (!factory.participants.find(p => p.partyId === partyId)) {
    throw new Error(`'${partyId}' is not a registered factory participant`);
  }
  if (factory.pendingSignatures[partyId]) {
    throw new Error(`Party '${partyId}' has already co-signed this factory proposal`);
  }
  const newSigs = { ...factory.pendingSignatures, [partyId]: signature };
  const updated: ChannelFactory = { ...factory, pendingSignatures: newSigs };
  const allSigned = factory.participants.every(p => newSigs[p.partyId] !== undefined);
  if (!allSigned) return updated;

  if (opts?.fundingEvidence) {
    return commitOpening(updated, {
      kind: 'funding-verified',
      evidence: opts.fundingEvidence,
      minConfirmations: opts.minConfirmations ?? 1,
    });
  }
  if (opts?.chainProvider) {
    // R2-FAC-3: cannot verify synchronously — keep `opening` until
    // `activateFactoryWithChainEvidence` has read the coin.
    return updated;
  }
  return commitOpening(updated, { kind: 'in-memory' });
}

/**
 * R2-FAC-3: why an opening is allowed to become `'active'`.
 *
 * Activation is the point where a factory becomes operational and its funding is
 * assumed real, so it is only reachable through one of these explicit bases.
 * There is no "no reason given" path: `acceptFactory`/`applyFactorySignature`
 * previously flipped the record to `'active'` with no chain evidence at all.
 */
type FactoryActivationBasis =
  | {
      /** R2-FAC-3: funding coin observed and bound to this factory (R2-FAC-2). */
      kind: 'funding-verified';
      evidence: FactoryFundingEvidence;
      minConfirmations: number;
    }
  /** A deliberately off-chain factory: there is no chain to evidence. */
  | { kind: 'in-memory' }
  /** The caller explicitly disabled the confirmation gate (`minConfirmations: 0`). */
  | { kind: 'confirmations-disabled' };

/**
 * R2-FAC-3: activate an opening only when its funding coin is observed on chain
 * and matches this factory.
 *
 * Returns the factory unchanged — still `'opening'`, every signature kept — when
 * the funding coin is invisible, does not match, or is not deep enough. That is
 * the resumable "funding pending" state: the caller can persist it and retry
 * once the funding transaction confirms.
 */
export async function activateFactoryWithChainEvidence(
  factory: ChannelFactory,
  chainProvider: ChainStateProvider,
  options: { minConfirmations?: number; fundingTxId?: string } = {},
): Promise<ChannelFactory> {
  if (factory.status !== 'opening') return factory;
  const unsigned = factory.participants.filter(p => factory.pendingSignatures[p.partyId] === undefined);
  if (unsigned.length > 0) {
    throw new Error(
      `activateFactoryWithChainEvidence requires every participant signature; missing `
      + unsigned.map(p => `'${p.partyId}'`).join(', '),
    );
  }
  const minConfirmations = options.minConfirmations ?? 1;
  const evidence = await readFactoryFundingEvidence(chainProvider, factory, factory.fundingCoinId, {
    fundingTxId: options.fundingTxId ?? factory.fundingTxId,
  });
  if (!evidence) {
    if (process.env.OMNIA_DEBUG) {
      console.error('[omnia-factory] activation deferred: no funding evidence for', factory.factoryId);
    }
    return factory;
  }
  try {
    assertFactoryFundingEvidence(factory, evidence, minConfirmations);
  } catch (err) {
    // Fail closed: an unfunded or mismatched factory stays `opening` with its
    // signatures intact; the reason is kept for operators, not swallowed.
    if (process.env.OMNIA_DEBUG) {
      console.error('[omnia-factory] activation deferred:', err instanceof Error ? err.message : err);
    }
    return factory;
  }
  return commitOpening(factory, { kind: 'funding-verified', evidence, minConfirmations });
}

function commitOpening(factory: ChannelFactory, basis: FactoryActivationBasis): ChannelFactory {
  // R2-FAC-3: re-assert the basis here so no caller can reach `active` by
  // forgetting to verify. `funding-verified` evidence is validated against this
  // exact record, so a mismatch between the evidence and the factory still
  // throws instead of activating.
  if (basis.kind === 'funding-verified') {
    assertFactoryFundingEvidence(factory, basis.evidence, basis.minConfirmations);
  }
  const logEntry: FactoryLogEntry = {
    sequence:          1,
    timestamp:         Date.now(),
    event:             'accept',
    allocations:       { ...factory.allocations },
    virtualChannelIds: [],
  };
  const committed: ChannelFactory = {
    ...factory,
    currentSequence:   1,
    status:            'active',
    pendingCommitment: undefined,
    pendingSignatures: {},
    stateLog:          [...factory.stateLog, logEntry],
  };
  enforceConservation(committed);
  return committed;
}

// ─── reallocate ───────────────────────────────────────────────────────────────

export interface ReallocateOptions {
  /**
   * R2-FAC-4: durable store the new record is written to. The write runs through
   * the OMN-142 same-sequence guard, so a conflicting or stale record for this
   * factory is refused rather than silently overwriting the persisted state.
   */
  store?: FactoryTransitionStore;
}

/**
 * Move factory allocation between two participants (atomic N-of-N).
 *
 * All N leaseProviders must be supplied; each party signs the new state
 * commitment in turn.  The state commits atomically — no intermediate "pending"
 * object is returned.
 *
 * @param factory        - Active factory.
 * @param fromPartyId    - Party giving up allocation.
 * @param toPartyId      - Party receiving allocation.
 * @param amount         - Amount to transfer (must be positive and within `fromPartyId`'s balance).
 * @param leaseProviders - WOTS lease bundles for ALL N factory participants.
 * @param opts           - R2-FAC-4: optional durable store for the guarded write.
 */
export async function reallocate(
  factory: ChannelFactory,
  fromPartyId: string,
  toPartyId: string,
  amount: bigint,
  leaseProviders: Record<string, WotsLeaseBundle>,
  opts?: ReallocateOptions,
): Promise<ChannelFactory> {
  if (factory.status !== 'active') {
    throw new Error(`reallocate requires factory status 'active', got '${factory.status}'`);
  }
  if (factory.enforceCheckpoints) {
    throw new Error(
      `factory ${factory.factoryId} uses checkpoint mode: reallocating changes the committed allocation `
      + 'and must be committed with a factory checkpoint transaction first.',
    );
  }
  if (amount <= 0n) {
    throw new Error(`Reallocation amount must be positive, got ${amount}`);
  }

  const fromAlloc = factory.allocations[fromPartyId] ?? 0n;
  if (fromAlloc < amount) {
    throw new Error(`Insufficient allocation for '${fromPartyId}': has ${fromAlloc}, needs ${amount}`);
  }
  if (!factory.participants.find(p => p.partyId === toPartyId)) {
    throw new Error(`'${toPartyId}' is not a registered factory participant`);
  }

  const newAllocations: Record<string, bigint> = {
    ...factory.allocations,
    [fromPartyId]: fromAlloc - amount,
    [toPartyId]:   (factory.allocations[toPartyId] ?? 0n) + amount,
  };
  const newSequence = factory.currentSequence + 1;
  const vcIds       = factory.virtualChannels.map(vc => vc.channelId);

  const commitment = computeFactoryStateCommitment(
    factory.factoryId,
    newSequence,
    newAllocations,
    vcIds,
  );

  await collectNofN(factory.factoryId, commitment, 'factory-reallocate', factory.participants, leaseProviders);

  const logEntry: FactoryLogEntry = {
    sequence:          newSequence,
    timestamp:         Date.now(),
    event:             'reallocate',
    allocations:       newAllocations,
    virtualChannelIds: vcIds,
  };

  const updated: ChannelFactory = {
    ...factory,
    allocations:     newAllocations,
    currentSequence: newSequence,
    stateLog:        [...factory.stateLog, logEntry],
  };

  enforceConservation(updated);
  // R2-FAC-4: the allocation change is the transition that must never fork: two
  // different splits at one sequence are two different signed states.
  if (opts?.store) await persistFactoryTransition(opts.store, updated);
  return updated;
}

// ─── Peer-supplied state validation ──────────────────────────────────────────

function jsonSafeForCompare(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(jsonSafeForCompare);
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, jsonSafeForCompare(v)] as const);
    return Object.fromEntries(entries);
  }
  return value;
}

function factoryTermsFingerprint(f: ChannelFactory): string {
  return JSON.stringify(jsonSafeForCompare({
    factoryId: f.factoryId,
    participants: f.participants,
    totalValue: f.totalValue,
    tokenId: f.tokenId,
    tokenScale: f.tokenScale,
    allocations: f.allocations,
    virtualChannels: f.virtualChannels,
    currentSequence: f.currentSequence,
    stateLog: f.stateLog,
    fundingScript: f.fundingScript,
    fundingAddress: f.fundingAddress,
    pendingCommitment: f.pendingCommitment,
  }));
}

/**
 * OMN-169: a factory funding coin as observed on chain.
 *
 * `amount` is in raw atoms (the value the funding output carries); read it with
 * `readFactoryFundingEvidence` rather than from a peer payload.
 */
export interface FactoryFundingEvidence {
  coinId: string;
  address: string;
  amount: bigint;
  tokenId: string;
  spent: boolean;
  /** Blocks between the coin's creation and the observed tip. */
  confirmations: number;
  /**
   * R2-FAC-2: the coin's state ports, when the provider reports them.
   *
   * Address + amount + token are not factory-specific: the factory address is
   * derived from the *party set* and the amount from the total contribution, so
   * any other coin those parties ever paid to the same script (or an attacker's
   * look-alike coin) satisfies all three. Only the committed state is specific
   * to this factory, so activation binds it:
   *
   *   - STATE(111) party root  — the exact `partyId:pubkeyDigest` set,
   *   - STATE(112) balance root — the exact allocation split,
   *   - STATE(103) escape block — the funding tip this factory was opened at,
   *   - STATE(128+k) per-party balances,
   *
   * (plus the checkpoint sequence at funding). `undefined` means the provider
   * does not expose state, in which case there is nothing to bind and the check
   * is skipped — see `storeState` for the case where state exists but was not
   * served.
   */
  state?: unknown[];
  /**
   * R2-FAC-2: `Coin.storestate` as reported. A coin that stores state but whose
   * state the provider did not serve cannot prove the factory commitments, so it
   * is refused rather than accepted on address/amount/token alone.
   */
  storeState?: boolean;
  /**
   * R2-FAC-2: the transaction that created the funding coin (OMN-074).
   *
   * `undefined` — the provider does not implement `getTransaction`, so lineage
   * cannot be checked and the address/state binding stands alone.
   * `null` — the provider implements it but the funding transaction could not be
   * served; that is a missing required fact and the evidence is refused.
   */
  transaction?: FactoryFundingTransaction | null;
}

/** R2-FAC-2: the funding transaction body, as a provider serves it (OMN-074). */
export type FactoryFundingTransaction = ChainTransaction;

export interface FactoryFinalizedOptions {
  /**
   * OMN-169: funding coin observed by the caller. When supplied, activation must
   * match it exactly (coin, address, raw amount, token, unspent, depth, and —
   * R2-FAC-2 — the factory's committed state and funding transaction).
   */
  fundingEvidence?: FactoryFundingEvidence;
  /**
   * OMN-169: refuse an opening->active transition unless matching funding
   * evidence was supplied. Host paths with a chain provider MUST set this —
   * `assertFactoryFinalizedWithChain` does it for them.
   */
  requireFundingEvidence?: boolean;
  /**
   * OMN-169: explicit in-memory mode. A factory that is deliberately off-chain
   * (tests, simulation) may activate without evidence only when this is set.
   */
  allowInMemory?: boolean;
  /** Confirmations required of the funding coin. Default 1. */
  minConfirmations?: number;
  /** Signature verifier override (tests). Defaults to `verifyChannelSignature`. */
  verify?: (sig: Uint8Array, commitment: Uint8Array, pkd: string) => boolean;
}

function sameHex(a: string | undefined, b: string | undefined): boolean {
  return String(a ?? '').replace(/^0x/i, '').toLowerCase() === String(b ?? '').replace(/^0x/i, '').toLowerCase();
}

/**
 * R2-FAC-2: read one state port from a coin's `state` field.
 *
 * Nodes report coin state either as `{ port, value, type }` entries or as a
 * port-indexed array (OMN-161); both shapes are accepted, and a missing port
 * returns `null` so callers fail closed instead of reading `undefined`.
 */
function coinStatePort(state: unknown[], port: number): string | null {
  const portEntries = state.filter(
    (entry) => entry !== null && typeof entry === 'object' && 'port' in (entry as object),
  );
  if (portEntries.length > 0) {
    const match = portEntries.find((entry) => Number((entry as { port: unknown }).port) === port);
    if (!match) return null;
    const value = (match as { value?: unknown }).value;
    return value === undefined || value === null ? null : String(value);
  }
  const indexed = state[port];
  return indexed === undefined || indexed === null ? null : String(indexed);
}

/**
 * R2-FAC-2: compare a state value that carries an amount (`type: 'number'`).
 *
 * Number state on the wire is MiniNumber text, so a scale-44 value arrives as
 * decimal MINIMA text (`"0.001"`) while small unscaled values arrive as plain
 * integers (`"256"`). Both forms are accepted; anything else is a mismatch.
 */
function stateNumberMatches(actual: string, expected: bigint): boolean {
  const text = actual.trim();
  if (/^-?\d+$/.test(text)) return BigInt(text) === expected;
  try {
    return amountToAtoms(text) === expected;
  } catch {
    return false;
  }
}

/**
 * R2-FAC-2: bind the funding coin to *this* factory's committed state.
 *
 * The factory address commits the party set and the script configuration, and
 * the amount commits the total contribution — but neither commits the factory
 * instance: an unrelated coin at the same address, of the same token and value,
 * passes every OMN-169 check. The state ports the funding output is seeded with
 * (party root, balance root, escape block, per-party balances) are the factory's
 * factory-specific commitment, so they are recomputed from the local record and
 * required to match. Missing ports on a coin that is meant to carry them fail
 * closed.
 */
function assertFactoryFundingCommitment(
  factory: ChannelFactory,
  evidence: FactoryFundingEvidence,
): void {
  const state = evidence.state;
  if (state === undefined) {
    if (evidence.storeState === true) {
      throw new Error(
        'FACTORY_FINALIZED funding coin stores state, but the provider did not serve it — '
        + 'the factory commitment cannot be verified',
      );
    }
    // Provider reports no state at all: nothing to bind beyond address/amount.
    return;
  }

  const require = (port: number, matches: (value: string) => boolean, label: string): void => {
    const value = coinStatePort(state, port);
    if (value === null) {
      throw new Error(
        `FACTORY_FINALIZED funding coin carries no STATE(${port}) ${label} — `
        + 'the factory commitment cannot be verified',
      );
    }
    if (!matches(value)) {
      throw new Error(
        `FACTORY_FINALIZED funding coin STATE(${port}) ${label} is ${value}, not this factory's ${label}`,
      );
    }
  };

  const partyRoot = computeFactoryPartyRoot(factory.participants);
  require(FACTORY_PARTY_ROOT_PORT, (value) => sameHex(value, partyRoot), 'party root');

  // R2-FAC-6: the root commits raw atoms, matching the ports and the coin. A
  // scaled root would not be comparable with either.
  const balanceRoot = computeFactoryBalanceRoot(factory.allocations, factory.tokenScale);
  require(FACTORY_BALANCE_ROOT_PORT, (value) => sameHex(value, balanceRoot), 'balance root');

  if (factory.escapeBlock !== undefined) {
    const escapeBlock = BigInt(factory.escapeBlock);
    require(FACTORY_ESCAPE_PORT, (value) => stateNumberMatches(value, escapeBlock), 'escape block');
  }

  factory.participants.forEach((participant, index) => {
    // R2-FAC-5: the covenant pays these ports as raw coin atoms.
    const expected = toRawMinima(factory.allocations[participant.partyId] ?? 0n, factory.tokenScale);
    require(
      FACTORY_BALANCE_PORT_BASE + index,
      (value) => stateNumberMatches(value, expected),
      `balance for '${participant.partyId}'`,
    );
  });
}

/**
 * R2-FAC-2: prove the funding coin is an output of the factory's funding
 * transaction and that the transaction spends the factory's funding plan.
 *
 * A coin at the right address with the right amount can be created by any
 * transaction — including one that spends coins the factory never agreed to, or
 * coins the peer does not actually control. When the provider serves the
 * transaction body, the input set must be exactly the participants' declared
 * funding coins and one output must create the coin being evidenced.
 */
function assertFactoryFundingTransaction(
  factory: ChannelFactory,
  evidence: FactoryFundingEvidence,
): void {
  const transaction = evidence.transaction;
  if (transaction === undefined) return; // provider cannot serve bodies: lineage unprovable
  if (transaction === null) {
    throw new Error(
      'FACTORY_FINALIZED funding transaction body is not visible to the provider — '
      + 'the funding coin cannot be tied to this factory',
    );
  }
  if (factory.fundingTxId && !sameHex(transaction.txpowid, factory.fundingTxId)) {
    throw new Error(
      `FACTORY_FINALIZED funding transaction is ${transaction.txpowid}, not the factory funding transaction ${factory.fundingTxId}`,
    );
  }

  const expected = toRawMinima(factory.totalValue, factory.tokenScale);
  const created = transaction.outputs.some((output) => {
    // Prefer the coin id: it is the coin's identity, independent of how the
    // provider renders address/amount text.
    if (output.coinId) return sameHex(output.coinId, evidence.coinId);
    return sameHex(output.address, factory.fundingAddress)
      && sameHex(output.tokenId ?? '0x00', factory.tokenId)
      && coinAmountAtoms({ amount: output.amount }) === expected;
  });
  if (!created) {
    throw new Error(
      `FACTORY_FINALIZED funding transaction ${transaction.txpowid} does not create the factory funding coin ${evidence.coinId}`,
    );
  }

  const planned = factory.participants
    .map((participant) => participant.fundingCoinId)
    .filter((coinId): coinId is string => typeof coinId === 'string' && coinId.length > 0);
  if (planned.length === 0) return; // no declared funding plan (in-memory opening)

  const plannedSet = new Set(planned.map((coinId) => coinId.replace(/^0x/i, '').toLowerCase()));
  for (const input of transaction.inputs) {
    if (!plannedSet.has(String(input.coinId ?? '').replace(/^0x/i, '').toLowerCase())) {
      throw new Error(
        `FACTORY_FINALIZED funding transaction spends ${input.coinId}, which is not part of the factory funding plan`,
      );
    }
  }
  for (const coinId of plannedSet) {
    if (!transaction.inputs.some((input) => String(input.coinId ?? '').replace(/^0x/i, '').toLowerCase() === coinId)) {
      throw new Error(
        `FACTORY_FINALIZED funding transaction does not spend the planned funding coin ${coinId}`,
      );
    }
  }
}

/**
 * Read the funding coin of `factory` as chain evidence. Returns `null` when the
 * coin is not visible (an unfunded activation), so callers fail closed.
 *
 * R2-FAC-2: the evidence also captures the coin's state ports and the body of
 * the transaction that created it, so `assertFactoryFundingEvidence` can bind
 * the coin to this factory instead of accepting any coin at the factory address
 * with the right amount. When the provider can serve transaction bodies but the
 * factory has no funding transaction id, the lineage is unprovable and `null`
 * is returned (fail closed).
 */
export async function readFactoryFundingEvidence(
  chainProvider: ChainStateProvider,
  factory: ChannelFactory,
  coinId: string | undefined = factory.fundingCoinId,
  options: { fundingTxId?: string } = {},
): Promise<FactoryFundingEvidence | null> {
  if (!coinId) return null;
  const coin = await chainProvider.getCoin(coinId);
  if (!coin) return null;
  const tip = await chainProvider.getTip();
  // R2-FAC-7: `tip - created` is the canonical depth (see `confirmationDepth` in
  // @totemsdk/core). The old `tip - created + 1` counted the creation block
  // itself as a confirmation, so a coin mined in the tip block reported depth 1
  // and activated at `minConfirmations: 1` — i.e. zero confirmations. `null`
  // (missing/invalid/future `created`, or an unmined coin reported as block 0)
  // is depth 0 here, so every positive threshold still fails closed.
  const depth = confirmationDepth((coin as { created?: unknown }).created as string | number | undefined, tip.block);

  let transaction: FactoryFundingTransaction | null | undefined;
  if (chainProvider.getTransaction) {
    const fundingTxId = options.fundingTxId ?? factory.fundingTxId;
    // A provider that can prove lineage makes an unnamed funding transaction a
    // missing fact, not an optional one.
    if (!fundingTxId) return null;
    transaction = await chainProvider.getTransaction(fundingTxId);
  }

  const state = Array.isArray((coin as { state?: unknown }).state)
    ? (coin as { state: unknown[] }).state
    : undefined;

  return {
    coinId,
    address: coin.address,
    amount: coinAmountAtoms(coin),
    tokenId: coin.tokenid,
    spent: coin.spent === true,
    confirmations: depth ?? 0,
    ...(state !== undefined ? { state } : {}),
    ...(coin.storestate === true ? { storeState: true } : {}),
    ...(transaction !== undefined ? { transaction } : {}),
  };
}

/** OMN-169/R2-FAC-2: the funding coin must be *this* factory's, at the right address/value/token and unspent at depth. */
function assertFactoryFundingEvidence(
  factory: ChannelFactory,
  evidence: FactoryFundingEvidence,
  minConfirmations: number,
): void {
  if (!factory.fundingCoinId) {
    throw new Error('FACTORY_FINALIZED carries funding evidence for a factory without a funding coin');
  }
  if (!sameHex(evidence.coinId, factory.fundingCoinId)) {
    throw new Error(
      `FACTORY_FINALIZED funding evidence is for coin ${evidence.coinId}, not the factory funding coin ${factory.fundingCoinId}`,
    );
  }
  if (!sameHex(evidence.address, factory.fundingAddress)) {
    throw new Error('FACTORY_FINALIZED funding evidence is not at the factory script address');
  }
  if (!sameHex(evidence.tokenId, factory.tokenId)) {
    throw new Error(
      `FACTORY_FINALIZED funding evidence carries token ${evidence.tokenId}, not ${factory.tokenId}`,
    );
  }
  const expected = toRawMinima(factory.totalValue, factory.tokenScale);
  if (evidence.amount !== expected) {
    throw new Error(
      `FACTORY_FINALIZED funding coin carries ${evidence.amount} atoms, not the factory total ${expected}`,
    );
  }
  if (evidence.spent) {
    throw new Error('FACTORY_FINALIZED funding coin is already spent');
  }
  if (!Number.isFinite(evidence.confirmations) || evidence.confirmations < minConfirmations) {
    throw new Error(
      `FACTORY_FINALIZED funding coin has ${evidence.confirmations} confirmations; ${minConfirmations} required`,
    );
  }
  // R2-FAC-2: address/value/token describe *a* coin at the factory script;
  // only the committed state and the creating transaction describe *this*
  // factory's coin.
  assertFactoryFundingCommitment(factory, evidence);
  assertFactoryFundingTransaction(factory, evidence);
}

function assertFactoryActivationFunding(
  factory: ChannelFactory,
  options: FactoryFinalizedOptions,
): void {
  const { fundingEvidence, requireFundingEvidence, allowInMemory, minConfirmations = 1 } = options;
  if (fundingEvidence) {
    assertFactoryFundingEvidence(factory, fundingEvidence, minConfirmations);
    return;
  }
  if (requireFundingEvidence && allowInMemory !== true) {
    throw new Error(
      'FACTORY_FINALIZED activates a factory without observed funding evidence — refusing to activate an unfunded factory. '
      + 'Pass the funding coin evidence (readFactoryFundingEvidence) or allowInMemory: true for an explicitly off-chain factory.',
    );
  }
}

/**
 * Validate a peer-supplied `FACTORY_FINALIZED` transition against the locally
 * accepted factory. The peer may only fill in the funding references and add
 * valid opening signatures; every term, commitment and existing signature must
 * be identical. Returns the validated factory to store.
 *
 * OMN-169: pass `options.fundingEvidence` (or use
 * `assertFactoryFinalizedWithChain`) so an opening cannot activate without a
 * funding coin observed at the right address, amount, token and depth.
 */
export function assertFactoryFinalized(
  known: ChannelFactory,
  incoming: ChannelFactory,
  senderPublicKeyDigest?: string,
  options: FactoryFinalizedOptions = {},
): ChannelFactory {
  if (!incoming || incoming.factoryId !== known.factoryId) {
    throw new Error('FACTORY_FINALIZED for a different factory');
  }
  if (senderPublicKeyDigest && !known.participants.some(p => p.publicKeyDigest === senderPublicKeyDigest)) {
    throw new Error('FACTORY_FINALIZED sender is not a factory participant');
  }

  const terms = (f: ChannelFactory): string => JSON.stringify(jsonSafeForCompare({
    participants: f.participants,
    totalValue: f.totalValue,
    tokenId: f.tokenId,
    tokenScale: f.tokenScale,
    allocations: f.allocations,
    virtualChannels: f.virtualChannels,
    fundingScript: f.fundingScript,
    fundingAddress: f.fundingAddress,
  }));
  if (terms(known) !== terms(incoming)) {
    throw new Error('FACTORY_FINALIZED changes factory terms');
  }
  if (known.fundingTxId && incoming.fundingTxId !== known.fundingTxId) {
    throw new Error('FACTORY_FINALIZED changes the funding transaction');
  }
  if (known.fundingCoinId && incoming.fundingCoinId !== known.fundingCoinId) {
    throw new Error('FACTORY_FINALIZED changes the funding coin');
  }
  if (known.status === 'closed' && incoming.status !== 'closed') {
    throw new Error('FACTORY_FINALIZED cannot reopen a closed factory');
  }

  // OMN-169: the peer may only *fill in* funding references, so the evidence is
  // checked against the resulting effective factory, before any activation.
  const effective: ChannelFactory = {
    ...known,
    fundingTxId:  known.fundingTxId ?? incoming.fundingTxId,
    fundingCoinId: known.fundingCoinId ?? incoming.fundingCoinId,
  };
  const verify = options.verify ?? verifyChannelSignature;
  if (options.fundingEvidence) {
    assertFactoryFundingEvidence(effective, options.fundingEvidence, options.minConfirmations ?? 1);
  }

  // The expected transition for a proposal this host accepted with every
  // participant signature present is the deterministic commit: sequence 1, an
  // 'accept' log entry, cleared pending commitment and signatures.
  if (known.status === 'opening' && incoming.status === 'active') {
    if (known.currentSequence !== 0 || incoming.currentSequence !== 1) {
      throw new Error('FACTORY_FINALIZED has an invalid sequence for an opening');
    }
    if (!known.pendingCommitment) {
      throw new Error('FACTORY_FINALIZED for a proposal without a pending commitment');
    }
    const commitment = Buffer.from(known.pendingCommitment.replace(/^0x/i, ''), 'hex');
    const signatures = known.pendingSignatures ?? {};
    for (const participant of known.participants) {
      const sig = signatures[participant.partyId];
      if (!sig) throw new Error(`FACTORY_FINALIZED activates a factory missing the signature for '${participant.partyId}'`);
      if (!verify(sig, commitment, participant.publicKeyDigest)) {
        throw new Error(`FACTORY_FINALIZED activates a factory with an invalid signature for '${participant.partyId}'`);
      }
    }
    if (incoming.pendingCommitment) {
      throw new Error('FACTORY_FINALIZED must clear the pending commitment when it activates');
    }
    if (incoming.pendingSignatures && Object.keys(incoming.pendingSignatures).length > 0) {
      throw new Error('FACTORY_FINALIZED must clear pending signatures when it activates');
    }
    const log = incoming.stateLog ?? [];
    if (log.length !== (known.stateLog?.length ?? 0) + 1) {
      throw new Error('FACTORY_FINALIZED has an unexpected state log');
    }
    const last = log[log.length - 1];
    if (!last || last.event !== 'accept' || last.sequence !== 1) {
      throw new Error('FACTORY_FINALIZED is missing the accept log entry');
    }
    if (JSON.stringify(jsonSafeForCompare(last.allocations)) !== JSON.stringify(jsonSafeForCompare(known.allocations))) {
      throw new Error('FACTORY_FINALIZED changes allocations in the accept entry');
    }
    // Rebuild from local state: the peer may only supply the funding references.
    const activated: ChannelFactory = {
      ...known,
      status: 'active',
      currentSequence: 1,
      stateLog: [...(known.stateLog ?? []), last],
      pendingCommitment: undefined,
      pendingSignatures: {},
      fundingTxId: effective.fundingTxId,
      fundingCoinId: effective.fundingCoinId,
    };
    // OMN-169: an opening only becomes active when its funding is evidenced
    // (or the caller explicitly declared an in-memory factory).
    assertFactoryActivationFunding(activated, options);
    return activated;
  }

  if (known.status === 'active' && incoming.status === 'active') {
    // Funding references may be filled in after activation. Nothing else may
    // change: a peer cannot rewrite sequence, log, allocations or the VC set.
    if (incoming.currentSequence !== known.currentSequence) {
      throw new Error('FACTORY_FINALIZED changes the active sequence');
    }
    if (JSON.stringify(jsonSafeForCompare(incoming.stateLog ?? [])) !== JSON.stringify(jsonSafeForCompare(known.stateLog ?? []))) {
      throw new Error('FACTORY_FINALIZED changes the active state log');
    }
    if (JSON.stringify(jsonSafeForCompare(incoming.allocations)) !== JSON.stringify(jsonSafeForCompare(known.allocations))) {
      throw new Error('FACTORY_FINALIZED changes the active allocations');
    }
    if (JSON.stringify(jsonSafeForCompare(incoming.virtualChannels ?? [])) !== JSON.stringify(jsonSafeForCompare(known.virtualChannels ?? []))) {
      throw new Error('FACTORY_FINALIZED changes the active virtual-channel set');
    }
    if (incoming.pendingCommitment || (incoming.pendingSignatures && Object.keys(incoming.pendingSignatures).length > 0)) {
      throw new Error('FACTORY_FINALIZED carries pending opening state on an active factory');
    }
    return {
      ...known,
      fundingTxId: effective.fundingTxId,
      fundingCoinId: effective.fundingCoinId,
    };
  }
  if (known.status === 'opening' && incoming.status === 'opening') {
    // Funding references and additional *valid* opening signatures only.
    if (incoming.currentSequence !== known.currentSequence) {
      throw new Error('FACTORY_FINALIZED changes the opening sequence');
    }
    if (JSON.stringify(jsonSafeForCompare(incoming.stateLog ?? [])) !== JSON.stringify(jsonSafeForCompare(known.stateLog ?? []))) {
      throw new Error('FACTORY_FINALIZED changes the opening state log');
    }
    if (!known.pendingCommitment) {
      throw new Error('FACTORY_FINALIZED for a proposal without a pending commitment');
    }
    const commitment = Buffer.from(known.pendingCommitment.replace(/^0x/i, ''), 'hex');
    const knownSigs = known.pendingSignatures ?? {};
    const incomingSigs = incoming.pendingSignatures ?? {};
    const byParty = new Map(known.participants.map((participant) => [participant.partyId, participant]));
    for (const [partyId, sig] of Object.entries(incomingSigs)) {
      const participant = byParty.get(partyId);
      if (!participant) {
        throw new Error(`FACTORY_FINALIZED carries a signature from unknown party '${partyId}'`);
      }
      const previous = knownSigs[partyId];
      if (previous && Buffer.from(previous).toString('hex') !== Buffer.from(sig).toString('hex')) {
        throw new Error(`FACTORY_FINALIZED removes or alters the signature for '${partyId}'`);
      }
      if (!verify(sig, commitment, participant.publicKeyDigest)) {
        throw new Error(`FACTORY_FINALIZED carries an invalid signature for '${partyId}'`);
      }
    }
    for (const partyId of Object.keys(knownSigs)) {
      if (!incomingSigs[partyId]) {
        throw new Error(`FACTORY_FINALIZED removes or alters the signature for '${partyId}'`);
      }
    }
    return {
      ...known,
      fundingTxId: effective.fundingTxId,
      fundingCoinId: effective.fundingCoinId,
      pendingSignatures: { ...incomingSigs },
    };
  }
  throw new Error('FACTORY_FINALIZED has an unsupported status transition');
}

/**
 * R2-FAC-8: options for `assertFactoryFinalizedWithChain`.
 *
 * `allowInMemory`, `requireFundingEvidence` and `fundingEvidence` are *removed*
 * from the type, not merely defaulted. The former two are owned by this helper:
 * it always requires evidence and reads it from the chain. `allowInMemory` is
 * the in-memory opt-out and has no meaning on a chain-verifying path — passing
 * it would switch the gate off exactly when the coin is missing.
 */
export type FactoryFinalizedWithChainOptions = Omit<
  FactoryFinalizedOptions,
  'fundingEvidence' | 'requireFundingEvidence' | 'allowInMemory'
>;

/**
 * OMN-169: the host-facing FACTORY_FINALIZED path. Reads the funding coin from
 * `chainProvider`, then validates the transition with funding evidence
 * **required** — an activation whose coin is missing, already spent, at the
 * wrong address/value/token or below `minConfirmations` is refused.
 *
 * ```ts
 * const validated = chainAdapter
 *   ? await assertFactoryFinalizedWithChain(known, finalized, peer?.pubkey, chainAdapter)
 *   : assertFactoryFinalized(known, finalized, peer?.pubkey, { allowInMemory: true });
 * ```
 *
 * R2-FAC-8: the in-memory opt-out belongs to the non-chain variant only. This
 * function refuses `allowInMemory` at runtime as well as in its type, so a
 * JavaScript caller (or an `as any`) cannot reach the gate-off path: a missing
 * coin is an activation failure here, never a silent in-memory activation.
 */
export async function assertFactoryFinalizedWithChain(
  known: ChannelFactory,
  incoming: ChannelFactory,
  senderPublicKeyDigest: string | undefined,
  chainProvider: ChainStateProvider,
  options: FactoryFinalizedWithChainOptions = {},
): Promise<ChannelFactory> {
  if ('allowInMemory' in options) {
    throw new Error(
      'assertFactoryFinalizedWithChain cannot honour allowInMemory: it verifies funding on chain. '
      + 'Use assertFactoryFinalized (no chain provider) for a deliberately off-chain factory.',
    );
  }
  // R2-FAC-2: the peer may only *fill in* funding references, so the evidence is
  // read for the resulting factory (coin id AND funding tx id) — reading it for
  // `incoming` alone would let a peer hide the funding transaction and dodge the
  // lineage check.
  const effective: ChannelFactory = {
    ...known,
    fundingTxId: incoming.fundingTxId ?? known.fundingTxId,
    fundingCoinId: incoming.fundingCoinId ?? known.fundingCoinId,
  };
  const evidence = await readFactoryFundingEvidence(
    chainProvider,
    effective,
    effective.fundingCoinId,
    { fundingTxId: effective.fundingTxId },
  );
  return assertFactoryFinalized(known, incoming, senderPublicKeyDigest, {
    ...options,
    ...(evidence ? { fundingEvidence: evidence } : {}),
    requireFundingEvidence: true,
  });
}
