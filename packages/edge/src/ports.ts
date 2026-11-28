/**
 * Port interfaces for @totemsdk/edge.
 *
 * All ports are interfaces only. Callers inject implementations at runtime.
 * @totemsdk/edge ships no proof creation/verification implementations.
 */

import type { EdgeOperationResult } from './types.js';
import type { EdgeIntelligencePort } from '@totemsdk/intelligence';
import type { EdgeDecisionPort } from '@totemsdk/decision';
import type { PersistencePorts } from '@totemsdk/storage';
import type { SettlementStatusProjection } from '@totemsdk/agent-policy';

export type { EdgeIntelligencePort } from '@totemsdk/intelligence';
export type { EdgeDecisionPort } from '@totemsdk/decision';

/**
 * A rail-agnostic payment receipt reference (RFC-083 §3.5).
 *
 * Exactly one of the optional fields is populated for a successful payment,
 * according to the rail that settled it:
 * - `txpowId` — an actual Minima L1 TxPoW identifier, set only for on-chain
 *   (L1) payments.
 * - `executionRef` — a non-secret L2 execution reference (e.g. the payment
 *   hash), set only for off-chain (Omnia/VTXO/statechain) payments.
 *
 * A secret witness (such as an HTLC preimage) MUST NOT be returned here.
 * Legacy clients that require an L1 `txpowId` for an L2 payment must treat
 * the absent field as "unsupported" — never a fabricated identifier.
 */
export interface EdgePaymentReceipt {
  txpowId?: string;
  executionRef?: string;
}

export interface EdgePaymentPort {
  pay(params: {
    recipient: string;
    amount: string;
    tokenId?: string;
    memo?: string;
  }): Promise<EdgeOperationResult<EdgePaymentReceipt>>;
}

/**
 * Settlement status and reconciliation port (RFC-083 §4).
 *
 * Edge owns the query/reconcile contract; concrete adapters own the rail
 * verification. Status is always computed from evidence, never trusted as
 * supplied authority. A durable reconciler freezes ambiguous attempts rather
 * than silently releasing them.
 */
export interface SettlementStatusPort {
  getSettlementStatus(params: {
    settlementId: string;
    attemptId: string;
  }): Promise<EdgeOperationResult<SettlementStatusProjection>>;
  reconcileSettlement(params: {
    settlementId: string;
  }): Promise<EdgeOperationResult<SettlementStatusProjection>>;
}

export interface EdgeOmniaPort {
  getChannels(params?: Record<string, unknown>): Promise<EdgeOperationResult<{ channels: unknown[] }>>;
  openChannel(params: Record<string, unknown>): Promise<EdgeOperationResult>;
  pay(params: Record<string, unknown>): Promise<EdgeOperationResult>;
  settle(params: Record<string, unknown>): Promise<EdgeOperationResult>;
  closeChannel(params: Record<string, unknown>): Promise<EdgeOperationResult>;
  getRoute(params: Record<string, unknown>): Promise<EdgeOperationResult>;
  payMultiHop(params: Record<string, unknown>): Promise<EdgeOperationResult>;
  getSwapRate(params: Record<string, unknown>): Promise<EdgeOperationResult>;
  createFactory(params: Record<string, unknown>): Promise<EdgeOperationResult>;
  openVirtualChannel(params: Record<string, unknown>): Promise<EdgeOperationResult>;
  closeFactory(params: Record<string, unknown>): Promise<EdgeOperationResult>;
  spliceIn(params: Record<string, unknown>): Promise<EdgeOperationResult>;
  spliceOut(params: Record<string, unknown>): Promise<EdgeOperationResult>;
}

export interface EdgeLiquidityPort {
  getBalance(address: string): Promise<EdgeOperationResult<{ balance: string; tokenId: string }>>;
  getUtxos(address: string): Promise<EdgeOperationResult<{ utxos: unknown[] }>>;
}

export interface EdgeProofPort {
  createProof(params: {
    subject: string;
    claims: unknown[];
    context?: Record<string, unknown>;
  }): Promise<EdgeOperationResult<{ proofId: string; proof: unknown }>>;

  verifyProof(params: {
    proof: unknown;
    subject?: string;
  }): Promise<EdgeOperationResult<{ valid: boolean; reason?: string }>>;
}

export interface EdgeLocationPort {
  createClaim(params: {
    subjectId: string;
    deviceId: string;
    deviceClass?: string;
    operatorId?: string;
    observedAt?: number;
    location: { lat: number; lon: number; altitudeM?: number; accuracyM?: number };
    source: {
      type: string;
      fixType?: string;
      satellitesUsed?: number;
      hdop?: number;
      vdop?: number;
      pdop?: number;
      rawPayloadHash?: string;
      nmeaPayloadHash?: string;
      spoofingFlag?: boolean;
      jammingFlag?: boolean;
      metadata?: Record<string, unknown>;
    };
    challenge?: {
      nonce: string;
      issuedAt: number;
      expiresAt?: number;
      verifierId: string;
    };
    corroboration?: {
      beaconsSeen?: string[];
      wifiFingerprints?: string[];
      cellTowers?: string[];
      lorawanGateways?: string[];
      networkProfileId?: string;
      nearbyDeviceProofIds?: string[];
      metadata?: Record<string, unknown>;
    };
    metadata?: Record<string, unknown>;
  }): Promise<EdgeOperationResult<{ claimId: string; claim: unknown }>>;

  scoreClaim(params: {
    claim: unknown;
    options?: {
      accuracyThresholdM?: number;
      weakAccuracyThresholdM?: number;
      maxAgeMs?: number;
      now?: number;
      strongSatellites?: number;
      strongHdop?: number;
    };
  }): Promise<EdgeOperationResult<{ score: number; level: string; positiveSignals: string[]; negativeSignals: string[] }>>;

  createTrail(params: {
    subjectId: string;
    deviceId: string;
    samples: Array<{
      observedAt: number;
      location: { lat: number; lon: number; altitudeM?: number; accuracyM?: number };
      headingDeg?: number;
      speedMps?: number;
      accuracyM?: number;
      source?: {
        type: string;
        fixType?: string;
        satellitesUsed?: number;
        hdop?: number;
        rawPayloadHash?: string;
        nmeaPayloadHash?: string;
        spoofingFlag?: boolean;
        jammingFlag?: boolean;
        metadata?: Record<string, unknown>;
      };
    }>;
    metadata?: Record<string, unknown>;
    maxSpeedMps?: number;
  }): Promise<EdgeOperationResult<{ trailId: string; trail: unknown }>>;

  createProof(params: {
    claim: unknown;
    context?: Record<string, unknown>;
  }): Promise<EdgeOperationResult<{ proofId: string; proof: unknown }>>;

  verifyProof(params: {
    proof: unknown;
    now?: number;
  }): Promise<EdgeOperationResult<{ valid: boolean; reason?: string; expired?: boolean; signerAddress?: string; claimId?: string }>>;
}

export interface EdgeLookupPort {
  lookup(params: {
    query: string;
    kind?: string;
  }): Promise<EdgeOperationResult<{ results: unknown[] }>>;

  watch(params: {
    address: string;
    onUpdate: (data: unknown) => void;
  }): Promise<EdgeOperationResult<{ unsubscribe: () => void }>>;

  /**
   * Query the lookup network for registered apps or agents.
   * Returns an empty array if no lookup port is configured on the node.
   */
  query(params:
    | {
        kind: 'app';
        category?: string[];
        authorAddress?: string;
        minVersion?: number;
        freeOnly?: boolean;
        limit?: number;
      }
    | {
        kind: 'agent';
        capabilityName?: string;
        tags?: string[];
        maxPricePerCall?: number;
        maxLatencyMs?: number;
        limit?: number;
      }
  ): Promise<EdgeOperationResult<{ results: Array<{ id: string; manifest: Uint8Array; nodeId: string }> }>>;

  announce(params:
    | {
        kind: 'app';
        /** WOTS-signed manifest (SignedManifest from @totemsdk/manifest). */
        signed: unknown;
        appId: string;
        expiresAt: number;
        authorAddress?: string;
        isFree?: boolean;
      }
    | {
        kind: 'agent';
        /** WOTS-signed manifest (SignedManifest from @totemsdk/manifest). */
        signed: unknown;
        capabilityId: string;
        expiresAt: number;
        tags?: string[];
        pricePerCall?: number;
        latencyMs?: number;
      }
  ): Promise<EdgeOperationResult>;
}

export interface EdgePolicyPort {
  check(params: {
    action: string;
    subject: string;
    context?: Record<string, unknown>;
    /** Full agent proposal (when available — richer than flat action/subject). */
    proposal?: {
      id: string;
      agentId: string;
      intent: {
        type: string;
        amount?: string;
        tokenId?: string;
        recipient?: string;
        reason?: string;
        risk?: string;
      };
      explanation: string;
      confidence: number;
      createdAt: number;
    };
  }): Promise<EdgeOperationResult<{ allowed: boolean; reason?: string }>>;
}

export interface EdgeIdentityPort {
  resolve(identityId: string): Promise<EdgeOperationResult<{ identity: unknown }>>;
  verify(proof: unknown): Promise<EdgeOperationResult<{ valid: boolean; address?: string }>>;
}

export interface EdgeManifestPort {
  sign(manifest: unknown, seed: Uint8Array, keyIndex: number): Promise<EdgeOperationResult<{ signed: unknown }>>;
  verify(signed: unknown): Promise<EdgeOperationResult<{ valid: boolean; reason?: string }>>;
}

/**
 * Optional intelligence port for @totemsdk/edge.
 *
 * The canonical `EdgeIntelligencePort` contract lives in @totemsdk/intelligence
 * (so adapters such as `@totemsdk/qvac/edge` can implement it without depending
 * on edge). Edge re-exports it here and hosts implementations on
 * `EdgeRuntimePorts.intelligence`. Provide at runtime via
 * `createEdgeIntelligencePort(provider)` from @totemsdk/intelligence, or via
 * `@totemsdk/qvac/edge`'s `createQvacEdgeIntelligencePort`.
 *
 * @totemsdk/edge itself never depends on QVAC or any concrete provider.
 */

/**
 * Port for WOTS key-lease coordination.
 *
 * Implementations must ensure that a WOTS key index is reserved exclusively
 * before any signing operation consumes it. This prevents double-spend of a
 * one-time WOTS key slot in concurrent or distributed environments.
 *
 * Wire this port to @totemsdk/wots-lease's LocalLeaseProvider or any
 * distributed provider in the lease chain.
 */
export interface EdgeKeyLeasePort {
  /** Reserve a key index for signing. Returns a reservation token. */
  reserve(keyIndex: number): Promise<{ reservationId: string }>;
  /** Commit the reservation — the key has been used successfully. */
  commit(reservationId: string): Promise<void>;
  /** Burn the reservation without using the key (on error or cancellation). */
  burn(reservationId: string): Promise<void>;
}

export interface EdgeRuntimePorts {
  payment?: EdgePaymentPort;
  settlementStatus?: SettlementStatusPort;
  omnia?: EdgeOmniaPort;
  liquidity?: EdgeLiquidityPort;
  proof?: EdgeProofPort;
  lookup?: EdgeLookupPort;
  location?: EdgeLocationPort;
  policy?: EdgePolicyPort;
  identity?: EdgeIdentityPort;
  manifest?: EdgeManifestPort;
  /** Optional local intelligence/inference surface. */
  intelligence?: EdgeIntelligencePort;
  /**
   * Optional bounded decision surface — a sibling of intelligence, not an
   * intelligence domain. Host implementations via `createEdgeDecisionPort`
   * from @totemsdk/decision.
   */
  decision?: EdgeDecisionPort;
  /** WOTS key-lease coordination — required before any signing operation. */
  keyLease?: EdgeKeyLeasePort;
  /** Bidirectional byte-stream transport (WebSocket, Hyperswarm, WebRTC, stdio). */
  stream?: EdgeStreamPort;
  /** Publish-subscribe transport (MQTT-compatible, protocol-agnostic). */
  pubsub?: EdgePubSubPort;
  /**
   * RFC-007 Amendment A: optional transactional KV substrate. Required when a
   * configured feature declares `durable`/`needsArtifacts`; validated by
   * `assertPersistence()` at construction.
   */
  storage?: PersistencePorts['storage'];
  /**
   * RFC-007 Amendment A: optional artifact byte store. Separate from `storage`
   * (bytes vs. metadata); required when a feature declares `needsArtifacts`.
   */
  artifacts?: PersistencePorts['artifacts'];
}

/**
 * Bidirectional byte-stream transport port.
 *
 * Wraps @totemsdk/stream-transport's IStreamTransport as a first-class
 * Edge runtime port. Use for P2P channel messaging, lookup node connections,
 * or any protocol that needs a raw bidirectional byte pipe.
 */
export interface EdgeStreamPort {
  /** Send raw bytes to the remote peer. */
  send(data: Uint8Array): void;
  /** Register a handler for inbound data. */
  onData(handler: (data: Uint8Array) => void): () => void;
  /** Register a handler for connection close. */
  onClose(handler: () => void): () => void;
  /** Register a handler for transport errors. */
  onError(handler: (err: Error) => void): () => void;
  /** Close the connection. */
  close(): void;
}

/**
 * Publish-subscribe transport port.
 *
 * Wraps @totemsdk/pubsub-transport's IPubSubTransport as a first-class
 * Edge runtime port. Protocol-agnostic — works with MQTT brokers, in-process
 * event buses, or any pub/sub backend.
 */
export interface EdgePubSubPort {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  subscribe(topic: string): Promise<{ topic: string; unsubscribe(): Promise<void> }>;
  publish(topic: string, payload: string | Uint8Array): Promise<void>;
  onMessage(handler: (message: { topic: string; payload: Uint8Array }) => void): () => void;
}
