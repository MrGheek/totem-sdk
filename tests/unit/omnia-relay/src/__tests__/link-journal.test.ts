/**
 * OMN-214 — the durable HTLC link journal must not treat an unreadable
 * document as an empty journal.
 *
 * Reading corruption as `[]` and then writing over it silently drops every
 * outstanding forwarding obligation, which re-enables duplicate forwarding and
 * strands locked liquidity. Corruption now throws, and a failed read never
 * reaches a write.
 */

import type { StorageAdapter } from '@totemsdk/core';
import { createDurableHtlcLinkJournal } from '../link-journal.js';
import type { HtlcLink } from '../forwarder.js';

const JOURNAL_KEY = 'omnia_relay:htlc_links_v2';
const LEGACY_INDEX_KEY = 'omnia_relay:htlc_link_index';
const legacyKey = (hashlock: string) => `omnia_relay:htlc_link:${hashlock.toLowerCase()}`;

const HASHLOCK = '0x' + 'ab'.repeat(32);

function link(over: Partial<HtlcLink> = {}): HtlcLink {
  return {
    hashlock: HASHLOCK,
    inChannelId: 'in-ch',
    inHtlcId: 'in-htlc',
    outChannelId: 'out-ch',
    outHtlcId: 'out-htlc',
    via: '0x' + 'bb'.repeat(32),
    status: 'active',
    ...over,
  };
}

function memoryStorage(initial: Record<string, unknown> = {}) {
  const values = new Map<string, unknown>(Object.entries(initial));
  const writes: string[] = [];
  const adapter = {
    get: async <T>(key: string) => (values.has(key) ? values.get(key) as T : null),
    set: async <T>(key: string, value: T) => {
      writes.push(key);
      values.set(key, value);
    },
    remove: async (key: string) => { values.delete(key); },
    clear: async () => { values.clear(); },
    keys: async () => [...values.keys()],
    has: async (key: string) => values.has(key),
  } as unknown as StorageAdapter;
  return { adapter, values, writes };
}

describe('createDurableHtlcLinkJournal (OMN-214)', () => {
  it('a missing key yields an empty journal and accepts records', async () => {
    const { adapter } = memoryStorage();
    const journal = createDurableHtlcLinkJournal(adapter);

    expect(await journal.list()).toEqual([]);
    await journal.record(link());
    expect(await journal.get(HASHLOCK)).toMatchObject({ inChannelId: 'in-ch' });
  });

  it('records, reads and removes a valid link', async () => {
    const { adapter } = memoryStorage();
    const journal = createDurableHtlcLinkJournal(adapter);

    await journal.record(link());
    expect((await journal.list()).map((entry) => entry.hashlock)).toEqual([HASHLOCK]);
    await journal.remove(HASHLOCK);
    expect(await journal.list()).toEqual([]);
    expect(await journal.get(HASHLOCK)).toBeUndefined();
  });

  it('throws on a corrupt document and never overwrites it', async () => {
    const corrupt = { shreds: true };
    const { adapter, values, writes } = memoryStorage({ [JOURNAL_KEY]: corrupt });
    const journal = createDurableHtlcLinkJournal(adapter);

    await expect(journal.list()).rejects.toThrow(/link journal is corrupt/);
    await expect(journal.get(HASHLOCK)).rejects.toThrow(/link journal is corrupt/);
    await expect(journal.record(link())).rejects.toThrow(/link journal is corrupt/);

    // The document is untouched and no write reached storage.
    expect(values.get(JOURNAL_KEY)).toBe(corrupt);
    expect(writes).not.toContain(JOURNAL_KEY);
  });

  it('throws on a corrupt entry instead of dropping obligations', async () => {
    const corruptEntries = [link(), { hashlock: HASHLOCK }];
    const { adapter, values, writes } = memoryStorage({ [JOURNAL_KEY]: corruptEntries });
    const journal = createDurableHtlcLinkJournal(adapter);

    await expect(journal.list()).rejects.toThrow(/entry 1 is not an HTLC link/);
    await expect(journal.reserve(link({ hashlock: '0x' + 'cd'.repeat(32) })))
      .rejects.toThrow(/entry 1 is not an HTLC link/);
    expect(values.get(JOURNAL_KEY)).toBe(corruptEntries);
    expect(writes).not.toContain(JOURNAL_KEY);
  });

  it('still migrates the legacy two-write layout', async () => {
    const legacy = link();
    const { adapter, values, writes } = memoryStorage({
      [LEGACY_INDEX_KEY]: [legacy.hashlock],
      [legacyKey(legacy.hashlock)]: legacy,
    });
    const journal = createDurableHtlcLinkJournal(adapter);

    expect(await journal.list()).toEqual([legacy]);
    expect(writes).toContain(JOURNAL_KEY);
    expect(values.get(JOURNAL_KEY)).toEqual([legacy]);
  });

  it('a corrupt legacy record is surfaced, not migrated', async () => {
    const { adapter, values, writes } = memoryStorage({
      [LEGACY_INDEX_KEY]: [HASHLOCK],
      [legacyKey(HASHLOCK)]: { hashlock: HASHLOCK },
    });
    const journal = createDurableHtlcLinkJournal(adapter);

    await expect(journal.list()).rejects.toThrow(/legacy record for .* is not an HTLC link/);
    expect(values.has(JOURNAL_KEY)).toBe(false);
    expect(writes).not.toContain(JOURNAL_KEY);
  });

  it('a non-list legacy index is corruption, not a missing key', async () => {
    const { adapter } = memoryStorage({ [LEGACY_INDEX_KEY]: { one: HASHLOCK } });
    const journal = createDurableHtlcLinkJournal(adapter);

    await expect(journal.list()).rejects.toThrow(/legacy index is not a hashlock list/);
  });
});
