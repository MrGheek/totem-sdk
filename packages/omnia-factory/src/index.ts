export type {
  FactoryOpeningPlan,
  FinalizeFactoryOpeningOptions,
  AcceptFactoryOptions,
  ApplyFactorySignatureOptions,
  ReallocateOptions,
} from './factory.js';
export type {
  FactoryStatus,
  FactoryParticipant,
  FactoryFundingMaterial,
  FactorySignature,
  FactoryLogEntry,
  ChannelFactory,
  FactorySettlementPayload,
  FactoryDisputePayload,
  FactoryLeaseOps,
  WotsLeaseBundle,
  OmniaChannel,
} from './types.js';

export {
  buildFactoryScript,
  buildAndHashFactoryScript,
  factoryBalanceStateVariables,
  factoryEscapeStateVariable,
  factoryPartySetRoot,
  factoryPartyRootStateVariable,
  factoryPartyProof,
  factoryBalanceSetRoot,
  factoryBalanceProof,
  factoryDistributionOutputs,
  factoryPayoutAddress,
  buildFactoryDistributionScript,
  buildFactoryPresignedDistributionScript,
  FACTORY_BALANCE_PORT_BASE,
  FACTORY_ESCAPE_PORT,
  FACTORY_CHECKPOINT_SEQUENCE_PORT,
  FACTORY_ESCAPE_DELAY_BLOCKS,
  FACTORY_MAX_PARTICIPANTS,
  FACTORY_PARTY_ROOT_PORT,
  FACTORY_BALANCE_ROOT_PORT,
  STATE_PORT_COUNT,
  scriptAddress,
  normalizeScript,
} from './script.js';

export { computeFactoryStateCommitment } from './commitment.js';

export {
  validateFactoryExposure,
  planFactoryEscape,
  applyChildTransfer,
  computeExposureRoots,
} from './exposure.js';
export type {
  ChildEncmbrance,
  FactoryExposureModel,
  FactoryEscapeOutput,
  FactoryEscapeOutputKind,
} from './exposure.js';

export {
  assertFactoryDistributable,
  buildFactoryDistribution,
  factoryDistributionPayouts,
} from './distribution.js';
export type {
  FactoryDistribution,
  FactoryDistributionEntry,
} from './distribution.js';

export {
  buildFactoryCheckpoint,
  factoryCheckpointStateVariables,
  assertFactoryCheckpointTransition,
  factoryCheckpointSnapshot,
} from './checkpoint.js';
export type {
  FactoryCheckpoint,
  FactoryCheckpointParams,
  FactoryCheckpointSnapshot,
} from './checkpoint.js';
export type { FactoryDistributionOutput, FactoryDistributionScriptConfig } from './script.js';

export {
  createFactory,
  createFactoryFromPlan,
  proposeFactoryOpening,
  buildFactoryOpening,
  finalizeFactoryOpening,
  acceptFactory,
  reallocate,
  enforceConservation,
  signFactoryOpening,
  verifyFactorySignature,
  applyFactorySignature,
  activateFactoryWithChainEvidence,
  assertFactoryFinalized,
  assertFactoryFinalizedWithChain,
  readFactoryFundingEvidence,
} from './factory.js';
export type {
  FactoryOpeningSignature,
  FactoryFundingEvidence,
  FactoryFundingTransaction,
  FactoryFinalizedOptions,
  FactoryFinalizedWithChainOptions,
} from './factory.js';

// RFC-035 B2 — factory opening round-trip over the coordination transport.
export {
  createFactoryCoordination,
  type FactoryCoordination,
  type FactoryCoordinationDeps,
  type FactoryApproval,
  type FactoryApprovalRequest,
} from './coordination.js';

export {
  openVirtualChannel,
  closeVirtualChannel,
  buildVirtualChannelOpen,
  signVirtualChannelOpen,
  buildVirtualChannelClose,
  signVirtualChannelClose,
  assembleVirtualChannelClose,
  verifyVirtualChannelOpenSignature,
  assembleVirtualChannelOpen,
} from './virtual.js';
export type {
  VirtualChannelOpenPlan,
  VirtualChannelOpenSignature,
  VirtualChannelClosePlan,
  VirtualChannelOpenOptions,
  VirtualChannelBindingMode,
  FactoryCheckpointBinding,
} from './virtual.js';

export {
  closeFactory,
  buildDisputePayload,
  buildFactorySettlement,
  signFactorySettlement,
  verifyFactorySettlementSignature,
  assembleFactorySettlement,
} from './settlement.js';
export type {
  FactorySettlementDraft,
  FactorySettlementSignature,
} from './settlement.js';

export {
  createDurableFactoryStore,
} from './durable-factory-store.js';
export type {
  FactoryRegistryState,
  DurableFactoryStore,
  DurableFactoryStoreOptions,
} from './durable-factory-store.js';

// R2-FAC-4: the OMN-142 / OMN-115 write guard as a package-level helper, so a
// host-owned store applies exactly the rule the durable store applies.
export {
  assertFactoryWriteAllowed,
  persistFactoryTransition,
  sameFactoryRecord,
} from './factory-write-guard.js';
export type { FactoryTransitionStore } from './factory-write-guard.js';
