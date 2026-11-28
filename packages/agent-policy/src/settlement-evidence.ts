/**
 * agent-policy/settlement-evidence.ts — RFC-083 unified settlement evidence.
 *
 * Transfer/discharge evidence is DISTINCT from RFC-022-A dispatch accounting
 * (SettlementInstructionV1 in ./settlement.ts). Dispatch accounting answers
 * "was the operation dispatched and what did it consume"; this file answers
 * "which rail discharged the obligation, with what evidence, and is that
 * discharge still authoritative".
 *
 * Invariants (RFC-083 §2/§3):
 *  - An obligation may have multiple attempts but at most one discharge (or
 *    explicitly authorized non-overlapping partial discharges).
 *  - Evidence is untrusted input until a rail-specific verifier checks it
 *    against the original instruction and authoritative state; status is
 *    COMPUTED, never supplied as authority.
 *  - Historic receipts are immutable; `disputed`/`reorged` are new derived
 *    observations, not rewrites of the historic record.
 */

import { sha3_256 } from '@noble/hashes/sha3.js';

/**
 * The specific rail that settled (or is settling) an obligation.
 * Each variant carries the minimal evidence needed to verify the discharge
 * against that rail's authoritative state.
 */
export type RailRef =
  | { kind: 'l1'; networkId: string; txpowId: string; outputIds: string[] }
  | {
      kind: 'omnia-channel';
      networkId: string;
      channelId: string;
      epoch: string;
      sequence: string;
      stateDigest: string;
      receiptDigest: string;
    }
  | {
      kind: 'omnia-routed';
      networkId: string;
      paymentId: string;
      terminalReceiptDigest: string;
      routeCommitment: string;
    }
  | {
      kind: 'vtxo';
      networkId: string;
      poolId: string;
      epoch: string;
      entitlementDigest: string;
    }
  | { kind: 'statechain'; networkId: string; ownershipDigest: string };

/**
 * Versioned, rail-specific discharge evidence. `amountAtoms` is the exact
 * integer atom count of the discharged amount (decimal string, no leading
 * zeros, no fractional part).
 */
export interface SettlementEvidenceV2 {
  version: 'settlement-evidence/v2';
  /** Canonical settlement identity (see settlement.ts computeSettlementId). */
  settlementId: string;
  /** The obligation this evidence discharges. */
  obligationId: string;
  /** Digest of the settled instruction; binds evidence to the instruction. */
  instructionDigest: string;
  /** Digest of the governing agreement/terms. */
  agreementHash: string;
  /** Stable attempt identity (computeSettlementAttemptId). */
  attemptId: string;
  assetId: string;
  amountAtoms: string;
  beneficiaryId: string;
  railRef: RailRef;
  /** Finality policy the verifier must apply to this rail. */
  finalityPolicyHash: string;
  /** Merkle/commitment root over the supporting evidence (receipts, proofs). */
  evidenceRoot: string;
  observationHeight?: string;
  observationBlockId?: string;
}

/**
 * Reconciliation status for a single attempt. The core path is
 * `reserved -> executing -> pending|unknown -> (terminal)`. `disputed` and
 * `reorged` are derived transitions from a previously observed status; the
 * historic receipt is never rewritten.
 */
export type SettlementAttemptStatus =
  | 'reserved'
  | 'executing'
  | 'pending'
  | 'unknown'
  | 'verified-offchain'
  | 'confirmed-onchain'
  | 'refunded'
  | 'failed-definitive'
  | 'disputed'
  | 'reorged';

/**
 * The derived result of reconciling one attempt against its rail's
 * authoritative state (RFC-083 §4). `status` is COMPUTED by a rail-specific
 * verifier — never supplied as authority by the submitting party.
 */
export interface SettlementStatusProjection {
  status: SettlementAttemptStatus;
  /** Verified discharged amount (integer atom count, decimal string). */
  verifiedAmountAtoms: string;
  beneficiary: string;
  /** Reference to the verified backing that discharged this obligation. */
  backingRef: string;
  observation?: {
    height?: string;
    blockId?: string;
    observedAt: number;
  };
  /** Machine-readable reason codes for a non-terminal or rejected status. */
  reasonCodes: string[];
}

const DOMAIN_ATTEMPT = 'TOTEM_SETTLEMENT_ATTEMPT_V1';
const HEX64 = /^[0-9a-f]{64}$/;
const INT_DECIMAL = /^(0|[1-9][0-9]*)$/;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'bigint') return JSON.stringify({ __bigint: value.toString() });
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const object = value as Record<string, unknown>;
  return '{' + Object.keys(object).sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
    .join(',') + '}';
}

function assertHex64(value: string, field: string): void {
  if (!HEX64.test(value)) throw new Error(`settlement-evidence: ${field} must be a 64-char lowercase hex digest`);
}

/**
 * Derive a stable attempt identity from the settlement id, the rail kind, an
 * ordinal and the exact effect digest (RFC-083 §3.2). Two attempts of the same
 * settlement on the same rail with the same effect collide; an attempt on a
 * different rail or with a different effect does not.
 */
export function computeSettlementAttemptId(params: {
  settlementId: string;
  railKind: RailRef['kind'];
  ordinal: number;
  effectDigest: string;
}): string {
  assertHex64(params.settlementId, 'settlementId');
  assertHex64(params.effectDigest, 'effectDigest');
  if (!Number.isInteger(params.ordinal) || params.ordinal < 0) {
    throw new Error('settlement-evidence: ordinal must be a non-negative integer');
  }
  const body = canonicalJson({
    settlementId: params.settlementId,
    railKind: params.railKind,
    ordinal: params.ordinal,
    effectDigest: params.effectDigest,
  });
  return toHex(sha3_256(new TextEncoder().encode(DOMAIN_ATTEMPT + body)));
}

/** Validate the identity fields of a SettlementEvidenceV2 envelope. */
export function assertSettlementEvidenceShape(evidence: SettlementEvidenceV2): void {
  if (evidence.version !== 'settlement-evidence/v2') {
    throw new Error(`settlement-evidence: unsupported version ${String(evidence.version)}`);
  }
  if (!evidence.settlementId) throw new Error('settlement-evidence: settlementId is required');
  if (!evidence.obligationId) throw new Error('settlement-evidence: obligationId is required');
  if (!evidence.attemptId) throw new Error('settlement-evidence: attemptId is required');
  if (!INT_DECIMAL.test(evidence.amountAtoms)) {
    throw new Error('settlement-evidence: amountAtoms must be a non-negative integer decimal string');
  }
  if (!evidence.beneficiaryId) throw new Error('settlement-evidence: beneficiaryId is required');
  if (!evidence.railRef || !evidence.railRef.kind) {
    throw new Error('settlement-evidence: railRef.kind is required');
  }
}
