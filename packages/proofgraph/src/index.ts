/**
 * @module @totemsdk/proofgraph
 *
 * Local deterministic proof relationship graph for Totem Edge.
 *
 * Indexes SignedProofs, SignedIdentityClaims, SignedManifests, identity
 * documents, and custom evidence nodes into an immutable, queryable DAG
 * keyed by a content-derived graphId. Pure package — no network, no DHT,
 * no blockchain submission, no crypto reimplementation.
 *
 * Usage:
 *   const g0 = createProofGraph();
 *   const g1 = addProof(g0, signedProof);
 *   const result = verifyProofGraph(g1);
 */

export type {
  ProofGraphAnchorStatus,
  ProofGraphAnchorVerifyResult,
  AnchorVerificationInput,
  AnchorVerifier,
  ProofGraphNodeType,
  ProofGraphEdgeType,
  ProofGraphNode,
  ProofGraphEdge,
  ProofGraph,
  ProofGraphVerifyResult,
  ProofGraphStoragePort,
  ReceiptLikeInput,
  AnchorInput,
} from './types.js';

export {
  createDurableProofGraphStore,
} from './durable-store.js';

export type {
  DurableProofGraphStore,
  DurableProofGraphStoreOptions,
  ProofGraphRecoveryReport,
} from './durable-store.js';

export {
  createProofGraphEvidenceStore,
  assertEvidenceBinding,
  normalizeEvidenceHash,
} from './evidence.js';

export type {
  ProofGraphEvidenceStore,
  ProofGraphEvidenceStoreOptions,
  ProofGraphEvidenceResult,
  EvidenceArtifactBinding,
  PutEvidenceOptions,
} from './evidence.js';

export {
  toHex,
  canonicalJson,
  computeNodeId,
  computeEdgeId,
  computeProofGraphId,
  recomputeGraphId,
} from './canonical.js'; // canonicalJson / toHex re-exported from @totemsdk/proof

export {
  createProofGraph,
  setGraphMetadata,
  buildEdge,
  addNode,
  addEdge,
  addIdentityDocument,
  addProof,
  addIdentityClaim,
  addManifest,
  addManifestRevision,
  addReceiptLike,
  addAnchor,
} from './graph.js';

export {
  findNode,
  getEdgesFrom,
  getEdgesTo,
  getEdgesByType,
  getProofNodes,
  findProofsBySubject,
  findProofsByIssuer,
  findAnchorsForProof,
  findAnchorsByStatus,
  findProofsByAnchor,
  findAnchorsForSubject,
  getUnconfirmedAnchors,
  getAnchorStatus,
  getAnchorHistory,
  findRevocations,
  findSupersessions,
  findConflicts,
  getEvidenceTrail,
  getProofLineage,
  resolveCurrentProofSet,
  getManifestRevisions,
  getManifestsForAddress,
  getEdgesBetween,
  reachableFrom,
} from './query.js';

export {
  verifyProofGraph,
  verifyGraphProofs,
  verifyProofGraphAnchors,
  verifyProofGraphWithAnchors,
} from './verify.js';

export {
  exportProofGraph,
  importProofGraph,
} from './io.js';
export * from './replicated-evidence.js';
