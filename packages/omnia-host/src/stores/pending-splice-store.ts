/**
 * R2-CON-8 — durable pending-splice journal (OMN-076/OMN-203).
 *
 * `finalizeSplice` writes the mined TxPoW (and the successor it must produce)
 * before the first publish attempt so a restart can finish the splice. The host
 * is the only production call site, but it never supplied a store, so the
 * journal did not exist and an interrupted broadcast was unrecoverable.
 *
 * The backing map is the host's `PersistentMap` (SQLite-backed), not a new file
 * format: this facade only adapts the `PendingSpliceStore` interface onto it.
 */

import type { PendingSpliceRecord, PendingSpliceStore } from '@totemsdk/omnia-splice';

export function createPendingSpliceStore(
  records: Map<string, PendingSpliceRecord>,
): PendingSpliceStore {
  return {
    save(record: PendingSpliceRecord): void {
      records.set(record.spliceId, record);
    },
    clear(spliceId: string): void {
      records.delete(spliceId);
    },
    list(): PendingSpliceRecord[] {
      return Array.from(records.values());
    },
  };
}
