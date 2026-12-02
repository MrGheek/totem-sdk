export {
  quiesceChannel,
  type QuiesceOptions
} from './quiesce.js';
export {
  buildSpliceTx,
  spliceDraftToMinimaBytes,
  computeSpliceTxDigest,
  spliceAmountToRaw,
  assertSpliceAmountShape,
} from './splice-tx.js';
export {
  proposeSpliceIn,
  proposeSpliceOut,
  acceptSplice,
  validateSpliceProposal,
  previewQuiescedChannel,
  buildSpliceProposal,
  buildSpliceInProposal,
  buildSpliceOutProposal,
} from './splice.js';
export type { UnsignedSpliceProposal } from './splice.js';
export { finalizeSplice, assertSpliceProofCoverage, type FinalizeSpliceOptions } from './finalize.js';
export {
  observeSpliceSuccessor,
  recoverInterruptedSplices,
  SpliceSuccessorLineageError,
  type SpliceChainObserver,
  type SpliceSuccessorOptions,
  type ObservedSuccessor,
  type PendingSpliceRecord,
  type PendingSpliceStore,
  type SpliceRecoveryResult,
  type SpliceRecoveryOptions,
} from './successor.js';

export type {
  SpliceType,
  SpliceParams,
  SpliceTxDraft,
  SpliceTxInput,
  SpliceTxOutput,
  SpliceProposal,
  SpliceAcceptance,
  QuiescedChannel,
  SplicedChannel,
  SpliceLeaseProvider,
  SpliceSigningIndices,
  WotsSignature,
} from './types.js';

export {
  SpliceError,
  PendingHTLCError,
  SpliceChannelStatusError,
  SpliceBalanceConservationError,
  SpliceSignatureMismatchError,
  SpliceMissingPartyError,
  SpliceInsufficientFundsError,
  SpliceValueConservationError,
  SpliceProposalReplayError,
} from './errors.js';

export {
  createDurableSpliceStore,
} from './durable-splice-store.js';
export type {
  SpliceRecord,
  SpliceRecordStatus,
  SpliceStoreState,
  DurableSpliceStore,
  DurableSpliceStoreOptions,
} from './durable-splice-store.js';

// RFC-035 B1 — splice peer round-trip over the coordination transport.
export {
  createSpliceCoordination,
  type SpliceCoordination,
  type SpliceCoordinationDeps,
  type SpliceProposeParams,
  type SpliceApproval,
  type SpliceApprovalRequest,
  type SpliceFinalizeContext,
  type SpliceFinalizeOptionsSource,
  type SpliceFinalizedPayload,
  type SpliceSpendingProofs,
  type VerifySignature,
} from './coordination.js';