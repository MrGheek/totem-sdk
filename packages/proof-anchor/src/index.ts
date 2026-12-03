/**
 * @module @totemsdk/proof-anchor
 *
 * Durable proof anchoring contracts for @totemsdk/proof.
 *
 * Status: P0 (contracts). This package does not sign proofs and does not
 * contain a chain client. Hosted and native providers implement AnchorProvider;
 * the durable journal (P1) uses @totemsdk/storage; native execution composes
 * @totemsdk/tx-builder with @totemsdk/chain-provider.
 */

export {
  DEFAULT_FINALITY,
  PROOF_ANCHOR_BAND,
  PROOF_ANCHOR_PORT,
} from './types.js';

export type {
  AnchorCheck,
  AnchorCreateOptions,
  AnchorError,
  AnchorIntent,
  AnchorJournal,
  AnchorProvider,
  AnchorProviderCapabilities,
  AnchorRecord,
  AnchorServiceOptions,
  AnchorStatus,
  AnchorSubmission,
  AnchorVerification,
  FinalityPolicy,
} from './types.js';

export { createAnchorIntent } from './intent.js';
export { createAnchorBatch, createAnchorBatchIntent, verifyAnchorBatchInclusion } from './batch.js';
export { createMemoryAnchorJournal } from './memory-journal.js';
export { createDurableAnchorJournal } from './durable-journal.js';
export type { AnchorJournalRecovery, DurableAnchorJournal, DurableAnchorJournalOptions } from './durable-journal.js';
export { AnchorService } from './service.js';
export { createNativeNodeAnchorProvider } from './providers/native-node.js';
export type { NativeNodeAnchorConfig } from './providers/native-node.js';
export { createIntegritasAnchorProvider } from './providers/integritas.js';
export type { IntegritasAnchorConfig } from './providers/integritas.js';
