/**
 * The documented Pear index factory must hand back the index's consumers, not
 * just the base `DistributedIndex` surface.
 *
 * `ReplicatedManifestStore` is constructed by `HyperbeeDistributedIndex.manifests()`,
 * but `openPearReplicatedIndex` used to be typed as `DistributedIndex`, which
 * does not declare `manifests()`. An embedder following the documented entry
 * point could therefore never call the consumer without a cast — the store was
 * "wired" in the class and unreachable in the API.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codec } from '@totemsdk/storage/codec';
import { defineDataset } from '@totemsdk/replication';
import { openPearReplicatedIndex } from '../../../packages/pear/src/replication.js';

const descriptor = defineDataset({
  datasetId: 'test.pear.manifests',
  datasetVersion: 1,
  codecVersion: codec.version,
  writerModel: 'single-writer',
  encryptionProfile: 'none',
  retention: 'full',
});

describe('Pear index factory — replicated manifest consumer', () => {
  it('publishes and re-reads a manifest through the documented factory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pear-manifests-'));
    try {
      const index = await openPearReplicatedIndex({
        storagePath: join(dir, 'index'),
        descriptor,
      });
      try {
        // No cast: the factory's return type must expose the consumer.
        const manifests = index.manifests();
        const published = await manifests.publish('device-1', 2, { firmware: '2.0.0' });
        expect(published.digest).toMatch(/^[0-9a-f]{64}$/);

        const readBack = await index.manifests().get<{ firmware: string }>('device-1');
        expect(readBack?.version).toBe(2);
        expect(readBack?.body).toEqual({ firmware: '2.0.0' });
      } finally {
        await index.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('rejects a body that no longer matches its digest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pear-manifests-corrupt-'));
    try {
      const index = await openPearReplicatedIndex({
        storagePath: join(dir, 'index'),
        descriptor,
      });
      try {
        const manifests = index.manifests();
        await manifests.publish('device-2', 1, { firmware: '1.0.0' });

        // Substitute the replicated record body while keeping the old digest:
        // a peer can rewrite the index, but cannot make the digest agree.
        await index.put('manifest:device-2', {
          manifestId: 'device-2',
          version: 1,
          body: { firmware: 'evil' },
          digest: '0'.repeat(64),
        });

        await expect(index.manifests().get('device-2')).rejects.toThrow(/digest mismatch/);
      } finally {
        await index.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
