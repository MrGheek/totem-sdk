import { hexToBytes } from '@totemsdk/core';
import type { SigningIndices } from '@totemsdk/wots-lease';
import type {
  ChannelSignature,
  OmniaChannel,
  SignedChannelState,
  SignedClosePackage,
} from './types.js';
import { resolveSettlementAddresses } from './addresses.js';
import {
  buildSettlementTx,
  buildUpdateTx,
  computeOmniaTxDigest,
  serializeTxDraft,
  STATE_COMMITMENT_V2_PORT,
} from './transactions.js';
import { deriveSignatureLeafBinding, verifyChannelSignature } from './wots.js';

function digestHex(digest: Uint8Array): string {
  return Buffer.from(digest).toString('hex');
}

function stateCommitmentV2Hex(state: SignedChannelState | Partial<SignedChannelState>): string {
  const sv = state.stateVariables?.find(v => v.port === STATE_COMMITMENT_V2_PORT);
  if (!sv) throw new Error('Cannot build close package: missing STATE(102) commitment');
  return String(sv.value).replace(/^0x/i, '').toLowerCase();
}

function defaultSettlementAddresses(channel: OmniaChannel): Record<string, string> {
  return resolveSettlementAddresses(channel.parties);
}

export function buildUnsignedClosePackage(
  channel: OmniaChannel,
  state: Pick<SignedChannelState, 'sequence' | 'balances' | 'pendingHTLCs' | 'stateVariables' | 'programTransition'>,
  partyAddresses: Record<string, string> = defaultSettlementAddresses(channel),
): SignedClosePackage {
  // OMN-166 (exit path 5/5): the package must be a function of the signed state
  // alone. Recomputing the program variables here read `channel.latestState` as
  // the previous state; once the co-signed state becomes `latestState`, that
  // recomputation describes the *next* state, so every non-default program
  // (counter, meter, vault, treasury) produced a different draft and the package
  // failed with "close package update tx mismatch" — the channel could never
  // close unilaterally.
  //
  // `state.stateVariables` is what the counterparty signed and what port 102
  // commits to. The base ports (100–103) are filtered by `channelStateVarsV2`
  // and recomputed, so passing the full set is equivalent at build time and
  // reproducible at verify time.
  const updateDraft = buildUpdateTx(channel, state.sequence, state.balances, state.pendingHTLCs, state.stateVariables);
  const settlementState: SignedChannelState = {
    sequence: state.sequence,
    balances: state.balances,
    pendingHTLCs: state.pendingHTLCs,
    stateVariables: state.stateVariables,
    transactionHex: '',
    signatures: {},
    signingIndices: {},
  };
  const settlementDraft = buildSettlementTx(channel, settlementState, partyAddresses, {
    floatingInput: true,
    programStateVariables: state.stateVariables,
  });

  return {
    version: 1,
    channelId: channel.channelId,
    sequence: state.sequence,
    stateCommitmentV2: stateCommitmentV2Hex(state),
    update: {
      txHex: serializeTxDraft(updateDraft),
      txDigest: digestHex(computeOmniaTxDigest(updateDraft)),
      signatures: {},
      signingIndices: {},
    },
    settlement: {
      txHex: serializeTxDraft(settlementDraft),
      txDigest: digestHex(computeOmniaTxDigest(settlementDraft)),
      signatures: {},
      signingIndices: {},
    },
  };
}


function boundToIndices(
  signature: Uint8Array,
  indices: { l1: number; l2: number },
): boolean {
  const binding = deriveSignatureLeafBinding(signature);
  return !binding || (binding.high === 0 && binding.l1 === indices.l1 && binding.l2 === indices.l2);
}

export function addClosePackageSignature(
  closePackage: SignedClosePackage,
  partyId: string,
  updateSignature: ChannelSignature,
  updateIndices: SigningIndices,
  settlementSignature: ChannelSignature,
  settlementIndices: SigningIndices,
): SignedClosePackage {
  return {
    ...closePackage,
    update: {
      ...closePackage.update,
      signatures: { ...closePackage.update.signatures, [partyId]: updateSignature },
      signingIndices: { ...closePackage.update.signingIndices, [partyId]: updateIndices },
    },
    settlement: {
      ...closePackage.settlement,
      signatures: { ...closePackage.settlement.signatures, [partyId]: settlementSignature },
      signingIndices: { ...closePackage.settlement.signingIndices, [partyId]: settlementIndices },
    },
  };
}

export function mergeClosePackages(
  localPackage: SignedClosePackage,
  counterpartyPackage: SignedClosePackage,
): SignedClosePackage {
  if (localPackage.channelId !== counterpartyPackage.channelId || localPackage.sequence !== counterpartyPackage.sequence) {
    throw new Error('Cannot merge close packages for different channel/sequence');
  }
  if (
    localPackage.stateCommitmentV2 !== counterpartyPackage.stateCommitmentV2 ||
    localPackage.update.txDigest !== counterpartyPackage.update.txDigest ||
    localPackage.settlement.txDigest !== counterpartyPackage.settlement.txDigest ||
    localPackage.update.txHex !== counterpartyPackage.update.txHex ||
    localPackage.settlement.txHex !== counterpartyPackage.settlement.txHex
  ) {
    throw new Error('Cannot merge close packages with different artifacts');
  }

  return {
    ...localPackage,
    update: {
      ...localPackage.update,
      signatures: { ...localPackage.update.signatures, ...counterpartyPackage.update.signatures },
      signingIndices: { ...localPackage.update.signingIndices, ...counterpartyPackage.update.signingIndices },
    },
    settlement: {
      ...localPackage.settlement,
      signatures: { ...localPackage.settlement.signatures, ...counterpartyPackage.settlement.signatures },
      signingIndices: { ...localPackage.settlement.signingIndices, ...counterpartyPackage.settlement.signingIndices },
    },
  };
}

export function verifyClosePackage(
  channel: OmniaChannel,
  state: SignedChannelState,
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const closePackage = state.closePackage;
  if (!closePackage) return { valid: false, errors: ['missing close package'] };
  if (closePackage.version !== 1) errors.push(`unsupported close package version ${closePackage.version}`);
  if (closePackage.channelId !== channel.channelId) errors.push('close package channelId mismatch');
  if (closePackage.sequence !== state.sequence) errors.push('close package sequence mismatch');
  if (closePackage.stateCommitmentV2 !== stateCommitmentV2Hex(state)) errors.push('close package stateCommitmentV2 mismatch');

  const expected = buildUnsignedClosePackage(channel, state);
  if (closePackage.update.txHex !== expected.update.txHex) errors.push('close package update tx mismatch');
  if (closePackage.update.txDigest !== expected.update.txDigest) errors.push('close package update digest mismatch');
  if (closePackage.settlement.txHex !== expected.settlement.txHex) errors.push('close package settlement tx mismatch');
  if (closePackage.settlement.txDigest !== expected.settlement.txDigest) errors.push('close package settlement digest mismatch');

  for (const party of channel.parties) {
    const updateSig = closePackage.update.signatures[party.partyId];
    const updateIndices = closePackage.update.signingIndices[party.partyId];
    const settlementSig = closePackage.settlement.signatures[party.partyId];
    const settlementIndices = closePackage.settlement.signingIndices[party.partyId];
    if (!updateSig || !updateIndices) errors.push(`missing update close artifact signature for ${party.partyId}`);
    if (!settlementSig || !settlementIndices) errors.push(`missing settlement close artifact signature for ${party.partyId}`);

    try {
      if (updateSig && !verifyChannelSignature(updateSig, hexToBytes(closePackage.update.txDigest), party.publicKeyDigest)) {
        errors.push(`invalid update close artifact signature for ${party.partyId}`);
      } else if (updateSig && updateIndices && !boundToIndices(updateSig, updateIndices)) {
        errors.push(`update close artifact leaf mismatch for ${party.partyId}`);
      }
      if (settlementSig && !verifyChannelSignature(settlementSig, hexToBytes(closePackage.settlement.txDigest), party.publicKeyDigest)) {
        errors.push(`invalid settlement close artifact signature for ${party.partyId}`);
      } else if (settlementSig && settlementIndices && !boundToIndices(settlementSig, settlementIndices)) {
        errors.push(`settlement close artifact leaf mismatch for ${party.partyId}`);
      }
    } catch {
      errors.push(`close artifact signature verification error for ${party.partyId}`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Verify close-package artifacts before adding this node's co-signature.
 *
 * This accepts packages that are incomplete for unsigned parties, but every
 * party already present in `state.signatures` must also have matching update
 * and settlement close-artifact signatures. Use `verifyClosePackage()` after
 * both parties have signed the final state.
 */
export function verifyPartialClosePackage(
  channel: OmniaChannel,
  state: SignedChannelState,
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const closePackage = state.closePackage;
  if (!closePackage) return { valid: false, errors: ['missing close package'] };
  if (closePackage.version !== 1) errors.push(`unsupported close package version ${closePackage.version}`);
  if (closePackage.channelId !== channel.channelId) errors.push('close package channelId mismatch');
  if (closePackage.sequence !== state.sequence) errors.push('close package sequence mismatch');
  if (closePackage.stateCommitmentV2 !== stateCommitmentV2Hex(state)) errors.push('close package stateCommitmentV2 mismatch');

  const expected = buildUnsignedClosePackage(channel, state);
  if (closePackage.update.txHex !== expected.update.txHex) errors.push('close package update tx mismatch');
  if (closePackage.update.txDigest !== expected.update.txDigest) errors.push('close package update digest mismatch');
  if (closePackage.settlement.txHex !== expected.settlement.txHex) errors.push('close package settlement tx mismatch');
  if (closePackage.settlement.txDigest !== expected.settlement.txDigest) errors.push('close package settlement digest mismatch');

  const stateSignerIds = new Set(Object.keys(state.signatures ?? {}));
  for (const party of channel.parties) {
    const updateSig = closePackage.update.signatures[party.partyId];
    const updateIndices = closePackage.update.signingIndices[party.partyId];
    const settlementSig = closePackage.settlement.signatures[party.partyId];
    const settlementIndices = closePackage.settlement.signingIndices[party.partyId];
    if (stateSignerIds.has(party.partyId)) {
      if (!updateSig || !updateIndices) errors.push(`missing update close artifact signature for state signer ${party.partyId}`);
      if (!settlementSig || !settlementIndices) errors.push(`missing settlement close artifact signature for state signer ${party.partyId}`);
    }
    if (!updateSig && !settlementSig) continue;
    if (!updateSig || !updateIndices) errors.push(`incomplete update close artifact signature for ${party.partyId}`);
    if (!settlementSig || !settlementIndices) errors.push(`incomplete settlement close artifact signature for ${party.partyId}`);

    try {
      if (updateSig && !verifyChannelSignature(updateSig, hexToBytes(closePackage.update.txDigest), party.publicKeyDigest)) {
        errors.push(`invalid update close artifact signature for ${party.partyId}`);
      } else if (updateSig && updateIndices && !boundToIndices(updateSig, updateIndices)) {
        errors.push(`update close artifact leaf mismatch for ${party.partyId}`);
      }
      if (settlementSig && !verifyChannelSignature(settlementSig, hexToBytes(closePackage.settlement.txDigest), party.publicKeyDigest)) {
        errors.push(`invalid settlement close artifact signature for ${party.partyId}`);
      } else if (settlementSig && settlementIndices && !boundToIndices(settlementSig, settlementIndices)) {
        errors.push(`settlement close artifact leaf mismatch for ${party.partyId}`);
      }
    } catch {
      errors.push(`close artifact signature verification error for ${party.partyId}`);
    }
  }

  return { valid: errors.length === 0, errors };
}
