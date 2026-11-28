/**
 * @module @totemsdk/edge
 *
 * Unified developer-facing runtime for Totem Edge.
 * Composes identity, manifest, wallet/payment/proof/lookup/policy capabilities
 * via injected ports. Adapter-neutral.
 */

export { EDGE_VERSION } from './constants.js';

export { EdgeCapabilityError } from './errors.js';

export type {
  EdgeDeviceKind,
  EdgeOperationResult,
  EdgeDevice,
  EdgeRuntime,
  EdgeProviderProfile,
  EdgeServiceRegistration,
  EdgeReceipt,
} from './types.js';

export type {
  EdgePaymentPort,
  EdgePaymentReceipt,
  SettlementStatusPort,
  EdgeOmniaPort,
  EdgeLiquidityPort,
  EdgeProofPort,
  EdgeLookupPort,
  EdgeLocationPort,
  EdgePolicyPort,
  EdgeIdentityPort,
  EdgeManifestPort,
  EdgeKeyLeasePort,
  EdgeStreamPort,
  EdgePubSubPort,
  EdgeIntelligencePort,
  EdgeDecisionPort,
  EdgeRuntimePorts,
} from './ports.js';

export { settlementStatusPortVerifier } from './settlement-verifier.js';

export type { EdgeCapability, EdgeCapabilitySet, EdgeTotemCapabilitiesInput } from './capabilities.js';
export {
  EDGE_INTELLIGENCE_CAPABILITIES,
  isIntelligenceCapability,
  hasIntelligenceCapability,
} from './capabilities.js';
export {
  createCapabilitySet,
  hasCapability,
  assertCapability,
  edgeCapabilitiesFromTotemCapabilities,
} from './capabilities.js';

export { createEdgeRuntime } from './runtime.js';
export { createEdgeIntelligencePort } from './intelligence.js';
export {
  EDGE_DECISION_CAPABILITIES,
  isDecisionCapability,
  hasDecisionCapability,
} from './capabilities.js';
export { createEdgeDecisionPort } from './decision.js';
// RFC-017: re-export the Decision Receipt Graph reference types for governed runs.
export {
  toDecisionRef,
  verifyDecisionRef,
  toDecisionRefRecord,
  isDecisionRefFreshResult,
} from '@totemsdk/decision';
export type { DecisionRef, DecisionRefRecord } from '@totemsdk/decision';
export { createAccountedIntelligencePort } from './intelligence-usage-journal.js';
export type {
  InferenceAuditEvent,
  InferenceRecordedUsage,
  InferenceReadEvent,
  InferenceRecoveryReport,
  CreateAccountedIntelligencePortOptions,
} from './intelligence-usage-journal.js';
export { recoverInferenceJournal } from './intelligence-usage-journal.js';
export { reconcileInferenceAccounting } from './inference-accounting.js';
export type {
  InferenceAccountingAuthority,
  InferenceAccountingReconciliation,
  ReconcileInferenceAccountingOptions,
} from './inference-accounting.js';
export { createEdgeDevice } from './device.js';
export {
  foldUsageStatements,
  foldCompletedDispatch,
  issueUsageStatement,
  usageStatementId,
  isPurchaseBound,
} from './commerce-accounting.js';
export type {
  UsageAgreementReference,
  UsageAgreementResolver,
  UsageFoldContext,
  IssueUsageStatementOptions,
  FoldUsageStatementsInput,
  FoldUsageStatementsReport,
  FoldCompletedDispatchInput,
} from './commerce-accounting.js';
export { createEdge, type CreateEdgeOptions, type EdgeCommerceRuntime, type TrustedCommerceRuntime } from './create-edge.js';

// ── Universal action registry + governed agent facade ──────────────────────
export { createEdgeActionRegistry, isUngrantableAction, UNGRANTABLE_ACTIONS } from './action-registry.js';
export type {
  EdgeActionDefinition,
  EdgeActionEffect,
  EdgeActionInput,
  EdgeActionRegistry,
} from './action-registry.js';
export { createBuiltinActionDefinitions } from './actions.js';
export type { BuiltinActionRegistration, EdgeTxBuilderContext } from './actions.js';
export {
  deriveEffectsFromBuiltTx,
  deriveSpendsFromBuiltTx,
  fromEnhancedBuildParams,
  fromOmniaTxDraft,
} from './prepared-effects.js';
export type { BuiltTransaction, BuiltTxInput, BuiltTxOutput } from './prepared-effects.js';
export { createAgentEdgeRuntime } from './agent-runtime.js';
export type { AgentEdgeRuntime, AgentEdgeRuntimeOptions } from './agent-runtime.js';

// RFC-019: governed commerce actions — agents reach purchasing only via
// executeAction('purchase:buy' | 'purchase:negotiate').
export { createGovernedPurchaseActions } from './governed-commerce.js';
export type { GovernedCommerceConfig } from './governed-commerce.js';

export { createEdgeReceipt, verifyEdgeReceipt } from './receipts.js';

export {
  createEdgeProviderProfile,
  createEdgeServiceRegistration,
  createEdgeServiceManifest,
  bindEdgeServiceIdentity,
} from './provider.js';

// ── Machine-native purchasing & bounded negotiation ─────────────────────────
export {
  EdgeBuyer,
  NegotiationEngine,
  EdgeWorkPolicy,
  EdgeTxPowAdapter,
  createPurchaseSession,
  PurchaseError,
  NegotiationError,
  termsHash,
  proposalDigest,
  workRequiredDigest,
  PURCHASING_VERSION,
  DEFAULT_MAX_ROUNDS,
  DEFAULT_NEGOTIATION_TTL_MS,
  DEFAULT_MAX_CONCURRENT_NEGOTIATIONS,
  DEFAULT_NEGOTIATION_COOLDOWN_MS,
  DEFAULT_MAX_NEGOTIATIONS_PER_WINDOW,
  DEFAULT_NEGOTIATION_WINDOW_MS,
  TERMINAL_NEGOTIATION_STATES,
  type PurchaseIntent,
  type TradeTerms,
  type TradeProposal,
  type TradeAgreement,
  type WorkRequired,
  type ProposalAcceptance,
  type ProposalRejection,
  type NegotiationCancellation,
  type NegotiationRequest,
  type NegotiationMessage,
  type NegotiationState,
  type NegotiationStrategy,
  type NegotiationLimits,
  type NegotiationResult,
  type PrincipalLimits,
  type LocalWorkBudget,
  type WorkDifficultyPolicy,
  type WorkMode,
  type PurchaseSession,
  type PurchaseResult,
  type PurchaseEvent,
  type ResourceAdapter,
  type ResourceHandle,
  type UsageEvent,
  type BuyerOptions,
  type BuyOptions,
  type PreparedPurchase,
  type NegotiationPreview,
  createEdgeSeller,
  type EdgeSeller,
  type SellerServiceOptions,
  type SellerStrategy,
  createAccountedPurchaseAuthority,
  type AccountedPurchaseAuthority,
  type AccountedPurchaseAuthorityOptions,
  type AccountedPurchaseApproval,
  type NegotiationEngineOptions,
  type SessionOptions,
  type NegotiationStore,
  type PurchaseStore,
  type PrincipalNegotiationStore,
  type OutboxMessage,
  type NegotiationRecord,
  createNegotiationRecord,
  type NegotiationTransport,
  type TransportMessageContext,
  type DeliveryReceipt,
  createOutboxDrainer,
  deliverOne,
  type OutboxDrainer,
  type OutboxDrainerOptions,
  type ReplayLedger,
  type ReplayEntry,
  type ReplayOutcome,
  type IngressOptions,
  type IngressResult,
  type PurchaseRecord,
  type PurchaseStatus,
  InMemoryNegotiationStore,
  InMemoryPurchaseStore,
  InMemoryPrincipalNegotiationStore,
  InMemoryNegotiationTransport,
  InMemoryReplayLedger,
  messageId,
  messageType,
  ingress,
  MAX_NEGOTIATION_MESSAGE_BYTES,
  createPurchaseRecord,
  idempotencyKey,
  TERMINAL_PURCHASE_STATUSES,
  PURCHASE_ERROR_CODES,
  type OutboxStore,
  type OutboxEntry,
  InMemoryOutboxStore,
} from './purchasing/index.js';
export { EdgeReplicatedDeviceHistory } from './replicated-device-events.js';
export type { EdgeDeviceEvent } from './replicated-device-events.js';
