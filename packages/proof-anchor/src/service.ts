import { createAnchorCommitment, verifyProof } from '@totemsdk/proof';
import { createAnchorIntent } from './intent.js';
import {
  DEFAULT_FINALITY,
  type AnchorCreateOptions,
  type AnchorIntent,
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

  constructor(options: AnchorServiceOptions) {
    this.provider = options.provider;
    this.journal = options.journal;
    this.finality = options.finality ?? DEFAULT_FINALITY;
    this.now = options.now ?? Date.now;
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
    const existing = await this.journal.getByProofId(proof.proofId);
    if (existing && existing.commitment === intent.commitment) return existing;

    const record: AnchorRecord = {
      anchorId: intent.anchorId,
      proofId: intent.proofId,
      commitment: intent.commitment,
      provider: intent.provider,
      chainId: intent.chainId,
      port: intent.port,
      idempotencyKey: intent.idempotencyKey,
      status: 'draft',
      attempts: 0,
    };
    await this.journal.saveIntent(intent);
    await this.journal.saveRecord(record);
    return record;
  }

  async submit(anchorId: string): Promise<AnchorRecord> {
    const record = await this.requireRecord(anchorId);
    if (record.status === 'confirmed') return record;
    const intent = await this.requireIntent(anchorId);
    if (record.status === 'submitted' && record.txId) return record;

    try {
      const submission = await this.provider.submit(intent);
      const submitted: AnchorRecord = {
        ...record,
        status: 'submitted',
        txId: submission.txId,
        submittedAt: submission.submittedAt,
        attempts: record.attempts + 1,
        ...(submission.explorerUrl ? { explorerUrl: submission.explorerUrl } : {}),
        ...(submission.anchorRef ? { anchorRef: submission.anchorRef } : {}),
        error: undefined,
      };
      await this.journal.saveRecord(submitted);
      return submitted;
    } catch (error) {
      const failed: AnchorRecord = {
        ...record,
        status: 'failed',
        attempts: record.attempts + 1,
        error: { code: 'SUBMIT_FAILED', message: String((error as Error)?.message ?? error) },
      };
      await this.journal.saveRecord(failed);
      return failed;
    }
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
      ...(check.confirmedAt !== undefined ? { confirmedAt: check.confirmedAt } : {}),
      ...(check.explorerUrl ? { explorerUrl: check.explorerUrl } : {}),
      ...(check.error ? { error: check.error } : { error: undefined }),
    };
    await this.journal.saveRecord(next);
    return next;
  }

  async verify(anchorId: string): Promise<AnchorVerification> {
    const record = await this.requireRecord(anchorId);
    return this.provider.verify(record);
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
