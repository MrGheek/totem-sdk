export type {
  OmniaChannel,
  ChannelParticipant,
  ChannelIdentity,
  ChannelOwnershipProof,
  SignedChannelState,
  SignedClosePackage,
  ClosePackageArtifact,
  ChannelStatus,
  CapacityWarning,
  HTLCRecord,
  ChannelWatermark,
  ChannelLogEntry,
  SettlementPayload,
  DisputePayload,
  UnilateralCloseStartResult,
  UnilateralCloseFinalizeResult,
  ChannelReceipt,
  CreateChannelParams,
  ChannelProposal,
  AddHTLCParams,
  OmniaTxDraft,
  TxInputDraft,
  TxOutputDraft,
  ChannelSignature,
  ChannelSigner,
  VerifyStateOptions,
  UpdateDelta,
  ApplyProgramTransitionParams,
  UpdateStateResult,
  IntentResult,
  StateValue,
  ChannelProgram,
  ChannelProgramBuildStateInput,
  ChannelProgramValidateTransitionInput,
  ChannelProgramValidationResult,
  ProgramTransition,
  MutualCloseState,
  partyId,
} from './types.js';

export type { PaymentIntent, AgentPolicy, AgentReceipt } from './types.js';
export type { SigningIntent, SigningIntentJournal, SigningIntentState } from './guards.js';
export { markSigningAttemptAmbiguous } from './guards.js';

export {
  ChannelCapacityError,
  DoubleSignError,
  BalanceConservationError,
  SequenceError,
  SequenceJumpError,
  SigningIndexMonotonicityError,
  ChannelStatusError,
  ChannelFundingPublishedError,
  isChannelFundingPublished,
  SignerRefusalError,
  SignerOutcomeUnknownError,
} from './errors.js';

export {
  buildEltooScript,
  deriveChannelDomain,
  normalizeScript,
  scriptAddress,
  buildAndHashEltooScript,
  COINID_ELTOO,
  ELTOO_CONTEST_DELAY_BLOCKS,
} from './script.js';

export {
  buildFundingTx,
  buildUpdateTx,
  buildSettlementTx,
  serializeTxDraft,
  deserializeTxDraft,
  computeTxDraftDigest,
  computeLegacyTxDraftDigest,
  computeOmniaTxDigest,
  omniaDraftToCanonicalMinimaBytes,
  omniaDraftToMinimaBytes,
  minimaOutputCoinIdsForDraft,
  toEnhancedBuildParams,
  computeStateCommitment,
  computeStateCommitmentV2,
  stateCommitmentV2Matches,
  buildTxPoWPayload,
  toRawMinima,
  COINID_OUTPUT,
  STATE_SETTLEMENT_PORT,
  STATE_SEQUENCE_PORT,
  STATE_COMMITMENT_V2_PORT,
} from './transactions.js';

export {
  WOTS_CAPACITY_TOTAL,
  MAX_SEQUENCE_ADVANCE,
  CAPACITY_WARNING_APPROACHING,
  CAPACITY_WARNING_CRITICAL,
  CAPACITY_NEAR_EXHAUSTION,
  assessCapacity,
  flatSigningIndex,
} from './capacity.js';

export {
  signTxDraft,
  signState,
  signInitialChannelState,
  prepareStateUpdate,
  buildStateUpdate,
  type PreparedStateUpdate,
  type UnsignedStateUpdate,
  finalizeStateUpdate,
  finalizeStateUpdateWithIndices,
  verifyStateSignature,
  validateStateTransition,
  verifyState,
  verifyStateForCoSign,
  validateStateForCoSign,
} from './sign.js';

export { verifyChannelSignature, deriveSignatureLeafBinding, type SignatureLeafBinding } from './wots.js';

export {
  validateChannelStateWithKissvm,
} from './kissvm.js';
export type { KissvmValidationOptions } from './kissvm.js';

export {
  DefaultEltooPaymentProgram,
  CounterProgram,
  MeterProgram,
  HTLCPaymentProgram,
  VaultProgram,
  TreasuryProgram,
  MembershipProgram,
  AssetProgram,
  COUNTER_ACTION_DECREMENT,
  COUNTER_ACTION_INCREMENT,
  COUNTER_ACTION_NONE,
  COUNTER_ACTION_PORT,
  COUNTER_ACTION_SET,
  COUNTER_OPERAND_PORT,
  COUNTER_PROGRAM_ID,
  COUNTER_STATE_PORT,
  ELTOO_PAYMENT_PROGRAM_ID,
  METER_PAYMENT_PORT,
  METER_PROGRAM_ID,
  METER_READING_PORT,
  METER_UNIT_PRICE_PORT,
  METER_USAGE_DELTA_PORT,
  HTLC_CLAIMED_PORT,
  HTLC_HASHLOCK_PORT,
  HTLC_LOCKED_AMOUNT_PORT,
  HTLC_PREIMAGE_PORT,
  HTLC_PROGRAM_ID,
  HTLC_TIMEOUT_BLOCK_PORT,
  VAULT_LOCKED_VALUE_PORT,
  VAULT_PROGRAM_ID,
  VAULT_RELEASE_SEQUENCE_PORT,
  VAULT_SWEPT_PORT,
  TREASURY_MEMBERSHIP_SNAPSHOT_HASH_PORT,
  TREASURY_OUTCOME_PROOF_ID_PORT,
  TREASURY_PROGRAM_ID,
  TREASURY_SPEND_CAP_PORT,
  TREASURY_SPENT_PORT,
  TREASURY_VOTE_TALLY_HASH_PORT,
  MEMBERSHIP_DIVIDEND_POOL_PORT,
  MEMBERSHIP_MEMBER_ROOT_PORT,
  MEMBERSHIP_PAYOUT_SEQUENCE_PORT,
  MEMBERSHIP_PROGRAM_ID,
  ASSET_HOLDER_A_BALANCE_PORT,
  ASSET_HOLDER_B_BALANCE_PORT,
  ASSET_PROGRAM_ID,
  ASSET_TOKEN_ID_PORT,
  ASSET_TOTAL_PORT,
  buildProgramUpdateTx,
  computeProgramUpdateDigest,
  computeProgramUpdateDigestHex,
  registerChannelProgram,
  resolveChannelProgram,
} from './program.js';

export {
  buildChannelProgramManifest,
  validateChannelProgramManifest,
  computeProgramManifestSemanticHash,
  buildProgramComposition,
  validateProgramComposition,
  computeProgramCompositionId,
  PROGRAM_MANIFEST_DOMAIN,
  PROGRAM_COMPOSITION_DOMAIN,
  PROGRAM_MANIFEST_SCHEMA,
  PROGRAM_COMPOSITION_SCHEMA,
} from './program-manifest.js';
export type {
  ChannelProgramManifestV1,
  ProgramCompositionV1,
  PortReservationV1,
} from './program-manifest.js';

export {
  planMeterTreasuryComposition,
  compositionStateVariables,
  readCompositionState,
  verifyCompositionPlan,
  emptyMeterTreasuryState,
  COMPOSITION_ACTION,
  COMPOSITION_READING_PORT,
  COMPOSITION_OBSERVATION_PORT,
  COMPOSITION_CAP_PORT,
} from './composition-planner.js';
export type {
  CompositionEffect,
  MeterTreasuryConfig,
  MeterTreasuryState,
  MeterObservation,
  MeterTreasuryPlan,
} from './composition-planner.js';

export {
  describeProgramManifest,
  scriptTemplateHashFor,
  verifyProgramScriptTemplate,
  resolveVerifiedChannelProgram,
  PROGRAM_MANIFESTS,
  ELTOO_MANIFEST,
  COUNTER_MANIFEST,
  METER_MANIFEST,
  HTLC_MANIFEST,
  VAULT_MANIFEST,
  TREASURY_MANIFEST,
  MEMBERSHIP_MANIFEST,
  ASSET_MANIFEST,
} from './program-manifests.js';

export {
  canonicalizeProgramTransition,
  serializeProgramTransition,
} from './transition.js';

export {
  snapshotChannel,
  serializeChannelSnapshot,
  deserializeChannelSnapshot,
  recoverChannelSnapshot,
  recoverChannel,
} from './persistence.js';
export type { OmniaChannelSnapshot, ChannelRecoveryResult } from './persistence.js';

export {
  PROGRAM_STATE_PORT_MIN,
  assertProgramStatePort,
  getStateBigInt,
  getStateValue,
  programNumberState,
  programAmountState,
} from './state-vars.js';

export {
  assertBroadcastProofs,
  closePackageSignatureBytes,
  serializeOmniaWitness,
} from './witness.js';
export type { OmniaWitnessOptions, OmniaWitnessProofs } from './witness.js';
export type { ChannelOpeningPlan, FinalizeChannelOpeningOptions, AcceptChannelOptions, ConfirmUpdateOptions } from './channel.js';

export {
  canonicalSettlementAddress,
  canonicalSettlementAddresses,
  resolveSettlementAddresses,
} from './addresses.js';

export { coinCreatedBlock, confirmationsAt, channelContestDelay } from './chain-truth.js';

export { coinAmountAtoms } from './units.js';

export {
  verifyStateWithRustMirror,
  serializeChannelForMirror,
  serializeStateForMirror,
  isRustMirrorAvailable,
  configureRustMirror,
} from './rust-mirror.js';

export {
  addClosePackageSignature,
  buildUnsignedClosePackage,
  mergeClosePackages,
  verifyClosePackage,
  verifyPartialClosePackage,
} from './close-package.js';

export {
  enforceUpdateGuards,
  MemorySigningJournal,
  setSigningJournal,
  getSigningJournal,
  beginSigningAttempt,
  commitSigningAttempt,
  abandonSigningAttempt,
  isUpdateGuardSealed,
  _resetChannelWatermarks,
  buildChannelOpening,
  finalizeChannelOpening,
  createChannel,
  acceptChannel,
  signChannelProposal,
  channelProposalDigest,
  updateState,
  applyProgramTransition,
  attachCounterpartySignature,
  getChannelReceipt,
  activateChannel,
  confirmUpdateBroadcast,
} from './channel.js';

export { signingJournalIsInMemory } from './guards.js';

export {
  createWalletFundingWitnessBuilder,
  createChainFundingProofProvider,
} from './funding-witness.js';
export { createAxiaFundingProofProvider } from './axia-proofs.js';
export type { AxiaFundingProofProviderConfig } from './axia-proofs.js';
export type {
  FundingWitnessBuilder,
  FundingWitnessBuilderInput,
  FundingProofProvider,
  WalletFundingWitnessBuilderOptions,
} from './funding-witness.js';

export {
  addHTLC,
  fulfillHTLC,
  timeoutHTLC,
  buildHtlcFulfillmentReceipt,
  computeHtlcFulfillmentReceiptHash,
  verifyHtlcFulfillmentReceipt,
  htlcTransitionEligibility,
  HTLC_FEE_PROOF_DOMAIN,
} from './htlc.js';
export type { HtlcFulfillmentReceipt, HtlcFulfillmentTransition } from './htlc.js';

export {
  buildRegistryRootTransition,
  verifyRegistryRootInState,
  verifyRegistryRootCommitment,
  readClaimedRegistryRoot,
  REGISTRY_ROOT_ACTION,
} from './registry-anchor.js';
export {
  REGISTRY_ROOT_STATE_PORT,
  registryRootStateValue,
  registryRootStateVariables,
} from './registry-anchor.js';
export type { RegistryRootTransitionInputs } from './registry-anchor.js';

export {
  decrementCounter,
  incrementCounter,
  setCounter,
} from './counter.js';

export {
  recordMeterReading,
} from './meter.js';

export {
  proposeSettlement,
  buildSettlementSigningRequest,
  signSettlementRequest,
  startUnilateralClose,
  finalizeUnilateralClose,
  confirmUnilateralSettlement,
  replaceUnilateralCloseState,
  buildDisputePayload,
  markChannelClosing,
  markChannelClosed,
  recordUnilateralUpdateCoin,
  advanceUnilateralClose,
  settlementOutputsMismatch,
} from './settlement.js';
export type {
  SettlementSigningRequest,
  AdvanceUnilateralCloseOptions,
  AdvanceUnilateralCloseResult,
  UnilateralCloseStep,
} from './settlement.js';

export { executeIntent } from './intent.js';

export type {
  OmniaMessageType,
  OmniaMessage,
  Unsubscribe,
  OmniaPeer,
  RelayConfig,
  OmniaSwarmConfig,
  OmniaSwarm,
} from './messaging-types.js';

export {
  OmniaFrameParser,
  encodeOmniaMessage,
  FramingError,
} from './framing.js';

export { channelTopic, peerTopic, broadcastTopic } from './topic.js';

export { OmniaStream } from './stream.js';

export { OmniaPeerImpl } from './peer.js';
export type { OmniaPeerOptions } from './peer.js';

export { OmniaSwarmImpl, createOmniaSwarm, createOmniaSwarmFromInstance } from './swarm.js';

export { HostedRelaySwarmImpl, createOmniaSwarmFromRelayUrl } from './relay.js';

export {
  buildProgramTransitionStateUpdateMessage,
  bindPeerIntegration,
  createOmniaIntegration,
  defaultCoSignPolicy,
  sendProgramTransitionStateUpdate,
} from './integration.js';
export type {
  OmniaIntegrationConfig,
  ChannelStore,
  BindPeerOptions,
  WotsLeaseProviderLike,
  MinimalChainProvider,
  CoSignDecision,
  CoSignPolicy,
  CoSignRequest,
} from './integration.js';

// RFC-035 Phase B — peer coordination transport (B0).
export {
  createOmniaCoordination,
  type OmniaCoordination,
  type OmniaCoordinationConfig,
  type SendProposalParams,
} from './coordination/index.js';
export {
  createMemoryCoordinationStore,
  createStorageCoordinationStore,
} from './coordination/proposals.js';
export {
  isCoordinationKind,
  COORDINATION_KINDS,
  type CoordinationKind,
  type CoordinationPolicy,
  type CoordinationStore,
  type CoordinationHandler,
  type CoordinationHandlers,
  type CoordinationContext,
  type ProposalRecord,
  type AcceptanceRecord,
  type ProposalState,
} from './coordination/types.js';

// RFC-058 — custody modes, sign requests and the signer port.
export type {
  CustodyMode,
  CustodyContext,
  CustodyAcknowledgement,
  CustodyAcknowledgementCheck,
  CustodyAcknowledgementOptions,
  CustodySigningOptions,
  SignDomain,
  SignContext,
  SignRequest,
  SignerPort,
} from './custody.js';
export {
  makeSelfCustody,
  makeHostedCustody,
  validateCustodyContext,
  assertSignRequest,
  custodyDisclosureId,
  checkCustodyAcknowledgement,
  assertCustodyAcknowledgement,
  assertCustodyAllowsSigning,
  signRequestPayload,
} from './custody.js';
