/**
 * Durable AnchorJournal over a CAS-capable StorageAdapter.
 *
 * Layout (single adapter, prefixed keys):
 *   intent:<anchorId>              AnchorIntent
 *   record:<anchorId>              AnchorRecord
 *   by-idem:<idempotencyKey>       anchorId
 *   by-proof:<proofId>:<anchorId>  index
 *   status:<status>:<anchorId>     index
 *   lease:<anchorId>               lease expiry (ms)
 *
 * The record write is CAS-guarded so a confirmed anchor cannot be downgraded
 * except by an explicit reorg. Indexes are repaired by recover().
 */

import type { StorageAdapter } from '@totemsdk/core';
import type {
  CasStore,
  StorageAdapterWithCapabilities,
  WriteAckMode,
} from '@totemsdk/storage/types';
import { assertCapabilities } from '@totemsdk/storage/types';
import { StorageError } from '@totemsdk/storage/errors';
import type {
  AnchorIntent,
  AnchorJournal,
  AnchorRecord,
  AnchorStatus,
} from './types.js';

const DEFAULT_NAMESPACE = 'totem_proof_anchor:v1:';

export interface DurableAnchorJournalOptions {
  namespace?: string;
  requireAckMode?: WriteAckMode;
}

export interface AnchorJournalRecovery {
  records: number;
  repairedIndexes: number;
  expiredLeases: number;
  ambiguous: number;
}

export type DurableAnchorJournal = AnchorJournal & {
  recover(now?: number): Promise<AnchorJournalRecovery>;
};

const STATUSES: AnchorStatus[] = ['draft', 'submitting', 'submitted', 'confirmed', 'failed', 'ambiguous', 'reorged'];

function isCasStore(adapter: StorageAdapter): adapter is StorageAdapter & CasStore {
  return typeof (adapter as unknown as CasStore).conditionalUpdate === 'function';
}

function validateRecord(value: unknown, key: string): AnchorRecord {
  if (!value || typeof value !== 'object') {
    throw new StorageError(`proof-anchor record "${key}" is malformed`, 'corrupt', { key });
  }
  const record = value as AnchorRecord;
  if (!record.anchorId || !record.proofId || !record.commitment || !record.provider) {
    throw new StorageError(`proof-anchor record "${key}" is incomplete`, 'corrupt', { key });
  }
  if (!STATUSES.includes(record.status)) {
    throw new StorageError(`proof-anchor record "${key}" has unknown status`, 'corrupt', { key });
  }
  if (typeof record.createdAt !== 'number') {
    throw new StorageError(`proof-anchor record "${key}" has no createdAt`, 'corrupt', { key });
  }
  return record;
}

export function createDurableAnchorJournal(
  adapter: StorageAdapter,
  options: DurableAnchorJournalOptions = {},
): DurableAnchorJournal {
  const namespace = options.namespace ?? DEFAULT_NAMESPACE;
  if (typeof (adapter as StorageAdapterWithCapabilities).capabilities === 'object') {
    assertCapabilities(adapter as StorageAdapterWithCapabilities, {
      acknowledge: options.requireAckMode ?? 'durably-acknowledged',
      atomic: true,
      conditional: true,
    });
  }
  if (!isCasStore(adapter)) {
    throw new Error('createDurableAnchorJournal requires a CAS-capable storage adapter');
  }
  const cas = (adapter as StorageAdapter & CasStore).conditionalUpdate.bind(adapter);

  const intentKey = (anchorId: string) => `${namespace}intent:${anchorId}`;
  const recordKey = (anchorId: string) => `${namespace}record:${anchorId}`;
  const idemKey = (key: string) => `${namespace}by-idem:${key}`;
  const proofKey = (proofId: string, anchorId: string) => `${namespace}by-proof:${proofId}:${anchorId}`;
  const statusKey = (status: AnchorStatus, anchorId: string) => `${namespace}status:${status}:${anchorId}`;
  const leaseKey = (anchorId: string) => `${namespace}lease:${anchorId}`;

  async function readRecord(anchorId: string): Promise<AnchorRecord | null> {
    const raw = await adapter.get<AnchorRecord>(recordKey(anchorId));
    return raw === null || raw === undefined ? null : validateRecord(raw, recordKey(anchorId));
  }

  async function writeIndexes(record: AnchorRecord, previous?: AnchorRecord | null): Promise<void> {
    await adapter.set(idemKey(record.idempotencyKey), record.anchorId);
    await adapter.set(proofKey(record.proofId, record.anchorId), record.anchorId);
    if (previous && previous.status !== record.status) {
      await adapter.remove(statusKey(previous.status, record.anchorId));
    }
    await adapter.set(statusKey(record.status, record.anchorId), record.anchorId);
  }

  async function listByStatus(status: AnchorStatus, limit = 100): Promise<AnchorRecord[]> {
    const prefix = `${namespace}status:${status}:`;
    const keys = (await adapter.keys()).filter((key) => key.startsWith(prefix));
    const records: AnchorRecord[] = [];
    for (const key of keys) {
      const anchorId = await adapter.get<string>(key);
      if (!anchorId) continue;
      const record = await readRecord(anchorId);
      if (record && record.status === status) records.push(record);
    }
    return records
      .sort((a, b) => (a.submittedAt ?? a.createdAt) - (b.submittedAt ?? b.createdAt))
      .slice(0, limit);
  }

  return {
    async saveIntent(intent) {
      await adapter.set(intentKey(intent.anchorId), intent);
    },
    async getIntent(anchorId) {
      return adapter.get<AnchorIntent>(intentKey(anchorId));
    },
    async saveRecord(record) {
      const previous = await readRecord(record.anchorId);
      const result = await cas<AnchorRecord>(recordKey(record.anchorId), (current) => {
        if (current) {
          const existing = validateRecord(current, recordKey(record.anchorId));
          if (existing.status === 'confirmed' && record.status !== 'confirmed' && record.status !== 'reorged') {
            return { abort: 'confirmed anchor cannot be downgraded' };
          }
        }
        return { next: record };
      });
      if (!result.applied) {
        throw new StorageError(`anchor ${record.anchorId}: ${result.value ? 'write aborted' : 'write failed'}`, 'write-failed', {
          key: recordKey(record.anchorId),
        });
      }
      await writeIndexes(record, previous);
    },
    async getRecord(anchorId) {
      return readRecord(anchorId);
    },
    async getByProofId(proofId) {
      const keys = (await adapter.keys()).filter((key) => key.startsWith(`${namespace}by-proof:${proofId}:`));
      for (const key of keys) {
        const anchorId = await adapter.get<string>(key);
        if (anchorId) {
          const record = await readRecord(anchorId);
          if (record) return record;
        }
      }
      return null;
    },
    async getByIdempotencyKey(idempotencyKey) {
      const anchorId = await adapter.get<string>(idemKey(idempotencyKey));
      return anchorId ? readRecord(anchorId) : null;
    },
    listByStatus,
    async claimNext(_workerId, leaseMs, now = Date.now()) {
      for (const status of ['draft', 'submitted'] as AnchorStatus[]) {
        for (const record of await listByStatus(status, 100)) {
          const result = await cas<number>(leaseKey(record.anchorId), (current) => {
            if (current !== null && current > now) return { abort: 'leased' };
            return { next: now + leaseMs };
          });
          if (result.applied) return record;
        }
      }
      return null;
    },
    async claimSubmission(anchorId, workerId, leaseMs, now = Date.now()) {
      const previous = await readRecord(anchorId);
      if (!previous) return null;
      if (previous.status === 'confirmed') return null;
      if (previous.status === 'submitted' && previous.txId) return null;
      if (previous.status === 'submitting' || previous.status === 'ambiguous') return null;
      if ((previous.submissionLeaseUntil ?? 0) > now) return null;
      const next: AnchorRecord = {
        ...previous,
        status: 'submitting',
        submissionWorker: workerId,
        submissionLeaseUntil: now + leaseMs,
        attempts: previous.attempts + 1,
        error: undefined,
      };
      const result = await cas<AnchorRecord>(recordKey(anchorId), (current) => {
        if (!current) return { abort: 'missing' };
        const existing = validateRecord(current, recordKey(anchorId));
        if (existing.status === 'submitting' || existing.status === 'ambiguous') return { abort: 'in-flight' };
        if ((existing.submissionLeaseUntil ?? 0) > now) return { abort: 'leased' };
        return { next };
      });
      if (!result.applied) return null;
      await writeIndexes(next, previous);
      return next;
    },
    async release(anchorId) {
      await adapter.remove(leaseKey(anchorId));
    },
    async recover(now = Date.now()) {
      let records = 0;
      let repairedIndexes = 0;
      let expiredLeases = 0;
      let ambiguous = 0;
      for (const key of await adapter.keys()) {
        if (!key.startsWith(`${namespace}record:`)) continue;
        const raw = await adapter.get<AnchorRecord>(key);
        if (!raw) continue;
        let record = validateRecord(raw, key);
        records += 1;
        if (record.status === 'submitting' && (record.submissionLeaseUntil ?? 0) <= now) {
          const next: AnchorRecord = {
            ...record,
            status: 'ambiguous',
            error: { code: 'AMBIGUOUS_SUBMIT', message: 'submission lease expired before a tx was recorded' },
          };
          await cas<AnchorRecord>(recordKey(record.anchorId), () => ({ next }));
          await writeIndexes(next, record);
          record = next;
          ambiguous += 1;
        }
        const before = await adapter.get<string>(idemKey(record.idempotencyKey));
        if (!before) repairedIndexes += 1;
        await writeIndexes(record);
      }
      const expectedStatusKeys = new Set<string>();
      for (const key of await adapter.keys()) {
        if (!key.startsWith(`${namespace}record:`)) continue;
        const raw = await adapter.get<AnchorRecord>(key);
        if (!raw) continue;
        const record = validateRecord(raw, key);
        expectedStatusKeys.add(statusKey(record.status, record.anchorId));
      }
      for (const key of await adapter.keys()) {
        if (!key.startsWith(`${namespace}status:`)) continue;
        if (!expectedStatusKeys.has(key)) {
          await adapter.remove(key);
          repairedIndexes += 1;
        }
      }
      for (const key of await adapter.keys()) {
        if (!key.startsWith(`${namespace}lease:`)) continue;
        const expiry = await adapter.get<number>(key);
        if (typeof expiry === 'number' && expiry <= now) {
          await adapter.remove(key);
          expiredLeases += 1;
        }
      }
      return { records, repairedIndexes, expiredLeases, ambiguous };
    },
  };
}
