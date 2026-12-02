import type {
  AnchorIntent,
  AnchorJournal,
  AnchorRecord,
  AnchorStatus,
} from './types.js';

export function createMemoryAnchorJournal(now: () => number = Date.now): AnchorJournal {
  const intents = new Map<string, AnchorIntent>();
  const records = new Map<string, AnchorRecord>();
  const leases = new Map<string, number>();

  return {
    async saveIntent(intent) {
      intents.set(intent.anchorId, intent);
    },
    async getIntent(anchorId) {
      return intents.get(anchorId) ?? null;
    },
    async saveRecord(record) {
      records.set(record.anchorId, record);
    },
    async getRecord(anchorId) {
      return records.get(anchorId) ?? null;
    },
    async getByProofId(proofId) {
      return [...records.values()].find((record) => record.proofId === proofId) ?? null;
    },
    async getByIdempotencyKey(idempotencyKey) {
      return [...records.values()].find((record) => record.idempotencyKey === idempotencyKey) ?? null;
    },
    async listByStatus(status: AnchorStatus, limit = 100) {
      return [...records.values()]
        .filter((record) => record.status === status)
        .sort((a, b) => (a.submittedAt ?? 0) - (b.submittedAt ?? 0))
        .slice(0, limit);
    },
    async claimNext(_workerId, leaseMs, at = now()) {
      const candidate = [...records.values()]
        .filter((record) => record.status === 'draft' || record.status === 'submitted')
        .filter((record) => (leases.get(record.anchorId) ?? 0) <= at)
        .sort((a, b) => (a.submittedAt ?? 0) - (b.submittedAt ?? 0))[0];
      if (!candidate) return null;
      leases.set(candidate.anchorId, at + leaseMs);
      return candidate;
    },
    async release(anchorId) {
      leases.delete(anchorId);
    },
  };
}
