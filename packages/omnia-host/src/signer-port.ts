/**
 * Local signer port (RFC-058 P1).
 *
 * Adapts the host's unified TreeKey signer + WOTS lease to the SDK `SignerPort`
 * contract. A hosted deployment supplies its own `SignerPort` (KMS/HSM/MPC +
 * policy) instead; the host code is agnostic.
 */

import { bytesToHex } from '@totemsdk/core';
import {
  SignerRefusalError,
  assertCustodyAllowsSigning,
  assertSignRequest,
  custodyDisclosureId,
  signRequestPayload,
  type CustodyAcknowledgement,
  type CustodyMode,
  type SignDomain,
  type SignRequest,
  type SignerPort,
} from '@totemsdk/omnia';
import type { HostSigning } from './signing.js';

export function createLocalSignerPort(signing: HostSigning): SignerPort {
  return {
    publicKeyDigest: signing.publicKeyDigest,
    async sign(request: SignRequest): Promise<Uint8Array> {
      assertSignRequest(request);
      if (!request.signers.includes(signing.publicKeyDigest)) {
        throw new Error(`local signer ${signing.publicKeyDigest} is not a required signer for ${request.requestId}`);
      }

      const payload = signRequestPayload(request);
      if (request.signingIndices) {
        // Caller owns the lease (channel/factory tx signing); sign the exact leaf.
        return signing.signer.sign(payload, request.signingIndices);
      }
      const reservation = await signing.leaseProvider.reserveKeyUse({
        treeId: 'omnia-sign-request',
        purpose: `sign-request:${request.domain}`,
        payloadHash: bytesToHex(payload),
      });
      try {
        const signature = await signing.signer.sign(payload, reservation.indices);
        await signing.leaseProvider.commitKeyUse(
          reservation.reservationId,
          `sign-request:${request.domain}`,
        );
        return signature;
      } catch (err) {
        await signing.leaseProvider
          .burnReservation(reservation.reservationId, 'sign-request-failed')
          .catch(() => {});
        throw err;
      }
    },
  };
}


/** Durable audit record for every policy-signer decision (RFC-061 D6). */
export interface SignerAuditRecord {
  requestId: string;
  domain: SignDomain;
  mode: CustodyMode;
  disclosureId: string;
  acknowledgementId?: string;
  signer: string;
  decision: 'allow' | 'deny';
  reason?: string;
  amount?: string;
  summary?: string;
  occurredAt?: number;
  mfaVerified?: boolean;
}

/** Hosted/KMS policy checks applied before delegating to the underlying port. */
export interface SignerPolicy {
  allowedDomains?: SignDomain[];
  allowedModes?: CustodyMode[];
  /** Reject requests whose declared amount exceeds this value (base units). */
  maxAmount?: bigint;
  /** Require a disclosure hash/version on the custody context. */
  requireDisclosure?: boolean;
  /** RFC-061 signer gate: exact disclosure acknowledgement + policy decision. */
  custody?: {
    acknowledgement?: CustodyAcknowledgement;
    subjectId?: string;
    policyDecision?: 'allow' | 'deny';
    now?: number;
    /**
     * OMN-146: the mode this signer is configured to serve. A request that
     * declares another mode (for example a host path hardcoding self custody)
     * is refused instead of silently skipping the gate.
     */
    requiredMode?: CustodyMode;
  };
  /** Durable audit sink; called with allow/deny decisions. */
  audit?: (record: SignerAuditRecord) => void | Promise<void>;
  /**
   * RFC-061 D8: verify a request-scoped, operation-bound MFA assertion.
   * Defaults to non-self custody; a `minAmount` can scope it to larger moves.
   */
  mfa?: {
    verify: (request: SignRequest) => void | Promise<void>;
    modes?: CustodyMode[];
    minAmount?: bigint;
  };
  /** Additional operator approval hook (KMS/HSM/MPC or quorum). */
  authorize?: (request: SignRequest) => void | Promise<void>;
}

/**
 * Wrap a signer port with policy checks. The underlying port may be a local
 * signer, KMS/HSM/MPC adapter, or hosted policy engine; this wrapper only
 * enforces the deployment policy and disclosure requirements.
 */
/**
 * OMN-109: every pre-sign refusal is definite — no signature escaped — so the
 * caller may retry. A failure from `base.sign` itself stays an unknown outcome
 * and is propagated untouched.
 */
function refuse(message: string): never {
  throw new SignerRefusalError(message);
}

export function createPolicySignerPort(base: SignerPort, policy: SignerPolicy = {}): SignerPort {
  return {
    publicKeyDigest: base.publicKeyDigest,
    async sign(request: SignRequest): Promise<Uint8Array> {
      assertSignRequest(request);
      if (!request.signers.includes(base.publicKeyDigest)) {
        throw new Error(`signer ${base.publicKeyDigest} is not a required signer for ${request.requestId}`);
      }
      const ack = policy.custody?.acknowledgement;
      const auditBase: Omit<SignerAuditRecord, 'decision'> = {
        requestId: request.requestId,
        domain: request.domain,
        mode: request.custody.mode,
        disclosureId: custodyDisclosureId(request.custody),
        ...(ack
          ? { acknowledgementId: `${ack.disclosureId}:${ack.subjectId}:${ack.acknowledgedAt}` }
          : {}),
        signer: base.publicKeyDigest,
        amount: request.context.amount,
        summary: request.context.summary,
        occurredAt: Date.now(),
      };
      try {
        assertCustodyAllowsSigning(request, policy.custody ?? {});
      } catch (err) {
        await policy.audit?.({
          ...auditBase,
          decision: 'deny',
          mfaVerified: false,
          reason: err instanceof Error ? err.message : String(err),
        });
        throw err instanceof SignerRefusalError ? err : new SignerRefusalError(err instanceof Error ? err.message : String(err));
      }
      if (policy.allowedDomains && !policy.allowedDomains.includes(request.domain)) {
        refuse(`domain ${request.domain} is not allowed by policy`);
      }
      if (policy.allowedModes && !policy.allowedModes.includes(request.custody.mode)) {
        refuse(`custody mode ${request.custody.mode} is not allowed by policy`);
      }
      const requiredMode = policy.custody?.requiredMode;
      if (requiredMode && request.custody.mode !== requiredMode) {
        refuse(`custody mode ${request.custody.mode} does not match the signer policy ${requiredMode}`);
      }
      if (
        !requiredMode
        && request.custody.mode === 'self'
        && (policy.custody?.acknowledgement !== undefined || policy.custody?.policyDecision === 'allow')
      ) {
        refuse('a self-custody request cannot satisfy the configured custody policy');
      }
      if (policy.requireDisclosure && (!request.custody.disclosureHash || !request.custody.disclosureVersion)) {
        refuse('policy requires a disclosure hash and version');
      }
      const amount = request.context.amount;
      if (policy.maxAmount !== undefined) {
        // OMN-121: a spending limit is only meaningful when the amount is
        // known. A request that omits it is refused, not exempted; signers that
        // can derive the amount from the transition must supply it.
        if (amount === undefined) {
          refuse('policy requires a request amount; this request carries none');
        }
        let parsed: bigint;
        try {
          parsed = BigInt(amount);
        } catch {
          refuse(`request amount ${String(amount)} is not an integer`);
        }
        if (parsed < 0n) refuse(`request amount ${parsed} is negative`);
        if (parsed > policy.maxAmount) {
          refuse(`request amount ${parsed} exceeds policy limit ${policy.maxAmount}`);
        }
      }
      let mfaVerified = false;
      if (policy.mfa) {
        const modes = policy.mfa.modes ?? ['trust-minimised', 'hosted'];
        const modeRequired = modes.includes(request.custody.mode);
        let amountRequired = true;
        if (policy.mfa.minAmount !== undefined && request.context.amount !== undefined) {
          amountRequired = BigInt(request.context.amount) >= policy.mfa.minAmount;
        }
        if (modeRequired && amountRequired) {
          try {
            await policy.mfa.verify(request);
            mfaVerified = true;
          } catch (err) {
            await policy.audit?.({
              ...auditBase,
              decision: 'deny',
              mfaVerified: false,
              reason: err instanceof Error ? err.message : String(err),
            });
            throw err;
          }
        }
      }
      try {
        await policy.authorize?.(request);
      } catch (err) {
        refuse(err instanceof Error ? err.message : String(err));
      }
      const signature = await base.sign(request);
      await policy.audit?.({ ...auditBase, decision: 'allow', mfaVerified });
      return signature;
    },
  };
}
