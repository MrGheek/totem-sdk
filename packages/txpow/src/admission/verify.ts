/**
 * admission/verify.ts — Machine Work Admission verification.
 *
 * Verification NEVER trusts sender-reported hardware speed or self-reported
 * block metadata (`isBlock`, `superLevel`, `qualifiesAsMinimaBlock`,
 * `broadcastable`). It recomputes the canonical action commitment, re-derives
 * the TxPoW ID from the mined header, and checks `txpowId < challenge.target`.
 * It also checks challenge validity (expiry, recipient, domain) and template
 * freshness.
 *
 * Three distinct claims, never to be confused:
 *   A. valid — the hash satisfies the challenge target.
 *   B. superLevel/isBlock — the exact Minima Super level (-1 or 0..31)
 *      computed from blockDifficulty / txpowId.
 *   C. broadcastable — isBlock AND the template is current AND a live
 *      template provider was supplied.
 *
 * A stale candidate may remain valid = true (and superLevel >= 0) while
 * broadcastable = false. Offline verification (no provider) must NOT claim
 * Minima block contribution — `broadcastable` is left undefined.
 */

import { sha3_256, toHex } from '@totemsdk/core';
import { computeActionCommitment } from './commitment.js';
import { validateWorkChallenge } from './challenge.js';
import { computeSuperLevel, templateFreshness } from './template.js';
import {
  MACHINE_WORK_ADMISSION_VERSION,
  type MachineWorkAction,
  type MachineWorkAdmissionProof,
  type MinimaWorkTemplate,
  type MinimaWorkTemplateProvider,
  type WorkChallenge,
  type WorkAdmissionVerification,
} from './types.js';

function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith('0x') ? hex.slice(2) : hex;
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < h.length; i += 2) {
    out[i / 2] = parseInt(h.slice(i, i + 2), 16);
  }
  return out;
}

/** Big-endian 256-bit comparison: true if a < b. */
function isLessThan(a: Uint8Array, b: Uint8Array): boolean {
  for (let i = 0; i < 32; i++) {
    if (a[i] < b[i]) return true;
    if (a[i] > b[i]) return false;
  }
  return false;
}

export interface VerifyWorkAdmissionOptions {
  /** Override the current time for deterministic testing. */
  now?: number;
  /** Staleness window (ms) within which a template is acceptable for admission. */
  admissionWindowMs?: number;
  /** The latest template, for broadcastability checks. */
  latestTemplate?: MinimaWorkTemplate | null;
}

/**
 * Verify a Machine Work Admission proof.
 *
 * The admission target is taken from the validated challenge — never from the
 * proof. `proof.qualifiesAsMinimaBlock`, `proof.superLevel`, and
 * `proof.isBlock` are treated as derived metadata and are NOT trusted; the
 * Super level is recomputed from the re-derived txpowId and the template's
 * block difficulty.
 *
 * @param action           The application action the proof claims to commit.
 * @param challenge        The challenge the proof claims to satisfy.
 * @param proof            The mined proof.
 * @param templateProvider Optional live provider. When supplied, template
 *                         freshness and broadcastability are checked and
 *                         `broadcastable` is set. When omitted, verification
 *                         runs in offline mode and does NOT claim Minima
 *                         block contribution (`broadcastable` is undefined).
 * @param options          Verification options.
 */
export async function verifyWorkAdmission(
  action: MachineWorkAction,
  challenge: WorkChallenge,
  proof: MachineWorkAdmissionProof,
  templateProvider?: MinimaWorkTemplateProvider,
  options?: VerifyWorkAdmissionOptions
): Promise<WorkAdmissionVerification> {
  // 1. Structural checks
  if (!proof || typeof proof !== 'object') {
    return { valid: false, reason: 'proof is not an object' };
  }
  if (proof.version !== MACHINE_WORK_ADMISSION_VERSION) {
    return { valid: false, reason: `unsupported proof version ${proof.version}` };
  }
  if (proof.challengeId !== challenge.challengeId) {
    return { valid: false, reason: 'proof challengeId does not match challenge' };
  }
  if (proof.qualifiesForAdmission !== true) {
    return { valid: false, reason: 'proof does not claim admission' };
  }
  // Target manipulation guard: the proof must have been mined against the
  // challenge's exact target. A sender must not be able to mine against a
  // trivially easy target and present it as satisfying a harder challenge.
  if (proof.admissionTarget !== challenge.target) {
    return { valid: false, reason: 'proof admissionTarget does not match challenge target' };
  }

  // 2. Challenge validity (expiry, recipient, domain)
  const challengeCheck = validateWorkChallenge(challenge, {
    recipient: action.recipient,
    domain: action.domain,
    now: options?.now,
  });
  if (!challengeCheck.valid) {
    return { valid: false, reason: challengeCheck.reason };
  }

  // 3. Recompute the canonical commitment — must match the proof
  const expectedCommitment = computeActionCommitment(action, challenge);
  if (toHex(expectedCommitment) !== proof.actionCommitment) {
    return { valid: false, reason: 'action commitment mismatch' };
  }

  // 4. Re-derive the TxPoW ID from the mined header and check the target
  const headerBytes = hexToBytes(proof.txpow);
  const txpowId = sha3_256(headerBytes);
  const txpowIdHex = toHex(txpowId);
  if (txpowIdHex !== proof.txpowId) {
    return { valid: false, reason: 'txpowId does not match mined header' };
  }
  const admissionTarget = hexToBytes(proof.admissionTarget);
  if (!isLessThan(txpowId, admissionTarget)) {
    return { valid: false, reason: 'txpowId does not beat admission target' };
  }

  // 5. Resolve a trusted template. Template fields — notably `blockDifficulty`,
  //    which drives the Super-level claim — must come from a freshly-fetched
  //    trusted template, never from the prover's copy (RFC-020 H4).
  let trustedTemplate: MinimaWorkTemplate | null = options?.latestTemplate ?? null;
  if (templateProvider) {
    if (templateProvider.getLatestTemplate) {
      trustedTemplate = await templateProvider.getLatestTemplate();
    } else if (options?.latestTemplate) {
      trustedTemplate = options.latestTemplate;
    } else {
      trustedTemplate = await templateProvider.getCurrentTemplate();
    }
  }

  // 5a. Template freshness for admission (uses the proof's capture time).
  const freshness = templateFreshness(proof.template, trustedTemplate, {
    admissionWindowMs: options?.admissionWindowMs,
    now: options?.now,
  });
  if (!freshness.admissionValid) {
    return { valid: false, reason: 'proof template is stale for admission' };
  }

  // 5b. The prover's declared block difficulty must byte-match the trusted
  //     template — otherwise a prover could set a max difficulty to fake a
  //     Minima block.
  if (trustedTemplate && trustedTemplate.blockDifficulty !== proof.template.blockDifficulty) {
    return { valid: false, reason: 'proof template blockDifficulty does not match the trusted template' };
  }

  // 6. Level B: recompute the exact Minima Super level from the TRUSTED block
  //    difficulty and the re-derived txpowId. Without a trusted template we
  //    cannot claim Minima block contribution (isBlock = false).
  const superLevel = trustedTemplate ? computeSuperLevel(txpowId, trustedTemplate.blockDifficulty) : -1;
  const isBlock = trustedTemplate ? superLevel >= 0 : false;

  // 7. Level C: broadcastability requires a live template provider, a current
  //    template, and isBlock. Offline mode leaves broadcastable undefined.
  let broadcastable: boolean | undefined;
  if (templateProvider) {
    broadcastable = isBlock && trustedTemplate !== null && freshness.broadcastable;
  }

  return { valid: true, superLevel, isBlock, broadcastable };
}
