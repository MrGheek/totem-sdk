/**
 * Anchoring contracts for @totemsdk/proof.
 *
 * The proof envelope is chain-neutral. This package owns the lifecycle around
 * it: an anchor intent, a durable journal record, and a provider that talks to
 * a hosted or native backend. It does not sign proofs and does not construct
 * chain transactions itself.
 */

import type { AnchorRef, SignedProof } from '@totemsdk/proof';

/** Dedicated proof-anchor coin class. See docs/STATE-PORT-REGISTRY.md. */
export const PROOF_ANCHOR_PORT = 0;
export const PROOF_ANCHOR_BAND = {
  id: 'proof-anchor',
  coinClass: 'proof-anchor',
  from: 0,
  to: 0,
} as const;

export interface FinalityPolicy {
  /** Confirmations required before an anchor is reported confirmed. */
  minConfirmations: number;
  /** Provider submission timeout. */
  timeoutMs: number;
  /** How long a confirmed anchor remains reorg-observable. */
  reorgWindowBlocks: number;
}

export const DEFAULT_FINALITY: FinalityPolicy = {
  minConfirmations: 3,
  timeoutMs: 5 * 60_000,
  reorgWindowBlocks: 20,
};

export type AnchorStatus =
  | 'draft'
  | 'submitting'
  | 'submitted'
  | 'confirmed'
  | 'failed'
  | 'ambiguous'
  | 'reorged';

export interface AnchorError {
  code: string;
  message: string;
}

export interface AnchorIntent {
  anchorId: string;
  proofId: string;
  commitment: string;
  provider: string;
  chainId: string;
  port: number;
  address?: string;
  amount?: string;
  /** Stable key: commitment + provider + chain + caller scope. */
  idempotencyKey: string;
  /** Present when this anchor commits a Merkle batch root. */
  batch?: AnchorBatch;
  createdAt: number;
  expiresAt?: number;
}

export interface AnchorRecord {
  anchorId: string;
  proofId: string;
  commitment: string;
  provider: string;
  chainId: string;
  port: number;
  idempotencyKey: string;
  status: AnchorStatus;
  createdAt: number;
  batchId?: string;
  root?: string;
  leafCount?: number;
  txId?: string;
  block?: number;
  confirmations?: number;
  explorerUrl?: string;
  anchorRef?: AnchorRef;
  attempts: number;
  submissionWorker?: string;
  submissionLeaseUntil?: number;
  submittedAt?: number;
  confirmedAt?: number;
  lastCheckedAt?: number;
  error?: AnchorError;
}

export interface AnchorSubmission {
  txId: string;
  explorerUrl?: string;
  anchorRef?: AnchorRef;
  submittedAt: number;
}

export interface AnchorCheck {
  status: 'pending' | 'confirmed' | 'failed' | 'reorged';
  txId?: string;
  block?: number;
  confirmations?: number;
  confirmedAt?: number;
  explorerUrl?: string;
  error?: AnchorError;
}

export interface AnchorVerification {
  valid: boolean;
  status: AnchorStatus;
  provider: string;
  commitmentMatches: boolean;
  txId?: string;
  reason?: string;
}

export interface AnchorProviderCapabilities {
  submit: boolean;
  check: boolean;
  verify: boolean;
  batch: boolean;
  native: boolean;
}

/**
 * Hosted (Integritas) and native-node adapters implement this. The adapter may
 * use @totemsdk/chain-provider and @totemsdk/tx-builder, but those dependencies
 * stay outside @totemsdk/proof and @totemsdk/proofgraph.
 */
export interface AnchorProvider {
  readonly id: string;
  readonly capabilities: AnchorProviderCapabilities;
  submit(intent: AnchorIntent): Promise<AnchorSubmission>;
  check(record: AnchorRecord, finality?: FinalityPolicy): Promise<AnchorCheck>;
  verify(record: AnchorRecord): Promise<AnchorVerification>;
  /** Resolve a submission whose outcome is unknown (crash/timeout) without a txId. */
  checkIntent?(intent: AnchorIntent): Promise<AnchorCheck | null>;
}

/**
 * Durable journal contract. The first adapter implements this over
 * @totemsdk/storage; a memory implementation exists for tests and previews.
 */
export interface AnchorJournal {
  saveIntent(intent: AnchorIntent): Promise<void>;
  getIntent(anchorId: string): Promise<AnchorIntent | null>;
  saveRecord(record: AnchorRecord): Promise<void>;
  getRecord(anchorId: string): Promise<AnchorRecord | null>;
  getByProofId(proofId: string): Promise<AnchorRecord | null>;
  getByIdempotencyKey(idempotencyKey: string): Promise<AnchorRecord | null>;
  listByStatus(status: AnchorStatus, limit?: number): Promise<AnchorRecord[]>;
  /** Lease the oldest draft/submitted record for a worker. */
  claimNext(workerId: string, leaseMs: number, now?: number): Promise<AnchorRecord | null>;
  /** Atomically move a draft/failed record to `submitting` before provider I/O. */
  claimSubmission(anchorId: string, workerId: string, leaseMs: number, now?: number): Promise<AnchorRecord | null>;
  release(anchorId: string): Promise<void>;
  /** Repair indexes / expire stale leases after a crash. */
  recover?(now?: number): Promise<unknown>;
}

export interface AnchorBatchLeaf {
  anchorId: string;
  proofId: string;
  commitment: string;
  digest: string;
}

export interface AnchorBatchProofStep {
  hash: string;
  position: 'left' | 'right';
}

export interface AnchorBatchProof {
  proofId: string;
  leaf: AnchorBatchLeaf;
  siblings: AnchorBatchProofStep[];
  valid: boolean;
}

export interface AnchorBatch {
  batchId: string;
  root: string;
  leaves: AnchorBatchLeaf[];
  proofs: AnchorBatchProof[];
  provider: string;
  chainId: string;
  port: number;
  createdAt: number;
  /** Canonical leaf payload size, enforced against maxBatchBytes. */
  bytes: number;
}

export interface AnchorServiceOptions {
  provider: AnchorProvider;
  journal: AnchorJournal;
  chainId?: string;
  port?: number;
  address?: string;
  amount?: string;
  finality?: FinalityPolicy;
  /** Lease for the provider-submit critical section. Default 30s. */
  submissionLeaseMs?: number;
  workerId?: string;
  now?: () => number;
}

export interface AnchorCreateOptions {
  chainId?: string;
  port?: number;
  address?: string;
  amount?: string;
  scope?: string;
  /** Maximum proofs in one Merkle batch. Default 256. */
  maxBatchSize?: number;
  /** Maximum canonical leaf payload bytes in one batch. Default 256 KiB. */
  maxBatchBytes?: number;
}

export interface AnchorCounts {
  draft: number;
  submitting: number;
  submitted: number;
  confirmed: number;
  failed: number;
  ambiguous: number;
  reorged: number;
}

export interface AnchorLatencySummary {
  count: number;
  p50: number;
  p95: number;
  max: number;
}

/**
 * Operational snapshot. `truncated` is true when a status index exceeded the
 * per-status sample limit, so counts are lower bounds.
 */
export interface AnchorMetrics {
  total: number;
  counts: AnchorCounts;
  pending: number;
  /** Age of the oldest non-confirmed record at snapshot time. */
  oldestPendingAgeMs: number;
  confirmedLatencyMs?: AnchorLatencySummary;
  ambiguous: number;
  reorged: number;
  failed: number;
  /** Records carrying a provider error, by provider id. */
  providerErrors: Record<string, number>;
  byProvider: Record<string, number>;
  truncated: boolean;
  sampledAt: number;
}

export type { SignedProof };
