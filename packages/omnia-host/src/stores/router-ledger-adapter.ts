/**
 * OMN-199 — expose the host's durable key-value store as the snapshot adapter
 * the router settlement ledger expects (capabilities + CAS).
 *
 * The host state store is a synchronous SQLite key-value store; a transaction
 * gives the atomic read-modify-write the revisioned snapshot store requires.
 */

import { SyncSqliteStore } from '@totemsdk/storage/sqlite-sync';
import type {
  CasStore,
  ConditionalResult,
  ConditionalUpdater,
  StorageAdapterWithCapabilities,
} from '@totemsdk/storage/types';

const PREFIX = 'omnia:router-ledger:';

export function createRouterLedgerAdapter(
  kv: SyncSqliteStore,
): StorageAdapterWithCapabilities & CasStore {
  const scoped = (key: string): string => `${PREFIX}${key}`;
  return {
    capabilities: {
      acknowledge: 'durably-acknowledged',
      atomic: true,
      conditional: true,
    },
    failurePolicy: 'strict',
    async get<T>(key: string): Promise<T | null> {
      return kv.get<T>(scoped(key));
    },
    async set<T>(key: string, value: T): Promise<void> {
      kv.set(scoped(key), value);
    },
    async remove(key: string): Promise<boolean> {
      return kv.remove(scoped(key));
    },
    async has(key: string): Promise<boolean> {
      return kv.has(scoped(key));
    },
    async clear(): Promise<void> {
      for (const key of kv.keys()) {
        if (key.startsWith(PREFIX)) kv.remove(key);
      }
    },
    async keys(): Promise<string[]> {
      return kv
        .keys()
        .filter((key) => key.startsWith(PREFIX))
        .map((key) => key.slice(PREFIX.length));
    },
    async conditionalUpdate<T>(
      key: string,
      update: ConditionalUpdater<T>,
    ): Promise<ConditionalResult<T>> {
      return kv.transaction(() => {
        const current = kv.get<T>(scoped(key));
        const decision = update(current);
        if ('abort' in decision) {
          return { applied: false, value: current, revision: 0 };
        }
        kv.set(scoped(key), decision.next);
        return { applied: true, value: decision.next, revision: 1 };
      });
    },
  };
}
