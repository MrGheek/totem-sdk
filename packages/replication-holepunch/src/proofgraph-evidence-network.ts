/**
 * RFC-057 Phase 4 — replicated proofgraph evidence network.
 *
 * Evidence bytes live in the digest-verified artifact store; the replicated
 * index maps a proofgraph evidence node to its artifact ref. Reads re-verify
 * the artifact digest, so an independently replicated index can never turn a
 * corrupt or substituted artifact into accepted evidence.
 *
 * The commitment/digest rules themselves live in
 * `@totemsdk/proofgraph`'s replicated evidence store — this module is the
 * replication entry point that binds that store to a replicated index port, so
 * both packages share one implementation.
 */

import type { ArtifactRef, ArtifactStore } from '@totemsdk/storage/artifacts';
import { createReplicatedProofGraphEvidenceStore } from '@totemsdk/proofgraph';
import type { ProofGraph } from '@totemsdk/proofgraph';

export interface EvidenceGraphNode {
  readonly id: string;
  readonly type: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface EvidenceGraph {
  readonly nodes: ReadonlyArray<EvidenceGraphNode>;
}

export interface EvidenceIndexPort {
  get(key: string): Promise<unknown | null>;
  put(key: string, value: unknown): Promise<void>;
  list?(prefix?: string): AsyncIterable<{ key: string; value: unknown }>;
}

export interface EvidenceIndexEntry {
  readonly nodeId: string;
  readonly ref: ArtifactRef;
  readonly contentHash: string;
  readonly storedAt: number;
}

export interface EvidenceNetworkRead {
  readonly nodeId: string;
  readonly status: 'ok' | 'not-found' | 'corrupt' | 'unavailable';
  readonly ref?: ArtifactRef;
  readonly bytes?: Uint8Array;
  readonly message?: string;
}

export interface ReplicatedEvidenceNetwork {
  putEvidence(
    graph: EvidenceGraph,
    bytesFor: (nodeId: string) => Uint8Array | undefined,
  ): Promise<ArtifactRef[]>;
  getEvidence(nodeId: string): Promise<EvidenceNetworkRead>;
  verifyEvidence(nodeId: string): Promise<boolean>;
  listEvidence(): AsyncIterable<EvidenceIndexEntry>;
}

/**
 * The replicated evidence store only reads `nodes`; a replicated-index caller
 * supplies an evidence graph without proofgraph's graph metadata.
 */
function asProofGraph(graph: EvidenceGraph): ProofGraph {
  return graph as unknown as ProofGraph;
}

export function createReplicatedEvidenceNetwork(options: {
  artifacts: ArtifactStore;
  index: EvidenceIndexPort;
  namespace?: string;
}): ReplicatedEvidenceNetwork {
  const store = createReplicatedProofGraphEvidenceStore(
    options.namespace === undefined
      ? { artifacts: options.artifacts, index: options.index }
      : { artifacts: options.artifacts, index: options.index, namespace: options.namespace },
  );
  return {
    putEvidence: (graph, bytesFor) => store.putEvidence(asProofGraph(graph), bytesFor),
    getEvidence: (nodeId) => store.getEvidence(nodeId),
    verifyEvidence: (nodeId) => store.verifyEvidence(nodeId),
    listEvidence: () => store.listEvidence(),
  };
}
