/**
 * R2-CON-8/9 — the durable stores the host constructs for splice and factory
 * state, over the host's single `@totemsdk/storage` key-value store.
 *
 * These stores were exported by their packages but never constructed anywhere,
 * so the OMN-076 successor journal, the OMN-116 splice acceptance record and
 * the OMN-142 factory write guard were all dead code in production. Keeping the
 * construction in one place makes it testable (and impossible to forget in the
 * lifecycle wiring).
 *
 * There is no second storage format here: the factory/splice stores use the
 * shared revision-CAS snapshot adapter over `SyncSqliteStore`, and the pending
 * splice journal is a `PersistentMap` (SQLite-backed).
 */

import { SyncSqliteStore } from '@totemsdk/storage/sqlite-sync';
import {
  createDurableFactoryStore,
  type DurableFactoryStore,
} from '@totemsdk/omnia-factory';
import {
  createDurableSpliceStore,
  type DurableSpliceStore,
  type PendingSpliceRecord,
  type PendingSpliceStore,
} from '@totemsdk/omnia-splice';
import { createHostStorageAdapter } from './router-ledger-adapter.js';
import { HOST_NAMESPACES, PersistentMap } from './persistent-map.js';
import { createPendingSpliceStore } from './pending-splice-store.js';

export interface HostDurableStores {
  factoryStore: DurableFactoryStore;
  spliceStore: DurableSpliceStore;
  pendingSplices: PendingSpliceStore;
  /** R2-CON-11: durable OMN-049 consumed-leaf registry (`leaf → digest hex`). */
  consumedSigningLeaves: Map<string, string>;
}

export function createHostDurableStores(kv: SyncSqliteStore): HostDurableStores {
  return {
    factoryStore: createDurableFactoryStore(
      createHostStorageAdapter(kv, 'omnia:factory-store:'),
    ),
    spliceStore: createDurableSpliceStore(
      createHostStorageAdapter(kv, 'omnia:splice-store:'),
    ),
    pendingSplices: createPendingSpliceStore(
      new PersistentMap<PendingSpliceRecord>(kv, HOST_NAMESPACES.pendingSplices),
    ),
    consumedSigningLeaves: new PersistentMap<string>(kv, HOST_NAMESPACES.consumedSigningLeaves),
  };
}
