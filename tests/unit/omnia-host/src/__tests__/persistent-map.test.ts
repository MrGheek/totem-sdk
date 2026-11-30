import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SyncSqliteStore } from '@totemsdk/storage/sqlite-sync';
import { HOST_NAMESPACES, HOST_STATE_FORMAT_KEY, PersistentMap } from '../stores/persistent-map.js';

describe('PersistentMap (durable omnia-host state)', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnia-host-state-'));
    file = path.join(dir, 'omnia.sqlite');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips state and survives a reopen', () => {
    const kv = new SyncSqliteStore(file);
    const map = new PersistentMap<{
      amount: bigint;
      nested: { ok: boolean };
      set: Set<string>;
      when: Date;
    }>(kv, 'test:state:');
    map.set('a', {
      amount: 42n,
      nested: { ok: true },
      set: new Set(['x', 'y']),
      when: new Date('2026-01-02T03:04:05.000Z'),
    });
    expect(map.size).toBe(1);
    expect(map.get('a')?.amount).toBe(42n);
    expect(map.get('a')?.set).toEqual(new Set(['x', 'y']));
    expect(map.get('a')?.when).toBeInstanceOf(Date);
    kv.close();

    const reopenedKv = new SyncSqliteStore(file);
    const reopened = new PersistentMap<{ amount: bigint; nested: { ok: boolean } }>(
      reopenedKv,
      'test:state:',
    );
    expect(reopened.get('a')?.amount).toBe(42n);
    expect(reopened.get('a')?.nested).toEqual({ ok: true });
    expect(Array.from(reopened.keys())).toEqual(['a']);
    reopenedKv.close();
  });

  it('persists a factory-shaped object and strips runtime signers', () => {
    const kv = new SyncSqliteStore(file);
    const factories = new PersistentMap<Record<string, unknown>>(kv, 'omnia:factory:');
    const factory = {
      factoryId: 'factory-1',
      status: 'active',
      totalValue: 1000n,
      allocations: { alice: 600n, bob: 400n },
      participants: [
        { partyId: 'alice', publicKeyDigest: '0xaa', contributionAmount: 500n },
        { partyId: 'bob', publicKeyDigest: '0xbb', contributionAmount: 500n },
      ],
      virtualChannels: [
        { channelId: 'vc-1', localSigner: { sign: () => undefined }, totalValue: 10n },
      ],
      localSigner: { sign: () => undefined },
    };
    factories.set('factory-1', factory);
    kv.close();

    const reopenedKv = new SyncSqliteStore(file);
    const reopened = new PersistentMap<Record<string, unknown>>(reopenedKv, 'omnia:factory:');
    const loaded = reopened.get('factory-1') as Record<string, any>;
    expect(loaded.totalValue).toBe(1000n);
    expect(loaded.allocations).toEqual({ alice: 600n, bob: 400n });
    expect(loaded.localSigner).toBeUndefined();
    expect(loaded.virtualChannels[0].channelId).toBe('vc-1');
    expect(loaded.virtualChannels[0].localSigner).toBeUndefined();
    reopenedKv.close();
  });

  it('supports delete/clear and refuses an unsupported format', () => {
    const kv = new SyncSqliteStore(file);
    const map = new PersistentMap<number>(kv, 'test:del:');
    map.set('a', 1);
    map.set('b', 2);
    expect(map.delete('a')).toBe(true);
    expect(map.size).toBe(1);
    map.clear();
    expect(map.size).toBe(0);

    kv.set(HOST_STATE_FORMAT_KEY, 999);
    expect(() => new PersistentMap<number>(kv, 'test:new:')).toThrow(
      'Unsupported omnia-host state format 999',
    );
    kv.close();
  });

  // ── OMN-173 ────────────────────────────────────────────────────────────────
  it('OMN-173: a map only returns its own record type (disjoint namespaces)', () => {
    const kv = new SyncSqliteStore(file);
    const vtxos = new PersistentMap<{ vtxoId: string }>(kv, HOST_NAMESPACES.vtxos);
    const vtxoPools = new PersistentMap<{ poolId: string }>(kv, HOST_NAMESPACES.vtxoPools);
    const receipts = new PersistentMap<{ receiptId: string }>(kv, HOST_NAMESPACES.vtxoReceipts);
    const pools = new PersistentMap<{ poolId: string }>(kv, HOST_NAMESPACES.pools);
    const positions = new PersistentMap<{ positionId: string }>(kv, HOST_NAMESPACES.poolPositions);

    vtxos.set('vtxo-1', { vtxoId: 'vtxo-1' });
    vtxoPools.set('pool:vtxo-pool-1', { poolId: 'vtxo-pool-1' });
    receipts.set('receipt-1', { receiptId: 'receipt-1' });
    pools.set('lp-1', { poolId: 'lp-1' });
    positions.set('position-1', { positionId: 'position-1' });

    expect(vtxos.size).toBe(1);
    expect(Array.from(vtxos.keys())).toEqual(['vtxo-1']);
    // A caller-supplied id at the VTXO boundary cannot resolve a pool record.
    expect(vtxos.get('pool:vtxo-pool-1')).toBeUndefined();
    expect(vtxos.get('receipt-1')).toBeUndefined();
    expect(vtxoPools.size).toBe(1);
    expect(receipts.size).toBe(1);
    expect(pools.size).toBe(1);
    expect(pools.get('position-1')).toBeUndefined();
    expect(positions.size).toBe(1);
    expect(Array.from(pools.values())).toEqual([{ poolId: 'lp-1' }]);
    kv.close();
  });

  it('OMN-173: migrates records stored under an overlapping legacy prefix', () => {
    const kv = new SyncSqliteStore(file);
    // Records written by 0.17.0: the long maps' keys lived inside the short
    // maps' prefixes.
    kv.set('omnia:vtxo:pool:pool-1', { poolId: 'pool-1' });
    kv.set('omnia:vtxo:receipt:receipt-1', { receiptId: 'receipt-1' });
    kv.set('omnia:vtxo:vtxo-1', { vtxoId: 'vtxo-1' });
    kv.set('omnia:pool:position:position-1', { positionId: 'position-1' });
    kv.set('omnia:pool:lp-1', { poolId: 'lp-1' });

    const vtxoPools = new PersistentMap<{ poolId: string }>(kv, HOST_NAMESPACES.vtxoPools);
    const receipts = new PersistentMap<{ receiptId: string }>(kv, HOST_NAMESPACES.vtxoReceipts);
    const positions = new PersistentMap<{ positionId: string }>(kv, HOST_NAMESPACES.poolPositions);
    const vtxos = new PersistentMap<{ vtxoId: string }>(kv, HOST_NAMESPACES.vtxos);
    const pools = new PersistentMap<{ poolId: string }>(kv, HOST_NAMESPACES.pools);

    expect(vtxoPools.get('pool-1')).toEqual({ poolId: 'pool-1' });
    expect(receipts.get('receipt-1')).toEqual({ receiptId: 'receipt-1' });
    expect(positions.get('position-1')).toEqual({ positionId: 'position-1' });
    expect(vtxos.size).toBe(1);
    expect(vtxos.get('vtxo-1')).toEqual({ vtxoId: 'vtxo-1' });
    expect(pools.get('lp-1')).toEqual({ poolId: 'lp-1' });
    // The legacy keys are gone.
    expect(kv.has('omnia:vtxo:pool:pool-1')).toBe(false);
    expect(kv.has('omnia:vtxo:receipt:receipt-1')).toBe(false);
    expect(kv.has('omnia:pool:position:position-1')).toBe(false);
    kv.close();
  });

  it('OMN-173: refuses a namespace that overlaps another map', () => {
    const kv = new SyncSqliteStore(file);
    void new PersistentMap<number>(kv, 'omnia:guard-one');
    expect(() => new PersistentMap<number>(kv, 'omnia:guard-one:')).not.toThrow();
    expect(() => new PersistentMap<number>(kv, 'omnia:guard-one:extra'))
      .toThrow(/must be disjoint/);
    kv.close();
  });
});
