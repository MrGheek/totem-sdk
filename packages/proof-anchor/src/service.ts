import { createAnchorCommitment, verifyProof } from '@totemsdk/proof';
import { createAnchorIntent } from './intent.js';
import { createAnchorBatch, createAnchorBatchIntent, verifyAnchorBatchInclusion } from './batch.js';
import { AnchorProviderError } from './resilience.js';
import {
  DEFAULT_FINALITY,
  type AnchorBatch,
  type AnchorCounts,
  type AnchorCreateOptions,
  type AnchorIntent,
  type AnchorLatencySummary,
  type AnchorMetrics,
  type AnchorStatus,
  type AnchorJournal,
  type AnchorProvider,
  type AnchorRecord,
  type AnchorServiceOptions,
  type AnchorVerification,
  type FinalityPolicy,
} from './types.js';

/**
 * Proof anchor lifecycle. Chain access is entirely delegated to the injected
 * provider; the service only enforces journal state transitions.
 */
export class AnchorService {
  private readonly provider: AnchorProvider;
  private readonly journal: AnchorJournal;
  private readonly finality: FinalityPolicy;
  private readonly now: () => number;
  private readonly defaults: AnchorCreateOptions;
  private readonly submissionLeaseMs: number;
  private readonly workerId: string;

  constructor(options: AnchorServiceOptions) {
    this.provider = options.provider;
    this.journal = options.journal;
    this.finality = options.finality ?? DEFAULT_FINALITY;
    this.now = options.now ?? Date.now;
    this.submissionLeaseMs = options.submissionLeaseMs ?? 30_000;
    this.workerId = options.workerId ?? 'anchor-service';
    this.defaults = {
      chainId: options.chainId,
      port: options.port,
      address: options.address,
      amount: options.amount,
    };
  }

  async create(
    proof: Parameters<typeof createAnchorCommitment>[0],
    options: AnchorCreateOptions = {},
  ): Promise<AnchorRecord> {
    const checked = verifyProof(proof);
    if (!checked.valid) throw new Error(`proof-anchor: invalid proof (${checked.reason ?? 'unknown'})`);
    const intent = createAnchorIntent(proof, this.provider.id, {
      ...this.defaults,
      ...options,
    });
    const existing = await this.journal.getByIdempotencyKey(intent.idempotencyKey);
    if (existing) return existing;

    const record: AnchorRecord = {
      anchorId: intent.anchorId,
      proofId: intent.proofId,
      commitment: intent.commitment,
      provider: intent.provider,
      chainId: intent.chainId,
      port: intent.port,
      idempotencyKey: intent.idempotencyKey,
      status: 'draft',
      createdAt: this.now(),
      attempts: 0,
    };
    await this.journal.saveIntent(intent);
    await this.journal.saveRecord(record);
    return record;
  }

  async createBatch(
    proofs: Parameters<typeof createAnchorBatch>[0],
    options: AnchorCreateOptions = {},
  ): Promise<{ batch: AnchorBatch; record: AnchorRecord }> {
    const batch = createAnchorBatch(proofs, this.provider.id, { ...this.defaults, ...options });
    const intent = createAnchorBatchIntent(batch, { ...this.defaults, ...options });
    const existing = await this.journal.getByIdempotencyKey(intent.idempotencyKey);
    if (existing) {
      const existingIntent = await this.journal.getIntent(existing.anchorId);
      return { batch: existingIntent?.batch ?? batch, record: existing };
    }
    const record: AnchorRecord = {
      anchorId: intent.anchorId,
      proofId: intent.proofId,
      commitment: intent.commitment,
      provider: intent.provider,
      chainId: intent.chainId,
      port: intent.port,
      idempotencyKey: intent.idempotencyKey,
      status: 'draft',
      createdAt: this.now(),
      batchId: batch.batchId,
      root: batch.root,
      leafCount: batch.leaves.length,
      attempts: 0,
    };
    await this.journal.saveIntent(intent);
    await this.journal.saveRecord(record);
    return { batch, record };
  }

  async submit(anchorId: string): Promise<AnchorRecord> {
    const record = await this.requireRecord(anchorId);
    if (record.status === 'confirmed') return record;
    if (record.status === 'submitted' && record.txId) return record;
    const intent = await this.requireIntent(anchorId);

    // Persist the submitting claim before touching the provider. A crash after
    // this point leaves an expiring lease, which recover() escalates to
    // `ambiguous` rather than silently resubmitting.
    const claimed = await this.journal.claimSubmission(
      anchorId,
      this.workerId,
      this.submissionLeaseMs,
      this.now(),
    );
    if (!claimed) {
      const current = await this.requireRecord(anchorId);
      if (current.status === 'confirmed' || (current.status === 'submitted' && current.txId)) return current;
      if (current.status === 'submitting') {
        throw new Error(`proof-anchor: submission already in progress for ${anchorId}`);
      }
      if (current.status === 'ambiguous') {
        throw new Error(`proof-anchor: ambiguous submission for ${anchorId}; reconcile required`);
      }
      throw new Error(`proof-anchor: submission could not be claimed for ${anchorId}`);
    }

    try {
      const submission = await this.provider.submit(intent);
      const submitted: AnchorRecord = {
        ...claimed,
        status: 'submitted',
        txId: submission.txId,
        submittedAt: submission.submittedAt,
        submissionLeaseUntil: undefined,
        submissionWorker: undefined,
        ...(submission.explorerUrl ? { explorerUrl: submission.explorerUrl } : {}),
        ...(submission.anchorRef ? { anchorRef: submission.anchorRef } : {}),
        error: undefined,
      };
      await this.journal.saveRecord(submitted);
      await this.journal.release(anchorId);
      return submitted;
    } catch (error) {
      // A circuit-open rejection happens before provider I/O: the submission
      // definitely did not happen, so it is retryable, not ambiguous.
      if (error instanceof AnchorProviderError && error.code === 'PROVIDER_CIRCUIT_OPEN') {
        const failed: AnchorRecord = {
          ...claimed,
          status: 'failed',
          submissionLeaseUntil: undefined,
          submissionWorker: undefined,
          error: { code: error.code, message: error.message },
        };
        await this.journal.saveRecord(failed);
        await this.journal.release(anchorId);
        return failed;
      }
      // Otherwise the provider may have accepted before failing. Never retry blindly.
      const ambiguous: AnchorRecord = {
        ...claimed,
        status: 'ambiguous',
        submissionLeaseUntil: undefined,
        submissionWorker: undefined,
        error: { code: 'AMBIGUOUS_SUBMIT', message: String((error as Error)?.message ?? error) },
      };
      await this.journal.saveRecord(ambiguous);
      await this.journal.release(anchorId);
      return ambiguous;
    }
  }

  /**
   * Resolve an ambiguous submission through a provider lookup. Without a
   * provider checkIntent, the record stays ambiguous and must be reconciled by
   * an operator; the service never auto-resubmits it.
   */
  async reconcile(anchorId: string): Promise<AnchorRecord> {
    const record = await this.requireRecord(anchorId);
    if (record.status !== 'ambiguous') return record;
    if (!this.provider.checkIntent) {
      throw new Error(`proof-anchor: provider ${this.provider.id} cannot resolve ambiguous submissions`);
    }
    const intent = await this.requireIntent(anchorId);
    const check = await this.provider.checkIntent(intent);
    if (!check) return record;
    if (check.status === 'failed') {
      const failed: AnchorRecord = {
        ...record,
        status: 'failed',
        error: check.error ?? { code: 'SUBMIT_FAILED', message: 'provider reports failure' },
      };
      await this.journal.saveRecord(failed);
      return failed;
    }
    if (check.status === 'reorged') {
      const reorged: AnchorRecord = { ...record, status: 'reorged' };
      await this.journal.saveRecord(reorged);
      return reorged;
    }
    if (check.status === 'pending' && !check.txId) return record;
    const next: AnchorRecord = {
      ...record,
      status: check.status === 'confirmed' ? 'confirmed' : 'submitted',
      ...(check.txId ? { txId: check.txId } : {}),
      ...(check.block !== undefined ? { block: check.block } : {}),
      ...(check.confirmations !== undefined ? { confirmations: check.confirmations } : {}),
      ...(check.confirmedAt !== undefined ? { confirmedAt: check.confirmedAt } : {}),
      ...(check.explorerUrl ? { explorerUrl: check.explorerUrl } : {}),
      error: undefined,
    };
    await this.journal.saveRecord(next);
    return next;
  }

  async check(anchorId: string): Promise<AnchorRecord> {
    const record = await this.requireRecord(anchorId);
    if (!record.txId) return record;
    const check = await this.provider.check(record, this.finality);
    // A confirmed anchor only moves back for an explicit reorg observation.
    if (record.status === 'confirmed' && check.status !== 'reorged') return record;
    const next: AnchorRecord = {
      ...record,
      status: check.status === 'confirmed' ? 'confirmed' : check.status === 'reorged' ? 'reorged' : check.status === 'failed' ? 'failed' : 'submitted',
      lastCheckedAt: this.now(),
      ...(check.txId ? { txId: check.txId } : {}),
      ...(check.block !== undefined ? { block: check.block } : {}),
      ...(check.confirmations !== undefined ? { confirmations: check.confirmations } : {}),
      ...(check.status === 'confirmed'
        ? { confirmedAt: check.confirmedAt ?? record.confirmedAt ?? this.now() }
        : {}),
      ...(check.explorerUrl ? { explorerUrl: check.explorerUrl } : {}),
      ...(check.error ? { error: check.error } : { error: undefined }),
    };
    await this.journal.saveRecord(next);
    return next;
  }

  /**
   * Operational snapshot over the journal. Counts are lower bounds when a
   * status index exceeds `limitPerStatus` (reported via `truncated`).
   */
  async metrics(options: { now?: number; limitPerStatus?: number } = {}): Promise<AnchorMetrics> {
    const now = options.now ?? this.now();
    const limit = options.limitPerStatus ?? 1_000;
    const statuses: AnchorStatus[] = [
      'draft',
      'submitting',
      'submitted',
      'confirmed',
      'failed',
      'ambiguous',
      'reorged',
    ];
    const counts: AnchorCounts = {
      draft: 0,
      submitting: 0,
      submitted: 0,
      confirmed: 0,
      failed: 0,
      ambiguous: 0,
      reorged: 0,
    };
    const records: AnchorRecord[] = [];
    let truncated = false;
    for (const status of statuses) {
      const rows = await this.journal.listByStatus(status, limit);
      counts[status] = rows.length;
      if (rows.length >= limit) truncated = true;
      records.push(...rows);
    }
    const byProvider: Record<string, number> = {};
    const providerErrors: Record<string, number> = {};
    let oldestPendingAgeMs = 0;
    for (const record of records) {
      byProvider[record.provider] = (byProvider[record.provider] ?? 0) + 1;
      if (record.error) providerErrors[record.provider] = (providerErrors[record.provider] ?? 0) + 1;
      if (record.status !== 'confirmed' && record.status !== 'reorged' && record.status !== 'failed') {
        oldestPendingAgeMs = Math.max(oldestPendingAgeMs, Math.max(0, now - record.createdAt));
      }
    }
    const latencies = records
      .filter((record) => record.status === 'confirmed' && record.confirmedAt !== undefined)
      .map((record) => Math.max(0, record.confirmedAt! - (record.submittedAt ?? record.createdAt)))
      .sort((a, b) => a - b);
    const latency: AnchorLatencySummary | undefined =
      latencies.length === 0
        ? undefined
        : {
            count: latencies.length,
            p50: percentile(latencies, 0.5),
            p95: percentile(latencies, 0.95),
            max: latencies[latencies.length - 1]!,
          };
    return {
      total: records.length,
      counts,
      pending: counts.draft + counts.submitting + counts.submitted + counts.ambiguous,
      oldestPendingAgeMs,
      ...(latency ? { confirmedLatencyMs: latency } : {}),
      ambiguous: counts.ambiguous,
      reorged: counts.reorged,
      failed: counts.failed,
      providerErrors,
      byProvider,
      truncated,
      sampledAt: now,
    };
  }

  async verify(anchorId: string): Promise<AnchorVerification> {
    const record = await this.requireRecord(anchorId);
    const verification = await this.provider.verify(record);
    if (!record.batchId) return verification;

    // A batch anchor commits one Merkle root on chain. The provider can only
    // confirm that the root was posted; it cannot tell whether this journal's
    // leaves actually roll up to it. Re-prove every leaf before reporting the
    // anchor valid, otherwise a corrupted or substituted batch rides on a
    // perfectly valid root.
    const intent = await this.journal.getIntent(anchorId);
    const batch = intent?.batch;
    const rootMatches = batch !== undefined
      && batch.batchId === record.batchId
      && batch.root === record.commitment
      && (record.leafCount === undefined || record.leafCount === batch.leaves.length);
    if (!batch || !rootMatches) {
      return {
        valid: false,
        status: verification.status,
        provider: verification.provider,
        commitmentMatches: false,
        ...(verification.txId ? { txId: verification.txId } : {}),
        reason: 'batch anchor has no intent batch that matches the committed root',
      };
    }
    const unproven = batch.leaves.filter(
      (leaf) => !verifyAnchorBatchInclusion(batch, leaf.proofId, leaf.commitment),
    );
    if (unproven.length > 0) {
      return {
        valid: false,
        status: verification.status,
        provider: verification.provider,
        commitmentMatches: verification.commitmentMatches,
        ...(verification.txId ? { txId: verification.txId } : {}),
        reason: `batch inclusion failed for ${unproven.length} of ${batch.leaves.length} proof(s)`,
      };
    }
    return verification;
  }

  private async requireRecord(anchorId: string): Promise<AnchorRecord> {
    const record = await this.journal.getRecord(anchorId);
    if (!record) throw new Error(`proof-anchor: unknown anchor ${anchorId}`);
    return record;
  }

  private async requireIntent(anchorId: string): Promise<AnchorIntent> {
    const intent = await this.journal.getIntent(anchorId);
    if (!intent) throw new Error(`proof-anchor: missing intent ${anchorId}`);
    return intent;
  }
}

function percentile(sorted: number[], at: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(at * sorted.length) - 1));
  return sorted[index]!;
}
