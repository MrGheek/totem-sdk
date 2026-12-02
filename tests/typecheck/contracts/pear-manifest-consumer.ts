/**
 * Compile-time contracts that no runtime test can observe.
 *
 * The runtime suites prove behaviour; ts-jest transpiles without diagnostics,
 * so a narrowed return annotation can silently hide an API the tests still
 * call. These fixtures are compiled, not run: losing a method from an exported
 * signature is a build failure here.
 *
 * Add a fixture whenever a public type contract is the only thing keeping a
 * control reachable.
 */

import { openPearReplicatedIndex } from '@totemsdk/pear/replication';
import type {
  HyperbeeDistributedIndex,
  ReplicatedManifestStore,
} from '@totemsdk/replication-holepunch';

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;

// ── Pear: the documented index factory exposes the manifest consumer ────────
// `openPearReplicatedIndex` used to return `DistributedIndex`, which has no
// `manifests()`. An embedder following the entry point could not reach
// `ReplicatedManifestStore` without casting to the concrete class.

type PearIndex = Awaited<ReturnType<typeof openPearReplicatedIndex>>;

// Exact type: a narrowing back to the base interface fails this line.
type _PearIndexIsConcrete = Assert<Equal<PearIndex, HyperbeeDistributedIndex>>;

// And the accessor must return the consumer itself, not `unknown`.
type _PearIndexExposesManifests = Assert<
  Equal<ReturnType<PearIndex['manifests']>, ReplicatedManifestStore>
>;

// The store's public surface is usable without a cast.
declare const pearIndex: PearIndex;
const manifests: ReplicatedManifestStore = pearIndex.manifests();
void manifests.publish('contract', 1, {});
void manifests.get('contract');

export {};
