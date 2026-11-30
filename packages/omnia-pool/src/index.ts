/**
 * @module @totemsdk/omnia-pool
 *
 * Generic Omnia liquidity pool orchestration primitive.
 *
 * Sits between `liquidity-bond` (deterministic LP accounting) and the live
 * Omnia execution family (`omnia`, `omnia-factory`, `omnia-router`,
 * `omnia-splice`, `omnia-vtxo`) to deploy, allocate, and withdraw pooled
 * capital.
 */

export {
  createOmniaPool,
  loadOmniaPool,
  makeOmniaLockTerms,
  makeOmniaFeePolicy,
} from './pool.js';

// Live execution backends for the pool ports (RFC-035 B5 / RFC-038).
export { createOmniaPoolLivePorts } from './live-ports.js';
export type { OmniaPoolLivePorts, OmniaPoolLivePortsDeps } from './live-ports.js';

export {
  commitToPool,
  acceptCommitment,
  createPositionFromCommitment,
  issueLpReceipt,
  depositToPool,
} from './deposit.js';

export {
  allocatePositionCapital,
  releaseAllocation,
  verifyAllocationRecovery,
  confirmAllocationRecovery,
  rebalancePoolCapital,
  quiescePosition,
} from './allocate.js';

export {
  executeAutonomousRebalanceStep,
  prepareRebalanceStep,
} from './autonomous-rebalance.js';
export type {
  AutonomousRebalanceOptions,
  AutonomousRebalanceResult,
  PreparedRebalanceStep,
  RebalanceChannelUpdate,
} from './autonomous-rebalance.js';

export {
  recordPoolFee,
  computeUnclaimedFees,
  claimFees,
  compoundFees,
  getUtilisation,
  toOmniaPoolFeeRecord,
} from './fees.js';

export { computePoolNAV, computePoolRiskScore } from './nav.js';

export { createChannelLoader, loadChannelFromSnapshotStore, saveChannelSnapshot } from './load-channel.js';
export type { ChannelSnapshotStore } from './load-channel.js';
export { createDurableChannelSnapshotStore } from './durable-channel-store.js';
export type { DurableChannelSnapshotStore, DurableChannelSnapshotStoreOptions } from './durable-channel-store.js';

export { maybeSignTransition, commitRegistryTransition } from './rooting.js';

export {
  withdrawLiquidity,
  approveWithdrawal,
  executePoolPayout,
} from './withdraw.js';

export type {
  DepositToPoolResult,
  CreateOmniaPoolParams,
  OmniaPoolDeploymentContext,
  OmniaPoolAllocationContext,
  PoolSigner,
  OmniaExecutionPort,
  ChannelCloseResult,
  FactoryExecutionPort,
  RouterExecutionPort,
  SpliceExecutionPort,
  VtxoExecutionPort,
  RegistryRootingContext,
  OmniaPoolFeeRecord,
  PoolNAV,
  OmniaPool,
  AllocationTarget,
  WithdrawLiquidityOptions,
  OmniaPoolWithdrawalResult,
  ClaimFeesOptions,
  CompoundFeesOptions,
  AllocatePositionCapitalParams,
  AllocationResult,
  ReleaseAllocationParams,
  RebalanceAllocationParams,
  ExecutePoolPayoutParams,
  PayoutFinality,
  RecordPoolFeeParams,
} from './types.js';
