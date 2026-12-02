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

/**
 * R2-CON-8/9: expose the host's synchronous durable key-value store as the
 * snapshot adapter the splice/factory durable stores expect. A transaction
 * gives the atomic read-modify-write the revisioned snapshot store requires.
 *
 * `prefix` scopes the adapter's keyspace; the default is the router ledger's so
 * existing callers are unchanged.
 */
export function createHostStorageAdapter(
  kv: SyncSqliteStore,
  prefix: string = PREFIX,
): StorageAdapterWithCapabilities & CasStore {
  const scoped = (key: string): string => `${prefix}${key}`;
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
        if (key.startsWith(prefix)) kv.remove(key);
      }
    },
    async keys(): Promise<string[]> {
      return kv
        .keys()
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length));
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

/** OMN-199: the router settlement ledger's adapter (default keyspace). */
export function createRouterLedgerAdapter(
  kv: SyncSqliteStore,
): StorageAdapterWithCapabilities & CasStore {
  return createHostStorageAdapter(kv, PREFIX);
}
