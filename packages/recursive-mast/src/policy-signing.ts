/**
 * Policy Signing Coordination — signing request/response envelopes and
 * witness assembly for recursive MAST policy execution.
 *
 * The coordinator is not trusted — it merely assembles data. Every signer
 * independently verifies the transaction before signing, so the coordinator
 * cannot silently change the firmware hash, outputs or policy path.
 *
 * Workflow:
 *   1. Coordinator creates a PolicySigningRequest for each required role
 *   2. Each signer independently verifies the request and signs
 *   3. Coordinator collects responses via collectSigningResponses()
 *   4. Coordinator builds the witness plan via buildRecursiveWitnessPlan()
 *   5. The witness is materialized via @totemsdk/recursive-mast/kissvm
 */

import { sha3_256, bytesToHex, hexToBytes, canonicalJson, wotsVerifyDigest } from '@totemsdk/core';
import { computeCanonicalScriptHash, verifyScriptMembership } from '@totemsdk/kissvm';
import type { ScriptProof } from '@totemsdk/kissvm';

// ─── Request / Response ────────────────────────────────────────────────────

export interface PolicyPathDescriptor {
  /** Ordered chain of policy roots from anchor to action. */
  roots: string[];
  /** The action being executed. */
  action: string;
  /** The executing MAST root. */
  executionRoot: string;
}

export interface ScriptDisclosure {
  /** The script hash. */
  scriptHash: string;
  /** The KISS VM script text. */
  script: string;
  /** MMR proof that this script is in the policy root. */
  mmrProof: string;
  /**
   * The policy root (canonical MMR root) this script is a leaf of. Required for
   * canonical MAST witness materialization (RFC-016): without it the proof
   * cannot be verified against a root, so it is mandatory and never defaulted.
   */
  policyRoot: string;
}

export interface SignedEvidence {
  /** Evidence identifier. */
  evidenceId: string;
  /** Type of evidence (e.g. "credential", "work-order", "calibration"). */
  type: string;
  /** The evidence data. */
  data: string;
  /** The signer's public key digest. */
  signerPkd: string;
  /** Signature over the evidence. */
  signature: string;
}

export interface SignedIdentityClaim {
  /** The identity document ID. */
  identityId: string;
  /** The claimed identity (e.g. "did:totem:..."). */
  identity: string;
  /** The issuer's public key digest. */
  issuerPkd: string;
  /** The issuer's signature. */
  issuerSignature: string;
  /** The subject's public key digest. */
  subjectPkd: string;
  /** The subject's signature. */
  subjectSignature: string;
}

export interface ExpectedInput {
  /** Coin ID. */
  coinId: string;
  /** Required address. */
  address?: string;
  /** Required amount. */
  amount?: string;
  /** Required token ID. */
  tokenId?: string;
}

export interface ExpectedOutput {
  /** Recipient address. */
  address: string;
  /** Output amount. */
  amount: string;
  /** Token ID. */
  tokenId?: string;
  /** State variables to set. */
  state?: Record<number, string>;
}

export interface PolicySigningRequest {
  /** Unique request identifier. */
  requestId: string;
  /** The policy manifest ID. */
  policyId: string;
  /** Policy version. */
  policyVersion: number;
  /** Current policy epoch. */
  policyEpoch: number;

  /** The action being executed. */
  action: string;
  /** The subject being acted upon. */
  subjectId: string;
  /** The role being requested to sign. */
  requestedRole: string;

  /** The canonical transaction digest to sign. */
  transactionDigest: string;
  /** The transaction template (serialised Minima TX). */
  transactionTemplate: Uint8Array;

  /** The policy path from anchor to action. */
  selectedPath: PolicyPathDescriptor;
  /** Disclosed scripts for verification. */
  disclosedScripts: ScriptDisclosure[];
  /** Supporting evidence. */
  evidence: SignedEvidence[];

  /** Expected inputs. */
  expectedInputs: ExpectedInput[];
  /** Expected outputs. */
  expectedOutputs: ExpectedOutput[];

  /** When the request was created. */
  requestedAt: number;
  /** When the request expires. */
  expiresAt: number;
  /** Where to send the response. */
  replyEndpoint: string;

  /** The requester's identity claim. */
  requesterIdentity: SignedIdentityClaim;
  /** The requester's signature over the request. */
  requesterSignature: string;
}

export interface PolicySigningResponse {
  requestId: string;
  responseId: string;
  status: 'approved' | 'rejected' | 'needs-information';
  signerIdentityId: string;
  actingAddress: string;
  role: string;
  signature?: string;
  identityProof?: SignedIdentityClaim;
  approvalEvidence?: string;
  reason?: string;
  signedAt: number;
}

// ─── Request creation ──────────────────────────────────────────────────────

export interface CreateSigningRequestConfig {
  policyId: string;
  policyVersion: number;
  policyEpoch: number;
  action: string;
  subjectId: string;
  requestedRole: string;
  transactionDigest: string;
  transactionTemplate: Uint8Array;
  selectedPath: PolicyPathDescriptor;
  disclosedScripts: ScriptDisclosure[];
  evidence: SignedEvidence[];
  expectedInputs: ExpectedInput[];
  expectedOutputs: ExpectedOutput[];
  replyEndpoint: string;
  requesterIdentity: SignedIdentityClaim;
  expirySeconds?: number;
}

/**
 * Create a canonical signing request.
 */
export async function createSigningRequest(
  config: CreateSigningRequestConfig,
  requesterSignFn: (data: Uint8Array) => Uint8Array | Promise<Uint8Array>,
): Promise<PolicySigningRequest> {
  const now = Date.now();
  const request: PolicySigningRequest = {
    requestId: `req-${bytesToHex(sha3_256(new TextEncoder().encode(`${now}-${config.policyId}-${config.action}`))).slice(0, 16)}`,
    policyId: config.policyId,
    policyVersion: config.policyVersion,
    policyEpoch: config.policyEpoch,
    action: config.action,
    subjectId: config.subjectId,
    requestedRole: config.requestedRole,
    transactionDigest: config.transactionDigest,
    transactionTemplate: config.transactionTemplate,
    selectedPath: config.selectedPath,
    disclosedScripts: config.disclosedScripts,
    evidence: config.evidence,
    expectedInputs: config.expectedInputs,
    expectedOutputs: config.expectedOutputs,
    requestedAt: now,
    expiresAt: now + (config.expirySeconds ?? 300) * 1000,
    replyEndpoint: config.replyEndpoint,
    requesterIdentity: config.requesterIdentity,
    requesterSignature: '',
  };

  const canonical = canonicalRequest(request);
  const sigResult = await requesterSignFn(new TextEncoder().encode(canonical));
  const sig = sigResult instanceof Uint8Array ? sigResult : sigResult;
  request.requesterSignature = bytesToHex(sig);
  return request;
}

function canonicalRequest(req: PolicySigningRequest): string {
  const templateHash = req.transactionTemplate
    ? bytesToHex(sha3_256(req.transactionTemplate))
    : '';
  // RFC-020 RM-SIGN-001: bind the FULL disclosed-script content (script, MMR
  // proof, policy root) and evidence, not just their ids — otherwise mutating
  // the script/proof/evidence after the requester signed goes undetected.
  const disclosedScripts = req.disclosedScripts
    .map(ds => ({ scriptHash: ds.scriptHash, script: ds.script, mmrProof: ds.mmrProof, policyRoot: ds.policyRoot }))
    .sort((a, b) => a.scriptHash.localeCompare(b.scriptHash));
  const evidence = req.evidence
    .map(e => ({ evidenceId: e.evidenceId, type: e.type, data: e.data, signerPkd: e.signerPkd, signature: e.signature }))
    .sort((a, b) => a.evidenceId.localeCompare(b.evidenceId));

  const canonical = {
    requestId: req.requestId,
    policyId: req.policyId,
    policyVersion: req.policyVersion,
    policyEpoch: req.policyEpoch,
    action: req.action,
    subjectId: req.subjectId,
    requestedRole: req.requestedRole,
    transactionDigest: req.transactionDigest,
    transactionTemplateHash: templateHash,
    selectedPath: req.selectedPath,
    disclosedScripts,
    evidence,
    expectedInputs: req.expectedInputs,
    expectedOutputs: req.expectedOutputs,
    requestedAt: req.requestedAt,
    expiresAt: req.expiresAt,
    replyEndpoint: req.replyEndpoint,
    requesterIdentity: req.requesterIdentity,
  };
  // RFC-016 hardening: use recursive canonical JSON (sorted keys at every
  // level, arrays preserved). The previous `JSON.stringify(canonical,
  // Object.keys(canonical).sort())` replacer applied to nested objects too, so
  // nested fields (selectedPath/expectedInputs/expectedOutputs/requesterIdentity)
  // were silently dropped from the signed form.
  return canonicalJson(canonical);
}

// ─── Response creation ─────────────────────────────────────────────────────

export interface CreateSigningResponseConfig {
  requestId: string;
  status: 'approved' | 'rejected' | 'needs-information';
  signerIdentityId: string;
  actingAddress: string;
  role: string;
  signature?: string;
  identityProof?: SignedIdentityClaim;
  approvalEvidence?: string;
  reason?: string;
}

export function createSigningResponse(config: CreateSigningResponseConfig): PolicySigningResponse {
  const now = Date.now();
  const responseId = `resp-${bytesToHex(sha3_256(new TextEncoder().encode(
    `${config.requestId}:${config.signerIdentityId}:${config.role}:${config.status}:${now}`
  ))).slice(0, 16)}`;

  return {
    requestId: config.requestId,
    responseId,
    status: config.status,
    signerIdentityId: config.signerIdentityId,
    actingAddress: config.actingAddress,
    role: config.role,
    signature: config.signature,
    identityProof: config.identityProof,
    approvalEvidence: config.approvalEvidence,
    reason: config.reason,
    signedAt: now,
  };
}

// ─── Response collection ───────────────────────────────────────────────────

/** RFC-018 P1-2: canonical bytes a signer signs for a response. */
function canonicalResponseBytes(response: PolicySigningResponse): Uint8Array {
  return new TextEncoder().encode(
    canonicalJson({
      requestId: response.requestId,
      responseId: response.responseId,
      status: response.status,
      signerIdentityId: response.signerIdentityId,
      actingAddress: response.actingAddress,
      role: response.role,
      signedAt: response.signedAt,
    }),
  );
}

function defaultResponseVerifier(
  message: Uint8Array,
  signatureHex: string,
  subjectPkd: string,
): boolean {
  try {
    return wotsVerifyDigest(
      hexToBytes(signatureHex.replace(/^0x/i, '')),
      message,
      hexToBytes(subjectPkd.replace(/^0x/i, '')),
    );
  } catch {
    return false;
  }
}

export interface SigningRoundResult {
  complete: boolean;
  signatures: Record<string, string>;
  approved: PolicySigningResponse[];
  rejected: PolicySigningResponse[];
  needsInfo: PolicySigningResponse[];
  pending: string[];
  errors: string[];
}

export function collectSigningResponses(
  requiredRoles: string[],
  responses: PolicySigningResponse[],
  options?: {
    requestId?: string;
    allowOneSignerMultipleRoles?: boolean;
    /** RFC-018 P1-2: role → authorized signer public-key digest (from the manifest). */
    roleKeys?: Record<string, string>;
    signatureVerifier?: (message: Uint8Array, signatureHex: string, subjectPkd: string) => boolean;
  },
): SigningRoundResult {
  const signatures: Record<string, string> = {};
  const approved: PolicySigningResponse[] = [];
  const rejected: PolicySigningResponse[] = [];
  const needsInfo: PolicySigningResponse[] = [];
  const pending: string[] = [];
  const errors: string[] = [];

  const respondedRoles = new Set<string>();
  const signersSeen = new Set<string>();
  const responseKeys = new Set<string>();

  for (const resp of responses) {
    const responseKey = `${resp.requestId}:${resp.signerIdentityId}:${resp.role}`;
    if (responseKeys.has(responseKey)) {
      errors.push(`Duplicate response from ${resp.signerIdentityId} for role ${resp.role}`);
      continue;
    }
    responseKeys.add(responseKey);

    if (options?.requestId && resp.requestId !== options.requestId) {
      errors.push(`Response requestId ${resp.requestId} does not match expected ${options.requestId}`);
      continue;
    }

    if (!options?.allowOneSignerMultipleRoles && signersSeen.has(resp.signerIdentityId)) {
      errors.push(`Signer ${resp.signerIdentityId} already responded for another role`);
      continue;
    }
    signersSeen.add(resp.signerIdentityId);

    respondedRoles.add(resp.role);

    if (resp.status === 'approved' && resp.signature) {
      // RFC-020 P1-2: role keys are mandatory; an approved signature is only
      // counted once it verifies against the authorized key for that role.
      if (!options?.roleKeys) {
        errors.push(`No role keys supplied to verify the signature for role ${resp.role}`);
        continue;
      }
      const pkd = options.roleKeys[resp.role];
      if (!pkd) {
        errors.push(`No authorized key for role ${resp.role}`);
        continue;
      }
      const verify = options.signatureVerifier ?? defaultResponseVerifier;
      if (!verify(canonicalResponseBytes(resp), resp.signature, pkd)) {
        errors.push(`Invalid signature for role ${resp.role}`);
        continue;
      }
      signatures[resp.role] = resp.signature;
      approved.push(resp);
    } else if (resp.status === 'rejected') {
      rejected.push(resp);
    } else {
      needsInfo.push(resp);
    }
  }

  for (const role of requiredRoles) {
    if (!respondedRoles.has(role)) {
      pending.push(role);
    }
  }

  if (rejected.length > 0) {
    errors.push(`${rejected.length} response(s) rejected`);
  }

  // RFC-016 hardening: completion requires an approved signature for *every*
  // required role. Counting signatures (possibly from unrelated roles) let a
  // required role be absent while the round still reported complete.
  const missingRequired = requiredRoles.filter((role) => !(role in signatures));
  if (missingRequired.length > 0) {
    errors.push(`Missing required role signature(s): ${missingRequired.join(', ')}`);
  }

  return {
    complete: missingRequired.length === 0 && errors.length === 0,
    signatures,
    approved,
    rejected,
    needsInfo,
    pending,
    errors,
  };
}

// ─── Witness assembly ──────────────────────────────────────────────────────

/**
 * Build a recursive MAST witness plan from collected signatures and
 * disclosed scripts. The plan describes what the witness should contain;
 * use materializeRecursiveWitness() from @totemsdk/recursive-mast/kissvm
 * to produce the canonical KISSVM ScriptWitness.
 *
 * @param selectedPath - The policy path from anchor to action.
 * @param disclosedScripts - The disclosed MAST branch scripts.
 * @param collectedSignatures - Signatures by role.
 * @returns A witness plan (mastBranches + signatures) ready for materialization.
 */
export function buildRecursiveWitnessPlan(
  selectedPath: PolicyPathDescriptor,
  disclosedScripts: ScriptDisclosure[],
  collectedSignatures: Map<string, string> | Record<string, string>,
  roleKeys?: Record<string, string>,
): { mastBranches: Map<string, string>; signatures: Map<string, string>; scriptProofs: ScriptProof[] } {
  void selectedPath;
  const mastBranches = new Map<string, string>();
  for (const ds of disclosedScripts) {
    mastBranches.set(ds.scriptHash, ds.script);
  }

  // RFC-016: carry canonical ScriptProofs (script + MMR proof + the root it is
  // proven against). A disclosure without a policy root cannot produce a
  // verifiable proof, so fail closed rather than silently dropping it.
  const missingRoot = disclosedScripts.find((ds) => typeof ds.policyRoot !== 'string' || ds.policyRoot.length === 0);
  if (missingRoot) {
    throw new Error(`buildRecursiveWitnessPlan: disclosure for ${missingRoot.scriptHash} has no policyRoot`);
  }
  const scriptProofs: ScriptProof[] = disclosedScripts.map((ds) => ({
    script: ds.script,
    proofHex: ds.mmrProof,
    address: ds.policyRoot,
  }));

  // RFC-020 P2-8: a witness signature must be keyed by the signer's actual
  // public-key digest (what SIGNEDBY verifies), not the role string. Translate
  // role → signature using the manifest's role → key map when supplied.
  const normalizedRoleKeys = roleKeys
    ? Object.fromEntries(Object.entries(roleKeys).map(([role, key]) => [role, key.replace(/^0x/i, '').toLowerCase()]))
    : undefined;
  const entries: Array<[string, string]> = collectedSignatures instanceof Map
    ? [...collectedSignatures.entries()]
    : Object.entries(collectedSignatures);
  const signatures = new Map<string, string>();
  for (const [role, sig] of entries) {
    const pkd = normalizedRoleKeys?.[role];
    if (normalizedRoleKeys && !pkd) {
      throw new Error(`buildRecursiveWitnessPlan: no authorized key for signature role '${role}'`);
    }
    const key = (pkd ?? role).replace(/^0x/i, '').toLowerCase();
    signatures.set(key, sig.replace(/^0x/i, '').toLowerCase());
  }

  return { mastBranches, signatures, scriptProofs };
}

/**
 * Verify a signing request before signing it.
 *
 * A signer's software should:
 *   1. Resolve the current policy manifest.
 *   2. Check the anchor coin and current policy epoch.
 *   3. Verify that the supplied branch belongs to the correct root.
 *   4. Simulate the transaction.
 *   5. Inspect expected outputs and state changes.
 *   6. Verify the firmware or action manifest.
 *   7. Confirm that the request genuinely requires their role.
 *
 * @returns { valid, reason } — whether the request passes verification.
 */
export interface SigningRequestVerificationOptions {
  currentEpoch: number;
  trustRequester: boolean;
  now?: number;
  anchorCoin?: {
    coinId: string;
    policyRoot: string;
    epoch: number;
    manifestHash: string;
  };
  policyManifest?: {
    policyRoot: string;
    version: number;
    epoch: number;
    actions: Array<{ action: string; requiredRoles: string[] }>;
  };
  /**
   * RFC-018 P1-1: verify a disclosed branch against the policy root it claims.
   * The full disclosure is passed last so a verifier can re-check the script
   * hash and the MMR proof; `defaultBranchVerifier` does exactly that.
   */
  branchVerifier?: (scriptHash: string, policyRoot: string, disclosure: ScriptDisclosure) => boolean;
  /**
   * RFC-018 P1-1: verify the requester's signature over the canonical request
   * bytes. Defaults to WOTS verification against `requesterIdentity.subjectPkd`.
   */
  requesterSignatureVerifier?: (message: Uint8Array, signatureHex: string, subjectPkd: string) => boolean;
  /** RFC-018 P1-1: actual transaction outputs, compared against `expectedOutputs`. */
  actualOutputs?: ExpectedOutput[];
  replayStore?: SigningReplayStore;
  currentBlock?: number;
  transactionDigestVerifier?: (template: Uint8Array, digest: string) => boolean;
}

/**
 * RFC-018 P1-1: replay ledger a signer consults before signing the same
 * `requestId` twice. `markProcessed` is called by the signer once the request
 * has actually been signed.
 */
export interface SigningReplayStore {
  hasBeenProcessed(requestId: string): boolean;
  markProcessed(requestId: string): void;
}

/**
 * Minimal synchronous key-value port for a durable replay ledger.
 * `SyncSqliteStore` from `@totemsdk/storage/sqlite-sync` satisfies it (as do
 * any `has`/`set` adapters with a synchronous contract), so the ledger lives in
 * `@totemsdk/storage` instead of process memory.
 */
export interface SigningReplayKeyValuePort {
  has(key: string): boolean;
  set(key: string, value: unknown): void;
}

export interface SigningRequestVerificationReport {
  valid: boolean;
  checks: {
    notExpired: boolean;
    epochCurrent: boolean;
    requesterTrusted: boolean;
    requesterSignature?: boolean;
    digestPresent: boolean;
    digestMatchesTemplate?: boolean;
    scriptsBelongToRoots?: boolean;
    disclosedScriptContent?: boolean;
    pathStartsAtAnchor?: boolean;
    roleRequired?: boolean;
    outputsMatch?: boolean;
    notReplayed?: boolean;
  };
  errors: string[];
}

/**
 * RFC-018 P1-1: default requester-signature verifier (WOTS over the canonical
 * request bytes, keyed by the identity claim's subject public-key digest).
 */
function defaultRequesterSignatureVerifier(
  message: Uint8Array,
  signatureHex: string,
  subjectPkd: string,
): boolean {
  try {
    const sig = hexToBytes(signatureHex.replace(/^0x/i, ''));
    const pkd = hexToBytes(subjectPkd.replace(/^0x/i, ''));
    return wotsVerifyDigest(sig, message, pkd);
  } catch {
    return false;
  }
}

export function verifySigningRequest(
  request: PolicySigningRequest,
  options: SigningRequestVerificationOptions,
): SigningRequestVerificationReport {
  const errors: string[] = [];
  const checks: SigningRequestVerificationReport['checks'] = {
    notExpired: true,
    epochCurrent: true,
    requesterTrusted: true,
    digestPresent: true,
  };

  if (options.now && options.now > request.expiresAt) {
    checks.notExpired = false;
    errors.push('Request has expired');
  }

  if (request.policyEpoch < options.currentEpoch) {
    checks.epochCurrent = false;
    errors.push(`Policy epoch ${request.policyEpoch} is behind current epoch ${options.currentEpoch}`);
  }

  if (!options.trustRequester) {
    checks.requesterTrusted = false;
    errors.push('Requester identity not trusted');
  }

  if (!request.transactionDigest || request.transactionDigest.length === 0) {
    checks.digestPresent = false;
    errors.push('Missing transaction digest');
  }

  // RFC-018 P1-1: the request must be signed by the claimed requester.
  {
    const verify = options.requesterSignatureVerifier ?? defaultRequesterSignatureVerifier;
    const sig = request.requesterSignature;
    const pkd = request.requesterIdentity?.subjectPkd;
    if (!sig || !pkd) {
      checks.requesterSignature = false;
      errors.push('Missing requester signature or subject public key');
    } else {
      const message = new TextEncoder().encode(canonicalRequest(request));
      const ok = verify(message, sig, pkd);
      checks.requesterSignature = ok;
      if (!ok) errors.push('Requester signature is invalid');
    }
  }

  if (options.transactionDigestVerifier && request.transactionTemplate && request.transactionDigest) {
    const digestMatches = options.transactionDigestVerifier(
      request.transactionTemplate,
      request.transactionDigest,
    );
    checks.digestMatchesTemplate = digestMatches;
    if (!digestMatches) {
      errors.push('Transaction digest does not match transaction template');
    }
  }

  if (options.anchorCoin) {
    if (request.policyEpoch !== options.anchorCoin.epoch) {
      checks.epochCurrent = false;
      errors.push(`Policy epoch ${request.policyEpoch} does not match anchor coin epoch ${options.anchorCoin.epoch}`);
    }
    // RFC-018 P1-1: the selected path must start at the anchor's policy root.
    const norm = (h: string) => h.replace(/^0x/i, '').toLowerCase();
    const roots = request.selectedPath?.roots ?? [];
    const pathRoot = roots[0] ?? request.selectedPath?.executionRoot;
    const startsAtAnchor = !!pathRoot && norm(pathRoot) === norm(options.anchorCoin.policyRoot);
    checks.pathStartsAtAnchor = startsAtAnchor;
    if (!startsAtAnchor) {
      errors.push('Selected path does not start at the anchor policy root');
    }
  }

  if (options.policyManifest) {
    const action = options.policyManifest.actions.find(a => a.action === request.action);
    if (!action) {
      // RFC-018 P1-1: fail closed on an action the manifest does not define.
      checks.roleRequired = false;
      errors.push(`Unknown action "${request.action}"`);
    } else if (!action.requiredRoles.includes(request.requestedRole)) {
      checks.roleRequired = false;
      errors.push(`Role "${request.requestedRole}" is not required for action "${request.action}"`);
    } else {
      checks.roleRequired = true;
    }
  }

  if (options.branchVerifier) {
    // RFC-018 P1-1: verify each disclosure against *its own* policy root.
    const allScriptsValid = request.disclosedScripts.every(ds =>
      options.branchVerifier!(ds.scriptHash, ds.policyRoot, ds),
    );
    checks.scriptsBelongToRoots = allScriptsValid;
    if (!allScriptsValid) {
      errors.push('One or more disclosed scripts do not belong to the stated roots');
    }
  }

  // RFC-020 RM-SIGN-001: the disclosed script content must hash to its claimed
  // scriptHash (the request binds full content, not only the hash).
  {
    const norm = (h: string) => h.replace(/^0x/i, '').toLowerCase();
    const mismatch = request.disclosedScripts.find(
      ds => norm(computeCanonicalScriptHash(ds.script)) !== norm(ds.scriptHash),
    );
    checks.disclosedScriptContent = mismatch === undefined;
    if (mismatch) {
      errors.push(
        `Disclosed script does not hash to its scriptHash (${mismatch.scriptHash.slice(0, 16)}…)`,
      );
    }
  }

  if (options.actualOutputs) {
    // RFC-018 P1-1: compare expected vs actual outputs.
    const match =
      canonicalJson(request.expectedOutputs ?? []) === canonicalJson(options.actualOutputs);
    checks.outputsMatch = match;
    if (!match) errors.push('Expected outputs do not match actual outputs');
  }

  if (options.replayStore) {
    const replayed = options.replayStore.hasBeenProcessed(request.requestId);
    checks.notReplayed = !replayed;
    if (replayed) {
      errors.push('Request has already been processed');
    }
  }

  return {
    valid: errors.length === 0,
    checks,
    errors,
  };
}

// ─── Defaults a real signer supplies ───────────────────────────────────────

const normalizeHex = (value: string): string => value.replace(/^0x/i, '').toLowerCase();

/**
 * RFC-018 P1-1 / RFC-020 RM-SIGN-001 default branch verifier: the disclosed
 * script must hash to the claimed `scriptHash` *and* its MMR proof must resolve
 * to the claimed `policyRoot`. Fails closed on a missing proof, a re-hashed
 * script, or a proof for a different leaf.
 */
export function defaultBranchVerifier(
  scriptHash: string,
  policyRoot: string,
  disclosure: ScriptDisclosure,
): boolean {
  if (!scriptHash || !policyRoot || !disclosure) return false;
  if (normalizeHex(computeCanonicalScriptHash(disclosure.script)) !== normalizeHex(scriptHash)) return false;
  if (!disclosure.mmrProof) return false;
  // `verifyScriptMembership` compares the computed root as upper-case hex.
  const root = policyRoot.replace(/^0x/i, '').toUpperCase();
  return verifyScriptMembership(disclosure.script, disclosure.mmrProof, root).valid;
}

/**
 * RFC-018 P1-1 default digest verifier: the request's `transactionDigest` must
 * be `sha3_256(transactionTemplate)` — the same digest the signer's WOTS
 * signature is bound to.
 */
export function defaultTransactionDigestVerifier(template: Uint8Array, digest: string): boolean {
  if (!template || !digest) return false;
  try {
    return normalizeHex(bytesToHex(sha3_256(template))) === normalizeHex(digest);
  } catch {
    return false;
  }
}

const REPLAY_NAMESPACE = 'totem-recursive-mast:signing-replay:v1:';

/** Process-local replay ledger; use `replayPort` for a durable one. */
function memoryReplayLedger(): SigningReplayStore {
  const processed = new Set<string>();
  return {
    hasBeenProcessed: (requestId) => processed.has(requestId),
    markProcessed: (requestId) => {
      processed.add(requestId);
    },
  };
}

/** Replay ledger persisted through a `@totemsdk/storage` synchronous adapter. */
function storageReplayLedger(
  port: SigningReplayKeyValuePort,
  namespace: string = REPLAY_NAMESPACE,
): SigningReplayStore {
  const key = (requestId: string): string => `${namespace}${requestId}`;
  return {
    hasBeenProcessed: (requestId) => port.has(key(requestId)),
    markProcessed: (requestId) => {
      port.set(key(requestId), { requestId, processedAt: Date.now() });
    },
  };
}

export interface CreateSigningRequestVerifierConfig
  extends Omit<SigningRequestVerificationOptions, 'branchVerifier' | 'transactionDigestVerifier'> {
  /** Override the default MMR/hash branch verifier. */
  branchVerifier?: (scriptHash: string, policyRoot: string, disclosure: ScriptDisclosure) => boolean;
  /** Override the default `sha3_256(template)` digest verifier. */
  transactionDigestVerifier?: (template: Uint8Array, digest: string) => boolean;
  /**
   * Durable replay ledger port — pass a `SyncSqliteStore` from
   * `@totemsdk/storage/sqlite-sync` to survive restarts. Defaults to a
   * process-local ledger.
   */
  replayPort?: SigningReplayKeyValuePort;
  /** Key prefix for a `replayPort` ledger. */
  replayNamespace?: string;
}

/** A signer-side request verifier with the package's own defaults wired in. */
export interface SigningRequestVerifier {
  verify(request: PolicySigningRequest): SigningRequestVerificationReport;
  /** Record a request the signer has signed, so a replay is rejected. */
  markProcessed(requestId: string): void;
}

/**
 * Build a signer-side verifier that supplies every optional control
 * `verifySigningRequest` accepts:
 *
 *  - `branchVerifier` — the package's own MMR + script-hash check;
 *  - `transactionDigestVerifier` — `sha3_256(transactionTemplate)`;
 *  - `replayStore` — a ledger over `replayPort` (`@totemsdk/storage`) or a
 *    process-local one.
 *
 * The verifier is not the authority: it only decides whether the signer should
 * sign. Call `markProcessed` once the signer has actually signed.
 */
export function createSigningRequestVerifier(
  config: CreateSigningRequestVerifierConfig,
): SigningRequestVerifier {
  const { replayPort, replayNamespace, ...options } = config;
  const replayLedger: SigningReplayStore = options.replayStore
    ?? (replayPort ? storageReplayLedger(replayPort, replayNamespace) : memoryReplayLedger());
  const resolved: SigningRequestVerificationOptions = {
    ...options,
    branchVerifier: options.branchVerifier ?? defaultBranchVerifier,
    transactionDigestVerifier: options.transactionDigestVerifier ?? defaultTransactionDigestVerifier,
    replayStore: replayLedger,
  };
  return {
    verify: (request) => verifySigningRequest(request, resolved),
    markProcessed: (requestId) => replayLedger.markProcessed(requestId),
  };
}