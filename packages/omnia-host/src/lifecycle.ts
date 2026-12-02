import path from 'node:path';
import type { OmniaHostConfig } from './config.js';
import { ObservationBus } from './observe/bus.js';
import { ObservationEmitter, channelTransitionHash } from './observe/emitter.js';
import { createSqliteObservationStore } from './observe/store.js';
import { createObservationSnapshot } from './observe/snapshot.js';
import { atomsToAmount, buildScriptProof, bytesToHex, coinAmountAtoms } from '@totemsdk/core';
import { createUpdateChecker } from '@totemsdk/manifest';
import { SyncSqliteStore } from '@totemsdk/storage/sqlite-sync';
import { PersistentMap, HOST_NAMESPACES } from './stores/persistent-map.js';
import type { ObservationStore } from './observe/types.js';
import type { SpliceExpectation } from './peer-guards.js';
import type { OmniaSwarm, ChannelSigner, WotsLeaseProviderLike, MinimalChainProvider } from '@totemsdk/omnia';
import {
  createOmniaIntegration,
  createOmniaSwarm,
  setSigningJournal,
  signingJournalIsInMemory,
  STATE_SEQUENCE_PORT,
  advanceUnilateralClose,
  startUnilateralClose,
  timeoutHTLC,
} from '@totemsdk/omnia';
import { SqliteChannelStore } from './stores/sqlite-store.js';
import { OperationStore } from './stores/operations.js';
import type { OmniaChannel } from '@totemsdk/omnia';
import { createControlServer, type ControlServer } from './api/jsonrpc.js';
import { createTotemNodeAdapter, type TotemNodeAdapter } from './chain/totem-node-adapter.js';
import { channelGraphEdges, InProcessRoutingProvider, type RoutingProvider } from './router/routing-provider.js';
import { createRouterLedgerAdapter } from './stores/router-ledger-adapter.js';
import { createHostDurableStores } from './stores/host-durable-stores.js';
import { createPendingSpliceStore } from './stores/pending-splice-store.js';
import { createDurableRouterLedger } from '@totemsdk/omnia-router';
import type { ChannelGraphEdge } from '@totemsdk/omnia-router';
import type { JsonRpcHandler } from './api/jsonrpc.js';
import {
  createHyperswarmHubNetwork,
  createWebSocketHubServer,
  type HubNetwork,
  type WebSocketHubServer,
} from '@totemsdk/p2p-hub';
import { createHostMethods, reconcilePendingCloses, recoverPendingSplices, settlementInclusion, type HostApiContext, type OperationStoreLike, type PendingSettlementClose, type PendingFactoryClose } from './api/methods.js';
import { ReplyCache } from './reply-cache.js';
import {
  acceptFactory,
  assertFactoryFinalized,
  assertFactoryFinalizedWithChain,
  buildFactoryOpening,
  buildFactorySettlement,
  signFactorySettlement,
  signVirtualChannelOpen,
  signVirtualChannelClose,
  buildVirtualChannelOpen,
  buildVirtualChannelClose,
} from '@totemsdk/omnia-factory';
import {
  acceptSplice,
  quiesceChannel,
  validateSpliceProposal,
  previewQuiescedChannel,
  observeSpliceSuccessor,
} from '@totemsdk/omnia-splice';
import type { ChannelFactory, FactoryFundingMaterial, FactoryParticipant, WotsLeaseBundle } from '@totemsdk/omnia-factory';
import type { PendingSpliceRecord, SpliceAcceptance, SpliceLeaseProvider, SpliceProposal } from '@totemsdk/omnia-splice';
import { channelLockKey, withChannelLock } from './channel-lock.js';
import { createFactoryAuthorizer, type FactoryAuthorizer } from './factory-approval.js';
import { createChannelWatchService, type ChannelWatchService } from './watch.js';
import {
  createChainAllocationRecoveryVerifier,
  createChainVtxoClaimVerifier,
} from './verifiers.js';
import {
  assertFactoryCloseSettlement,
  assertFactoryCommitment,
  assertFactorySettlementDraft,
  assertOffChainFactoryCommitment,
  assertSpliceFinalized,
  assertVcFinalized,
  isChannelPeer,
  resolveFactoryFundingTarget,
  type PendingVcAcceptance,
} from './peer-guards.js';


/**
 * OMN-022: rebuild a peer-proposed virtual-channel open from the locally held
 * factory and require the commitments to match. Returns the local plan — the
 * peer's plan object is only ever an assertion to check, never the thing we
 * sign.
 */
export function verifyVirtualChannelOpenPlan(
  factory: ChannelFactory,
  payload: { vcId?: string; plan?: unknown },
): ReturnType<typeof buildVirtualChannelOpen> {
  const peerPlan = payload.plan as {
    vcId?: string;
    parties?: [string, string];
    amounts?: Record<string, bigint>;
    commitment?: Uint8Array | string;
  } | undefined;
  if (!peerPlan || typeof peerPlan.vcId !== 'string' || !peerPlan.parties || !peerPlan.amounts) {
    throw new Error('VC_PROPOSAL carries an incomplete vc-open plan');
  }
  if (peerPlan.vcId !== payload.vcId) {
    throw new Error('VC_PROPOSAL vcId does not match its plan');
  }
  const localPlan = buildVirtualChannelOpen(factory, peerPlan.parties, peerPlan.amounts, peerPlan.vcId);
  const peerCommitment = typeof peerPlan.commitment === 'string'
    ? peerPlan.commitment.replace(/^0x/i, '')
    : bytesToHex(peerPlan.commitment ?? new Uint8Array()).replace(/^0x/i, '');
  if (peerCommitment.toLowerCase() !== bytesToHex(localPlan.commitment).replace(/^0x/i, '').toLowerCase()) {
    throw new Error('VC_PROPOSAL commitment does not match local factory state');
  }
  return localPlan;
}

export interface OmniaHostDependencies {
  createSwarm?: (config: Parameters<typeof createOmniaSwarm>[0]) => Promise<OmniaSwarm>;
  swarm?: OmniaSwarm;
  channelStore?: Map<string, OmniaChannel>;
  operationStore?: OperationStore | Pick<OperationStore, 'close'>;
  signer?: ChannelSigner;
  leaseProvider?: WotsLeaseProviderLike;
  /** RFC-058 signer port; defaults to a local signer in CLI deployments. */
  signerPort?: import('@totemsdk/omnia').SignerPort;
  chainProvider?: MinimalChainProvider;
  controlServer?: ControlServer;
  chainAdapter?: TotemNodeAdapter;
  routingProvider?: RoutingProvider;
  methods?: Map<string, JsonRpcHandler>;
  operationStoreForApi?: OperationStoreLike;
  localParticipant?: import('@totemsdk/omnia').ChannelParticipant;
  /** Stable ed25519 native transport keypair (derived from the host seed). */
  transportKeyPair?: { publicKey: Uint8Array; secretKey: Uint8Array };
  /** `0x`-prefixed transport public key published in the signed manifest. */
  transportPubkey?: string;
  /** Test/dev: allow a local-only pay without a peer co-signature (OMN-024). */
  allowLocalOnlyPay?: boolean;
  /** OMN-098 test/dev only: fund a channel without a peer-co-signed initial state. */
  allowLocalOnlyOpen?: boolean;
  /** OMN-042: trusted chain verifier for VTXO exit transactions. */
  vtxoExitVerifier?: import('@totemsdk/vtxo').VtxoExitVerifier;
  /** OMN-025: verifier for an exit entitlement's witness. */
  vtxoExitWitnessVerifier?: import('@totemsdk/vtxo').VerifyExitEntitlementOptions['verifyWitness'];
  /** OMN-043: live execution ports for pool capital allocation. */
  allocationContext?: import('@totemsdk/omnia-pool').OmniaPoolAllocationContext;
  /**
   * OMN-114: override the chain-backed allocation recovery verifier. The
   * default host supplies one built from its chain provider, so a release can
   * never restore availability on a caller assertion alone.
   */
  allocationRecoveryVerifier?: HostApiContext['allocationRecoveryVerifier'];
  /**
   * OMN-007: override the chain-backed VTXO claim signature verifier. The
   * default host supplies one that verifies WOTS signatures over the canonical
   * claim preimage.
   */
  vtxoClaimVerifier?: import('@totemsdk/vtxo').VtxoClaimSignatureVerifier;
  /**
   * OMN-172: confirmations required before a cooperative settle or factory
   * close is recorded as closed (default 1).
   */
  settlementMinConfirmations?: number;
  /**
   * OMN-176 explicit per-call capability: allow openChannel to name a funding
   * coin/address/pubkey outside the configured funding policy. Off by default.
   */
  allowExplicitFundingSource?: boolean;
  /**
   * OMN-039: durable append-only record of signing intents. Supply a durable
   * implementation in production so a crash cannot erase the WOTS watermark.
   */
  signingJournal?: import('@totemsdk/omnia').SigningIntentJournal;
  /**
   * R2-CON-6: optional compare-and-set store used to reserve
   * `(channel, sequence)` for exactly one settlement digest across processes.
   * The built-in host state store (`sqlite-sync`) has no `conditionalUpdate`, so
   * this stays unset by default; inject a `@totemsdk/storage` `CasStore`.
   */
  settlementCasStore?: import('@totemsdk/storage').CasStore;
  /**
   * R2-CON-6: require the durable CAS reservation above. When true and no
   * `settlementCasStore` is injected, settlement signing fails closed instead of
   * relying on the in-process lock.
   */
  requireDurableSettlementReplay?: boolean;
  factories?: Map<string, ChannelFactory>;
  factoryBundles?: Record<string, WotsLeaseBundle>;
  /** Authorization gate for peer-initiated factory signing (deny by default). */
  factoryAuthorization?: FactoryAuthorizer;
  /** OMN-023: operator authorization for an inbound splice that reduces local balance. */
  spliceAuthorization?: (request: {
    channelId: string;
    spliceId: string;
    localPartyId: string;
    localBalanceBefore: bigint;
    localBalanceAfter: bigint;
    newTotalValue: bigint;
    withdrawAddress?: string;
  }) => Promise<void> | void;
  spliceProposals?: Map<string, SpliceProposal>;
  spliceAcceptances?: Map<string, SpliceAcceptance>;
  spliceLeaseProvider?: SpliceLeaseProvider;
  /** Opt-in host identity surface (whoami). */
  identity?: {
    address: string;
    publicKeyDigest: string;
    identityId?: string;
    delegation?: unknown;
  };
  /** Boot-time signed EdgeServiceManifest (getManifest). */
  manifest?: unknown;
  /** Optional P2P hub network (tests/embedding). */
  p2pHubNetwork?: HubNetwork;
  /** Observation feed: inject a store/bus (tests/embedding) or disable it. */
  observationStore?: ObservationStore;
  observationBus?: ObservationBus;
  /** Synchronous storage adapter for durable factories/splices/VTXOs/pools. */
  hostStateStore?: SyncSqliteStore;
  observe?: boolean;
  networkId?: string;
  sourceNodeId?: string;
}

export interface OmniaHost {
  readonly config: OmniaHostConfig;
  start(): Promise<void>;
  close(): Promise<void>;
  isStarted(): boolean;
  readonly swarm?: OmniaSwarm;
  readonly channels?: Map<string, OmniaChannel>;
  /** Loopback WebSocket endpoint for local dapps, when enabled (RFC-062). */
  readonly p2pHubUrl?: string;
  /** The control-plane server this host created or was given (undefined after close). */
  readonly controlServer?: ControlServer;
}

/**
 * OMN-181: stable identity for a connected peer, used to partition the reply
 * caches. Authenticated peers are keyed by their public key; an unauthenticated
 * connection still gets its own slot (never shared with another peer).
 */
const peerCacheIds = new WeakMap<object, string>();
let peerCacheSeq = 0;
function peerCacheId(peer: unknown): string {
  const candidate = peer as { pubkey?: unknown; publicKeyDigest?: unknown } | undefined;
  if (candidate && typeof candidate.pubkey === 'string' && candidate.pubkey.length > 0) {
    return `pk:${candidate.pubkey.toLowerCase()}`;
  }
  if (candidate && typeof candidate.publicKeyDigest === 'string' && candidate.publicKeyDigest.length > 0) {
    return `pk:${candidate.publicKeyDigest.toLowerCase()}`;
  }
  if (!candidate || typeof candidate !== 'object') return `anon:${String(peer)}`;
  let id = peerCacheIds.get(candidate as object);
  if (!id) {
    peerCacheSeq += 1;
    id = `conn:${peerCacheSeq}`;
    peerCacheIds.set(candidate as object, id);
  }
  return id;
}

/**
 * Phase-1 lifecycle shell. Subsystems will be attached in later phases while
 * preserving idempotent startup and shutdown for the CLI and embedding users.
 */
export function createOmniaHost(
  config: OmniaHostConfig,
  dependencies: OmniaHostDependencies = {},
): OmniaHost {
  const authorizeFactory: FactoryAuthorizer =
    dependencies.factoryAuthorization ?? createFactoryAuthorizer(config.factoryApproval ?? {});
  let started = false;
  /**
   * OMN-209: single-flight startup. Concurrent start() calls share one attempt
   * so two servers/swarms are never created (and cannot tear each other down).
   */
  let startPromise: Promise<void> | undefined;
  /**
   * OMN-209: injected handles the host had to close. Closing a resource ends
   * its life, so a later start() must not reuse it.
   */
  const closedHandles = new WeakSet<object>();
  let swarm = dependencies.swarm;
  let ownedSwarm = false;
  let unsubscribe: (() => void) | undefined;
  let unsubscribeTips: (() => void) | undefined;
  let channelStore: Map<string, OmniaChannel> | undefined = dependencies.channelStore;
  let ownedStore: SqliteChannelStore | undefined;
  let operationStore: OperationStoreLike | undefined = dependencies.operationStore && 'get' in dependencies.operationStore
    ? dependencies.operationStore
    : undefined;
  const injectedOperationStore = dependencies.operationStore;
  let ownedOperationStore: OperationStore | undefined;
  let observationStore: ObservationStore | undefined = dependencies.observationStore;
  let ownedObservationStore: ObservationStore | undefined;
  let hostStateStore: SyncSqliteStore | undefined = dependencies.hostStateStore;
  let ownedHostStateStore: SyncSqliteStore | undefined;
  const observationBus = dependencies.observationBus ?? new ObservationBus();
  let observation: ObservationEmitter | undefined;
  let controlServer: ControlServer | undefined = dependencies.controlServer;
  let ownedControlServer = false;
  let chainAdapter: TotemNodeAdapter | undefined = dependencies.chainAdapter;
  let ownedChainAdapter = false;
  let routingProvider = dependencies.routingProvider ?? new InProcessRoutingProvider();
  let watchService: ChannelWatchService | undefined;
  let p2pHubServer: WebSocketHubServer | undefined;
  let p2pHubUrl: string | undefined;
  let updateChecker: ReturnType<typeof createUpdateChecker> | undefined;

  const available = <T extends object>(injected: T | undefined): boolean =>
    !!injected && !closedHandles.has(injected);

  return {
    config,

    get swarm(): OmniaSwarm | undefined {
      return swarm;
    },
    get channels(): Map<string, OmniaChannel> | undefined {
      return channelStore;
    },
    get p2pHubUrl(): string | undefined {
      return p2pHubUrl;
    },
    get controlServer(): ControlServer | undefined {
      return controlServer;
    },

    start(): Promise<void> {
      if (started) return Promise.resolve();
      if (startPromise) return startPromise;
      let settle!: (error?: unknown) => void;
      const gate = new Promise<void>((resolve, reject) => {
        settle = (error?: unknown) => { if (error === undefined) resolve(); else reject(error); };
      });
      startPromise = gate;
      let done = false;
      const finish = (error?: unknown): void => {
        if (done) return;
        done = true;
        if (startPromise === gate) startPromise = undefined;
        settle(error);
      };
      void (async () => {
        try {
          await runStart();
          finish();
        } catch (error) {
          finish(error);
        }
      })();
      return gate;
    },

    async close(): Promise<void> {
      if (!started) return;
      watchService?.stop();
      watchService = undefined;
      unsubscribe?.();
      unsubscribe = undefined;
      unsubscribeTips?.();
      unsubscribeTips = undefined;
      updateChecker?.stop();
      updateChecker = undefined;
      await p2pHubServer?.close().catch(() => undefined);
      p2pHubServer = undefined;
      p2pHubUrl = undefined;
      if (controlServer) {
        closedHandles.add(controlServer);
        await controlServer.close().catch(() => undefined);
      }
      controlServer = undefined;
      ownedControlServer = false;
      if (chainAdapter) {
        closedHandles.add(chainAdapter);
        chainAdapter.close();
      }
      chainAdapter = undefined;
      ownedChainAdapter = false;
      if (swarm) {
        closedHandles.add(swarm);
        await swarm.close().catch(() => undefined);
      }
      // OMN-209: clear every handle. Leaving the closed DB/swarm/adapter in
      // place made a subsequent start() report success while every state write
      // failed on a closed store.
      swarm = undefined;
      ownedSwarm = false;
      if (ownedOperationStore) await ownedOperationStore.close();
      ownedOperationStore = undefined;
      operationStore = undefined;
      if (ownedObservationStore) await ownedObservationStore.close();
      ownedObservationStore = undefined;
      observationStore = available(dependencies.observationStore as object | undefined)
        ? dependencies.observationStore
        : undefined;
      observation = undefined;
      if (ownedHostStateStore) ownedHostStateStore.close();
      ownedHostStateStore = undefined;
      hostStateStore = available(dependencies.hostStateStore ?? undefined)
        ? dependencies.hostStateStore
        : undefined;
      if (ownedStore) ownedStore.close();
      ownedStore = undefined;
      channelStore = dependencies.channelStore;
      routingProvider = dependencies.routingProvider ?? new InProcessRoutingProvider();
      started = false;
    },

    isStarted(): boolean {
      return started;
    },
  };

  async function runStart(): Promise<void> {
      // OMN-039: install the durable signing-intent journal before any state
      // can be signed. Without one the in-memory default is used.
      if (dependencies.signingJournal) {
        setSigningJournal(dependencies.signingJournal);
      } else if (signingJournalIsInMemory()) {
        // OMN-108: without a durable journal the signing watermark dies with the
        // process and independent hosts do not share it. Refuse to pretend.
        console.warn(
          '[omnia-host] no durable signing journal configured: WOTS signing intents are held in '
          + 'memory only. Set `signingJournal` to a durable store before running a production host.',
        );
      }
      if (!channelStore) {
        ownedStore = new SqliteChannelStore(config.dbPath);
        channelStore = ownedStore;
      }
      // CAN-002: recovered channels must carry the local signer so the router can
      // identify the counterparty (otherwise multi-hop payments loop back).
      if (channelStore instanceof SqliteChannelStore) {
        channelStore.setLocalSigner(dependencies.signer);
      }
      if (!operationStore) {
        if (injectedOperationStore && closedHandles.has(injectedOperationStore)) {
          // The host closed this injected store on shutdown; never reuse it.
        } else if (injectedOperationStore) {
          operationStore = 'get' in injectedOperationStore ? injectedOperationStore : undefined;
        } else {
          ownedOperationStore = new OperationStore(config.dbPath);
          operationStore = ownedOperationStore;
        }
      }
      if (config.updateCheckUrl) {
        updateChecker = createUpdateChecker({
          url: config.updateCheckUrl,
          installed: config.updateCheckPackages,
          intervalMs: config.updateCheckIntervalMs,
          onResult: (result) => {
            const updates = result.updates
              .map((u) => `${u.name} ${u.installed}->${u.recommended ?? u.newest}`)
              .join(', ');
            const advisories = result.advisories.map((a) => `${a.id}(${a.severity})`).join(', ');
            console.log(
              `[omnia-host] updates available: ${updates || 'none'}` +
                (advisories ? `; advisories: ${advisories}` : ''),
            );
            void observation?.emit({
              domain: 'node',
              kind: 'update.available',
              phase: 'observed',
              entity: { type: 'node', id: config.localPartyId ?? 'omnia-host' },
              data: {
                updates: result.updates,
                advisories: result.advisories,
                unknownInstalled: result.unknownInstalled,
              },
            });
          },
          onError: (err) => {
            console.warn('[omnia-host] update check failed:', err instanceof Error ? err.message : String(err));
          },
        });
        updateChecker.start();
      }

      const observeEnabled = dependencies.observe === true || (dependencies.observe !== false && config.observeDisabled !== true && config.observeDbPath !== undefined);
      if (observeEnabled && !observationStore) {
        const observePath = config.observeDbPath ?? path.join(path.dirname(config.dbPath), 'observe.sqlite');
        try {
          ownedObservationStore = await createSqliteObservationStore(observePath);
          observationStore = ownedObservationStore;
        } catch (err) {
          console.error('[omnia-host] observation store disabled:', err instanceof Error ? err.message : String(err));
        }
      }
      if (observationStore) {
        observation = new ObservationEmitter({
          store: observationStore,
          bus: observationBus,
          networkId: config.networkId ?? dependencies.networkId ?? 'omnia',
          sourceNodeId: config.sourceNodeId ?? dependencies.sourceNodeId ?? config.localPartyId ?? 'omnia-host',
        });
      }
      if (!hostStateStore) {
        try {
          ownedHostStateStore = new SyncSqliteStore(config.dbPath);
          hostStateStore = ownedHostStateStore;
        } catch (err) {
          console.error('[omnia-host] host-state store disabled:', err instanceof Error ? err.message : String(err));
        }
      }
      if (!hostStateStore) {
        // R2-HOST-3: do not pretend a broadcast-but-unconfirmed close is
        // durable when there is nowhere to write it. This is loud on purpose:
        // a restart would otherwise strand every `closing_mutual` channel.
        console.warn(
          '[omnia-host] no durable host-state store: pending settlement/factory closes are held in '
          + 'memory only and will not survive a restart',
        );
      }
      const hostMap = <V>(namespace: string, injected?: Map<string, V>): Map<string, V> =>
        injected ?? (hostStateStore ? new PersistentMap<V>(hostStateStore, namespace) : new Map<string, V>());
      if (!swarm) {
        // OMN-209: an injected swarm the host already closed is not revivable;
        // build a fresh one instead (two hosts sharing one closed swarm was the
        // "reports started but every write fails" failure mode).
        const injectedSwarm = dependencies.swarm && !closedHandles.has(dependencies.swarm)
          ? dependencies.swarm
          : undefined;
        if (injectedSwarm) {
          swarm = injectedSwarm;
        } else {
          const relay = config.relay
            ? { mode: 'self-hosted' as const, relayUrl: config.relay }
            : { mode: 'native' as const };
          const dhtBootstrap = (process.env.OMNIA_DHT_BOOTSTRAP ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          // Serverless native mode: bind/announce an explicit local interface so
          // peers can reach us directly (multi-homed hosts, netns, VPN, etc.).
          const dhtHost = process.env.OMNIA_DHT_HOST?.trim() || undefined;
          const dhtPort = process.env.OMNIA_DHT_PORT
            ? Number(process.env.OMNIA_DHT_PORT)
            : undefined;
          swarm = await (dependencies.createSwarm ?? createOmniaSwarm)({
            localPubkey: config.localPubkey,
            relay,
            ...(dhtBootstrap.length ? { bootstrap: dhtBootstrap } : {}),
            ...(dependencies.transportKeyPair ? { keyPair: dependencies.transportKeyPair } : {}),
            ...(dhtHost ? { host: dhtHost } : {}),
            ...(dhtPort ? { port: dhtPort } : {}),
          });
          ownedSwarm = true;
        }
      }
      if (!chainAdapter) {
        const injectedAdapter = dependencies.chainAdapter && !closedHandles.has(dependencies.chainAdapter)
          ? dependencies.chainAdapter
          : undefined;
        if (injectedAdapter) {
          chainAdapter = injectedAdapter;
        } else {
          const rpc = new URL(config.chainRpcUrl);
          chainAdapter = createTotemNodeAdapter({
            host: rpc.hostname,
            port: Number(rpc.port || (rpc.protocol === 'https:' ? 443 : 80)),
            password: config.chainRpcPassword,
            ssl: rpc.protocol === 'https:',
          });
          ownedChainAdapter = true;
        }
      }
      if (config.genesisHash) {
        const adapter = chainAdapter as { getGenesisHash?: () => Promise<string | undefined> };
        const observed = await adapter.getGenesisHash?.();
        if (!observed) {
          throw new Error(
            `OMNIA_GENESIS_HASH is set but the chain provider does not expose a genesis hash; refusing to start`,
          );
        }
        if (observed.toLowerCase() !== config.genesisHash.toLowerCase()) {
          throw new Error(
            `Chain genesis mismatch: expected ${config.genesisHash}, node reports ${observed}`,
          );
        }
      }
      if (config.p2pHubUrl) {
        // Shared-hub client mode: another process owns the hub. The host only
        // advertises the URL; it must not start a competing local hub.
        p2pHubUrl = config.p2pHubUrl;
      } else if (config.p2pHubPort !== undefined || dependencies.p2pHubNetwork) {
        const native = (swarm as { nativeSwarm?: () => unknown }).nativeSwarm?.();
        const network = dependencies.p2pHubNetwork ?? await createHyperswarmHubNetwork(
          native ? { swarm: native } : {},
        );
        p2pHubServer = await createWebSocketHubServer({
          network,
          host: config.p2pHubHost ?? '127.0.0.1',
          port: config.p2pHubPort ?? 0,
          ...(config.p2pHubToken ? { token: config.p2pHubToken } : {}),
          ...(config.p2pHubOrigins ? { allowedOrigins: config.p2pHubOrigins } : {}),
          ...(config.p2pHubTopics ? { allowedTopicPrefixes: config.p2pHubTopics } : {}),
        });
        const address = await p2pHubServer.listen();
        const host = address.host.includes(':') ? `[${address.host}]` : address.host;
        p2pHubUrl = `ws://${host}:${address.port}`;
      }

      const localParticipant = dependencies.localParticipant ?? (
        config.localPartyId && config.localPubkey && config.localAddressIndex !== undefined
          ? {
              partyId: config.localPartyId,
              publicKeyDigest: config.localPubkey,
              addressIndex: config.localAddressIndex,
              settlementAddress: config.localSettlementAddress,
            }
          : undefined
      );
      // Factory managers default to this node's own lease bundle so the local
      // side can propose/sign without extra wiring. A two-host factory still
      // needs peer coordination (FACTORY_PROPOSAL/ACCEPT).
      const factoryBundles = dependencies.factoryBundles ?? (
        localParticipant && dependencies.signer && dependencies.leaseProvider
          ? {
              [localParticipant.partyId]: {
                signer: dependencies.signer,
                leaseProvider: dependencies.leaseProvider,
              } as WotsLeaseBundle,
            }
          : undefined
      );
      const factories = dependencies.factories ?? (
        factoryBundles ? hostMap<ChannelFactory>(HOST_NAMESPACES.factories) : undefined
      );

      const localBundle = localParticipant
        ? factoryBundles?.[localParticipant.partyId]
        : undefined;

      const spliceLeaseProvider = dependencies.spliceLeaseProvider ?? (
        dependencies.signer && dependencies.leaseProvider
          ? {
              signer: dependencies.signer,
              wotsLease: dependencies.leaseProvider,
              ...(chainAdapter
                ? { broadcast: (txHex: string) => chainAdapter!.broadcastTxPoW(txHex) }
                : {}),
            }
          : undefined
      );
      const spliceProposals = hostMap<SpliceProposal>(HOST_NAMESPACES.spliceProposals, dependencies.spliceProposals);
      const spliceAcceptances = hostMap<SpliceAcceptance>(HOST_NAMESPACES.spliceAcceptances, dependencies.spliceAcceptances);
      // R2-CON-8/9: the durable records these flows own. They are backed by the
      // host's SQLite store through the shared revision-CAS snapshot adapter —
      // no second storage format, no in-memory stand-in for a durability claim.
      const durableStores = hostStateStore ? createHostDurableStores(hostStateStore) : undefined;
      const factoryStore = durableStores?.factoryStore;
      const spliceStore = durableStores?.spliceStore;
      const pendingSplices = durableStores?.pendingSplices
        ?? createPendingSpliceStore(new Map<string, PendingSpliceRecord>());
      /** VC proposals this host co-signed, awaiting VC_FINALIZED (CAN-007). */
      const vcAcceptances = new Map<string, PendingVcAcceptance>();
      /** CAN-019: totals/split this host signed for an outstanding splice. */
      const spliceExpectations = new Map<string, SpliceExpectation>();
      /** Funding digests this host already signed, so a retry cannot burn leaves (CAN-010). */
      const factoryFundingSignatures = new Map<string, string>();

      const onSpliceMessage = (peer: any, msg: any): Promise<void> => withChannelLock(channelLockKey(msg), async () => {
        if (!spliceLeaseProvider || !channelStore) return;
        if (msg?.type !== 'SPLICE_PROPOSAL' && msg?.type !== 'SPLICE_FINALIZED') return;
        const payload = (msg.payload ?? {}) as Record<string, any>;
        try {
          if (msg.type === 'SPLICE_PROPOSAL' && payload.proposal) {
            const proposal = payload.proposal as SpliceProposal;
            let channel = channelStore.get(proposal.channelId) as
              | import('@totemsdk/omnia-splice').QuiescedChannel
              | import('@totemsdk/omnia').OmniaChannel
              | undefined;
            if (!channel) throw new Error(`Splice channel ${proposal.channelId} not found`);
            // R2-HOST-11: validate the request *before* the replay shortcut.
            // The stored acceptance is an answer to exactly this counterparty
            // on exactly this channel; answering first let any peer (or a
            // proposal naming another channel) collect the acceptor signature.
            if (msg.channelId !== proposal.channelId) {
              throw new Error('Splice proposal channel does not match the message channel');
            }
            // OMN-131: only the channel counterparty may propose, and the
            // proposal must validate before anything is persisted.
            if (!isChannelPeer(channel as OmniaChannel, peer?.pubkey, localParticipant?.publicKeyDigest)) {
              throw new Error('Splice proposal is not from the channel counterparty');
            }
            const prior = spliceAcceptances.get(proposal.spliceId);
            if (prior) {
              // A spliceId is unique per channel: an acceptance recorded for a
              // different channel is not an answer to this request.
              if (prior.channelId !== proposal.channelId) {
                throw new Error('Splice proposal spliceId belongs to a different channel');
              }
              await peer.sendMessage({
                type: 'SPLICE_ACCEPT',
                channelId: msg.channelId,
                nonce: msg.nonce,
                payload: { acceptance: prior },
              });
              return;
            }
            const { localPartyId } = validateSpliceProposal(
              previewQuiescedChannel(channel),
              proposal,
              spliceLeaseProvider.signer.publicKeyDigest,
            );
            const localBefore = channel.balances[localPartyId] ?? 0n;
            const localAfter = proposal.params.newBalances[localPartyId] ?? 0n;
            if (localAfter < localBefore && !dependencies.spliceAuthorization) {
              throw new Error('splice-out reducing the local balance requires explicit operator authorization');
            }

            const previous = channel;
            let acceptance;
            try {
              let localChannel = channel;
              if (localChannel.status === 'active') {
                localChannel = await quiesceChannel(localChannel, spliceLeaseProvider);
                channelStore.set(localChannel.channelId, localChannel as unknown as OmniaChannel);
              }
              acceptance = await acceptSplice(localChannel, proposal, spliceLeaseProvider, {
                ...(dependencies.spliceAuthorization
                  ? {
                      authorize: async () => {
                        await dependencies.spliceAuthorization!({
                          channelId: localChannel.channelId,
                          spliceId: proposal.spliceId,
                          localPartyId,
                          localBalanceBefore: localBefore,
                          localBalanceAfter: localAfter,
                          newTotalValue: proposal.params.newTotalValue,
                          withdrawAddress: proposal.params.withdrawAddress,
                        });
                      },
                    }
                  : {}),
              });
            } catch (error) {
              // Roll back the quiesce if signing did not complete.
              channelStore.set(previous.channelId, previous as unknown as OmniaChannel);
              throw error;
            }
            spliceAcceptances.set(proposal.spliceId, acceptance);
            // R2-CON-9: the accepted splice is a durable record, not just a map
            // entry that dies with the process.
            await spliceStore?.saveProposal(proposal);
            await spliceStore?.saveAcceptance(acceptance);
            spliceExpectations.set(proposal.spliceId, {
              channelId: proposal.channelId,
              totalValue: proposal.params.newTotalValue,
              balances: proposal.params.newBalances,
            });
            await peer.sendMessage({
              type: 'SPLICE_ACCEPT',
              channelId: msg.channelId,
              nonce: msg.nonce,
              payload: { acceptance },
            });
            return;
          }
          if (msg.type === 'SPLICE_FINALIZED') {
            // CAN-007: a finalized splice is a claim, not a fact. It must match
            // the acceptance this host produced for that spliceId before any of
            // it reaches the channel store.
            const spliceId = String((payload as any).spliceId ?? '');
            if (!spliceExpectations.has(spliceId)) {
              const proposal = spliceProposals.get(spliceId);
              if (proposal) {
                spliceExpectations.set(spliceId, {
                  channelId: proposal.channelId,
                  totalValue: proposal.params.newTotalValue,
                  balances: proposal.params.newBalances,
                });
              }
            }
            const localSpliceChannel = payload.channelId
              ? (channelStore?.get(String(payload.channelId)) as OmniaChannel | undefined)
              : undefined;
            const { acceptance, channel } = assertSpliceFinalized(
              spliceAcceptances,
              payload,
              spliceExpectations,
              localSpliceChannel,
            );
            // OMN-158: the acceptor observes the successor itself; a peer-named
            // coin is not evidence.
            if (!chainAdapter) {
              throw new Error('SPLICE_FINALIZED requires a chain provider to observe the successor');
            }
            const expected = spliceExpectations.get(spliceId);
            const txId = typeof (payload as { txId?: unknown }).txId === 'string'
              ? (payload as { txId: string }).txId
              : (channel as unknown as { spliceFundingTxId?: string }).spliceFundingTxId;
            if (!txId) throw new Error('SPLICE_FINALIZED carries no splice transaction id');
            const predecessor = localSpliceChannel ?? channel;
            const observed = await observeSpliceSuccessor(chainAdapter, {
              address: channel.fundingAddress,
              tokenId: channel.tokenId,
              amount: expected?.totalValue ?? channel.totalValue,
              confirmations: 1,
              spliceTxId: txId,
              predecessorCoinId: predecessor.latestCoinId ?? predecessor.fundingCoinId,
              requireLineage: true,
            });
            if (!observed) {
              throw new Error('Splice successor was not observed on chain');
            }
            const finalizedChannel: OmniaChannel = {
              ...channel,
              fundingCoinId: observed.coinId,
              status: observed.confirmed ? 'active' : 'funding_pending',
              currentSequence: predecessor.currentSequence,
              updatedAt: Date.now(),
            };
            channelStore.set(finalizedChannel.channelId, finalizedChannel);
            void observation?.emit({
              domain: 'splice', kind: 'splice.finalized', phase: 'confirmed',
              entity: { type: 'channel', id: channel.channelId },
              amounts: { capacity: channel.totalValue !== undefined ? atomsToAmount(channel.totalValue) : undefined, balances: Object.fromEntries(Object.entries(channel.balances ?? {}).map(([k, v]) => [k, atomsToAmount(v)])) },
              data: { spliceId: (payload as any).spliceId, txId: (payload as any).txId },
            });
            if (typeof payload.txId === 'string') {
              await spliceLeaseProvider.wotsLease
                .commitKeyUse(acceptance.acceptorReservationId, payload.txId)
                .catch(() => {});
            }
          }
        } catch (err) {
          await peer.sendMessage({
            type: 'ERROR',
            channelId: msg.channelId,
            nonce: msg.nonce,
            payload: { error: err instanceof Error ? err.message : String(err) },
          }).catch(() => {});
        }
      });

      const factoryReplies = new ReplyCache();
      const vcReplies = new ReplyCache();

      // R2-CON-5: factory records are one object; every writer takes `factory:<id>`.
      const onFactoryMessage = (peer: any, msg: any): Promise<void> => withChannelLock(`factory:${channelLockKey(msg)}`, async () => {
        if (!factories || !localBundle) return;
        if (
          msg?.type !== 'FACTORY_PROPOSAL' &&
          msg?.type !== 'FACTORY_FUNDING_REQUEST' &&
          msg?.type !== 'FACTORY_CLOSE_PROPOSAL' &&
          msg?.type !== 'FACTORY_CLOSE_FINALIZED' &&
          msg?.type !== 'FACTORY_FINALIZED'
        ) return;
        const payload = (msg?.payload ?? {}) as Record<string, any>;
        if (process.env.OMNIA_DEBUG) {
          console.error('[factory] recv', msg.type, 'hasFactory', !!payload.factory, 'bundles', !!localBundle);
        }
        const key = factoryReplies.key(peerCacheId(peer), msg.type, msg.channelId, msg.nonce);
        const reply = await factoryReplies.run(key, async () => {
          try {
            if (msg.type === 'FACTORY_FUNDING_REQUEST' && typeof payload.digest === 'string') {
              // CAN-010: sign only the digest this host derived for a factory it
              // already accepted, and only when the peer is a participant of it.
              resolveFactoryFundingTarget(factories, payload.digest, peer?.pubkey);
              const requested = payload.digest.replace(/^0x/i, '').toLowerCase();
              const alreadySigned = factoryFundingSignatures.get(requested);
              if (alreadySigned) {
                // A retry gets the same signature; it must not burn a second leaf.
                return {
                  type: 'FACTORY_FUNDING_RESPONSE',
                  channelId: msg.channelId,
                  nonce: msg.nonce,
                  payload: { signature: alreadySigned },
                };
              }
              const digest = Uint8Array.from(Buffer.from(requested, 'hex'));
              const reservation = await localBundle.leaseProvider.reserveKeyUse({
                treeId: 'factory-funding',
                purpose: 'factory-funding',
                payloadHash: requested,
              });
              try {
                const signature = await localBundle.signer.sign(digest, reservation.indices);
                await localBundle.leaseProvider.commitKeyUse(reservation.reservationId, 'factory-funding');
                const signed = '0x' + Buffer.from(signature).toString('hex');
                factoryFundingSignatures.set(requested, signed);
                return {
                  type: 'FACTORY_FUNDING_RESPONSE',
                  channelId: msg.channelId,
                  nonce: msg.nonce,
                  payload: { signature: signed },
                };
              } catch (err) {
                await localBundle.leaseProvider.burnReservation(reservation.reservationId, 'factory-funding-failed').catch(() => {});
                throw err;
              }
            }
            if (msg.type === 'FACTORY_PROPOSAL' && payload.factory) {
              const proposal = payload.factory as ChannelFactory;
              // CAN-018: never sign a commitment the peer chose. On-chain
              // proposals are rebuilt from their funding materials; off-chain
              // proposals are bound by their state commitment and have no
              // funding materials to present.
              const onChain = payload.onChain === true || Array.isArray(payload.fundingMaterials);
              if (onChain) {
                const materials = Array.isArray(payload.fundingMaterials)
                  ? payload.fundingMaterials as FactoryFundingMaterial[]
                  : undefined;
                if (!materials) {
                  throw new Error('on-chain factory proposal carries no funding materials to verify it');
                }
                const rebuilt = await buildFactoryOpening(
                  proposal.participants,
                  proposal.tokenId,
                  proposal.tokenScale ?? 0,
                  chainAdapter,
                  materials,
                );
                assertFactoryCommitment(proposal.pendingCommitment, rebuilt.factory.pendingCommitment);
              } else {
                assertOffChainFactoryCommitment(proposal);
              }
              await authorizeFactory({
                kind: 'open',
                factoryId: proposal.factoryId,
                peerPublicKeyDigest: String(peer?.pubkey ?? ''),
                participants: proposal.participants.length,
                totalValue: proposal.totalValue.toString(),
                tokenId: proposal.tokenId,
                tokenScale: proposal.tokenScale ?? 0,
                digest: proposal.pendingCommitment ?? '',
                summary: `Open factory ${proposal.factoryId} with ${proposal.participants.length} participants`,
              });
              // R2-FAC-1: only co-sign a payout this host can spend. The
              // proposal names every participant's address, so the local entry
              // is checked against the address configured here (or derived from
              // the signing key when none is configured).
              const accepted = await acceptFactory(proposal, localBundle, {
                deferCommit: true,
                settlementAddress: localParticipant?.settlementAddress,
                // R2-FAC-3: activation is evidence-gated. With `deferCommit`
                // this only records our signature; the funding coin still has
                // to prove out before the factory can become active.
                ...(chainAdapter ? { chainProvider: chainAdapter } : {}),
              });
              factories.set(accepted.factoryId, accepted);
              void observation?.emit({
                domain: 'factory', kind: 'factory.accepted', phase: 'accepted',
                entity: { type: 'factory', id: accepted.factoryId },
                data: { participants: accepted.participants },
              });
              return {
                type: 'FACTORY_ACCEPT',
                channelId: accepted.factoryId,
                nonce: msg.nonce,
                payload: { factory: accepted },
              };
            }
            if (msg.type === 'FACTORY_CLOSE_PROPOSAL' && payload.factoryId) {
              const factory = factories.get(payload.factoryId);
              if (!factory) throw new Error(`Factory ${payload.factoryId} not found`);
              // Never sign a peer-supplied draft: rebuild it from the local
              // factory and only sign the canonical digest this host derived.
              const expectedDraft = buildFactorySettlement(factory);
              assertFactorySettlementDraft(expectedDraft, (payload.draft ?? {}) as {
                settlementDraft?: unknown;
                settlementTxHex?: unknown;
                txDigest?: unknown;
              });
              await authorizeFactory({
                kind: 'close',
                factoryId: factory.factoryId,
                peerPublicKeyDigest: String(peer?.pubkey ?? ''),
                participants: factory.participants.length,
                totalValue: factory.totalValue.toString(),
                tokenId: factory.tokenId,
                tokenScale: factory.tokenScale ?? 0,
                digest: '0x' + Buffer.from(expectedDraft.txDigest).toString('hex'),
                summary: `Close factory ${factory.factoryId}`,
              });
              closeSettlements.set(factory.factoryId, { settlementTxHex: expectedDraft.settlementTxHex });
              const signature = await signFactorySettlement(factory, expectedDraft, localBundle);
              await localBundle.leaseProvider
                .commitKeyUse(signature.reservationId, `factory-settlement-${payload.factoryId}`)
                .catch(() => {});
              return {
                type: 'FACTORY_CLOSE_ACCEPT',
                channelId: payload.factoryId,
                nonce: msg.nonce,
                payload: { signature },
              };
            }
            if (msg.type === 'FACTORY_FINALIZED' && payload.factory) {
              // CAN-020: the proposal is sent before funding is signed, so the
              // responder learns the funding txid from this follow-up. Only a
              // factory we already accepted may be updated.
              const finalized = payload.factory as ChannelFactory;
              const known = factories.get(finalized.factoryId);
              if (!known) {
                throw new Error(`FACTORY_FINALIZED for factory ${finalized.factoryId} which this host has not accepted`);
              }
              // A known factory ID is not authority to replace its state: only
              // funding references and additional valid signatures may change.
              const validated = chainAdapter
                ? await assertFactoryFinalizedWithChain(known, finalized, peer?.pubkey, chainAdapter)
                : assertFactoryFinalized(known, finalized, peer?.pubkey, { allowInMemory: true });
              factories.set(validated.factoryId, validated);
              return null;
            }
            if (msg.type === 'FACTORY_CLOSE_FINALIZED' && payload.factoryId) {
              const factory = factories.get(payload.factoryId);
              if (factory) {
                assertFactoryCloseSettlement(
                  factory,
                  payload,
                  closeSettlements.get(factory.factoryId),
                );
                // R2-HOST-6: a spent factory coin only proves *something* spent
                // it. OMN-172 requires the settlement transaction to be included
                // at depth before the factory stops being watched; until then it
                // stays closing and the tip reconciler keeps asking the chain.
                const configured = dependencies.settlementMinConfirmations;
                const minConfirmations = typeof configured === 'number'
                  && Number.isSafeInteger(configured)
                  && configured > 0
                  ? configured
                  : 1;
                const inclusion = await settlementInclusion(
                  { chainProvider: chainAdapter },
                  {
                    ...(typeof payload.txId === 'string' ? { txpowId: payload.txId } : {}),
                    ...(factory.fundingCoinId ? { fundingCoinId: factory.fundingCoinId } : {}),
                    minConfirmations,
                  },
                );
                if (!inclusion.confirmed) {
                  factories.set(payload.factoryId, { ...factory, status: 'closing' });
                  pendingFactoryCloses.set(factory.factoryId, {
                    factoryId: factory.factoryId,
                    ...(typeof payload.txId === 'string' ? { txpowId: payload.txId } : {}),
                    ...(factory.fundingCoinId ? { fundingCoinId: factory.fundingCoinId } : {}),
                    minConfirmations,
                    broadcastAt: Date.now(),
                    observedInclusion: inclusion.included,
                    ...(inclusion.depth !== null ? { observedDepth: inclusion.depth } : {}),
                  });
                  void observation?.emit({
                    domain: 'factory', kind: 'factory.close_broadcast', phase: 'broadcast',
                    entity: { type: 'factory', id: factory.factoryId },
                    data: { reason: inclusion.reason, minConfirmations },
                  });
                  return null;
                }
                factories.set(payload.factoryId, { ...factory, status: 'closed' });
                closeSettlements.delete(factory.factoryId);
                pendingFactoryCloses.delete(factory.factoryId);
              }
              return null;
            }
            return null;
          } catch (e) {
            if (process.env.OMNIA_DEBUG) console.error('[factory] err', String(e));
            return {
              type: 'ERROR',
              channelId: msg.channelId,
              nonce: msg.nonce,
              payload: { error: String(e) },
            };
          }
        });
        if (reply) await peer.sendMessage(reply);
      });

      const channelPeers = new Map<string, any>();
      /** Settlement transaction this host signed per factory (close proposals). */
      const closeSettlements = new Map<string, { settlementTxHex: string }>();
      // OMN-044: only edges authenticated against a real local channel ever
      // enter the routing graph. Imported entries carry a received-at stamp so
      // stale claims expire.
      const MAX_ANNOUNCED_EDGES = 256;
      const REMOTE_EDGE_TTL_MS = 10 * 60_000;
      const importedRouteEdges = new Map<string, { edges: ChannelGraphEdge[]; receivedAt: number }>();
      const routeEdgeWire = (edge: ChannelGraphEdge) => ({
        channelId: edge.channelId,
        from: edge.from,
        to: edge.to,
        tokenId: edge.tokenId,
        availableBalance: edge.availableBalance.toString(),
        htlcCapacity: edge.htlcCapacity.toString(),
        feeRate: edge.feeRate.toString(),
      });
      const localRouteEdges = (): ChannelGraphEdge[] => channelGraphEdges(channelStore?.values() ?? []);
      const rebuildRoutes = (): void => {
        const local = localRouteEdges();
        const localIds = new Set(local.map((edge) => edge.channelId));
        const cutoff = Date.now() - REMOTE_EDGE_TTL_MS;
        const remote: ChannelGraphEdge[] = [];
        for (const [channelId, entry] of importedRouteEdges) {
          if (entry.receivedAt < cutoff) {
            importedRouteEdges.delete(channelId);
            continue;
          }
          if (localIds.has(channelId)) continue;
          remote.push(...entry.edges);
        }
        routingProvider.rebuild([...local, ...remote]);
      };
      const announceRoutesTo = (peer: any): void => {
        if (!peer?.sendMessage) return;
        const edges = localRouteEdges().map(routeEdgeWire);
        if (edges.length === 0) return;
        void peer.sendMessage({
          type: 'ROUTE_GRAPH_ANNOUNCE',
          channelId: 'route-graph',
          nonce: Date.now(),
          payload: { source: config.localPartyId ?? config.sourceNodeId ?? 'omnia-host', hop: 0, edges },
        }).catch(() => undefined);
      };
      const onPeerMessage = (peer: any, msg: any): void => {
        if (msg?.channelId) {
          const channel = channelStore?.get(msg.channelId);
          // OMN-026: never let an arbitrary connection claim a channel id.
          if (channel && isChannelPeer(channel, peer?.pubkey, localParticipant?.publicKeyDigest)) {
            channelPeers.set(msg.channelId, peer);
          }
        }
        if (msg?.type === 'ROUTE_GRAPH_REQUEST') {
          announceRoutesTo(peer);
          return;
        }
        if (msg?.type === 'ROUTE_GRAPH_ANNOUNCE') {
          const payload = msg.payload as { edges?: unknown[]; hop?: number } | undefined;
          if (!payload || !Array.isArray(payload.edges) || (payload.hop ?? 0) > 2) return;
          if (payload.edges.length > MAX_ANNOUNCED_EDGES) return;
          const normalize = (value: string): string => value.replace(/^0x/i, '').toLowerCase();
          const verified: ChannelGraphEdge[] = [];
          for (const raw of payload.edges) {
            if (!raw || typeof raw !== 'object') continue;
            const edge = raw as Record<string, unknown>;
            if (typeof edge.channelId !== 'string' || typeof edge.from !== 'string' || typeof edge.to !== 'string' || typeof edge.tokenId !== 'string') continue;
            // OMN-044: authenticate before trusting. The announcing peer must be
            // a participant in a channel we actually hold, the advertised
            // endpoints must be that channel's parties, and the economic fields
            // are clamped to what the channel can really carry.
            const channel = channelStore?.get(edge.channelId);
            if (!channel || channel.status === 'closed') continue;
            if (!isChannelPeer(channel, peer?.pubkey, localParticipant?.publicKeyDigest)) continue;
            const partyDigests = new Set(channel.parties.map((party) => normalize(party.publicKeyDigest)));
            if (!partyDigests.has(normalize(edge.from)) || !partyDigests.has(normalize(edge.to))) continue;
            if (edge.tokenId !== channel.tokenId) continue;
            let availableBalance: bigint;
            let htlcCapacity: bigint;
            let feeRate: bigint;
            try {
              availableBalance = BigInt(String(edge.availableBalance ?? '0'));
              htlcCapacity = BigInt(String(edge.htlcCapacity ?? '0'));
              feeRate = BigInt(String(edge.feeRate ?? '0'));
            } catch {
              continue;
            }
            if (availableBalance < 0n || htlcCapacity < 0n || feeRate < 0n) continue;
            const announcedFrom = String(edge.from);
            const known = channelGraphEdges([channel]).find(
              (candidate) => normalize(candidate.from) === normalize(announcedFrom),
            );
            if (!known) continue;
            verified.push({
              channelId: edge.channelId,
              from: known.from,
              to: known.to,
              tokenId: channel.tokenId,
              availableBalance: availableBalance < known.availableBalance ? availableBalance : known.availableBalance,
              htlcCapacity: htlcCapacity < known.htlcCapacity ? htlcCapacity : known.htlcCapacity,
              feeRate,
            });
          }
          if (verified.length === 0) return;
          const byChannel = new Map<string, ChannelGraphEdge[]>();
          for (const edge of verified) {
            const current = byChannel.get(edge.channelId) ?? [];
            byChannel.set(edge.channelId, [...current.filter((item) => item.from !== edge.from), edge]);
          }
          for (const [channelId, edges] of byChannel) {
            importedRouteEdges.set(channelId, { edges, receivedAt: Date.now() });
          }
          rebuildRoutes();
          // Re-gossip only the authenticated edges; unverified claims die here.
          const forwarded = (payload.hop ?? 0) + 1;
          if (forwarded <= 2) {
            const edges = verified.map(routeEdgeWire);
            for (const other of new Set(channelPeers.values())) {
              if (other === peer) continue;
              void other.sendMessage?.({ type: 'ROUTE_GRAPH_ANNOUNCE', channelId: 'route-graph', nonce: Date.now(), payload: { source: config.localPartyId ?? config.sourceNodeId ?? 'omnia-host', hop: forwarded, edges } }).catch?.(() => undefined);
            }
          }
          return;
        }
        void observation?.emit({
          domain: 'transport', kind: 'transport.message', phase: 'observed',
          entity: { type: 'node', id: config.sourceNodeId ?? config.localPartyId ?? 'omnia-host' },
          evidence: { peerPublicKeyDigest: peer?.publicKeyDigest },
          data: { type: msg?.type, channelId: msg?.channelId, nonce: msg?.nonce },
        });
      };
      const onChannelAccepted = (channel: any, peer: any): void => {
        rebuildRoutes();
        announceRoutesTo(peer);
        void observation?.emit({
          domain: 'channel', kind: 'channel.proposal.accepted', phase: 'accepted',
          entity: { type: 'channel', id: channel.channelId },
          parties: { local: localParticipant?.partyId, remote: channel.parties?.find((p: any) => p.partyId !== localParticipant?.partyId)?.partyId },
          token: { tokenId: channel.tokenId, scale: channel.tokenScale ?? 0 },
          amounts: { capacity: channel.totalValue !== undefined ? atomsToAmount(channel.totalValue) : undefined, balances: Object.fromEntries(Object.entries(channel.balances ?? {}).map(([k, v]: [string, any]) => [k, atomsToAmount(v)])) },
          transitionHash: channelTransitionHash(channel),
          evidence: { peerPublicKeyDigest: peer?.publicKeyDigest },
        });
      };
      const onStateUpdated = (channel: any, peer: any): void => {
        rebuildRoutes();
        announceRoutesTo(peer);
        void observation?.emit({
          domain: 'channel', kind: 'channel.updated', phase: 'committed',
          entity: { type: 'channel', id: channel.channelId },
          parties: { local: localParticipant?.partyId, remote: channel.parties?.find((p: any) => p.partyId !== localParticipant?.partyId)?.partyId },
          token: { tokenId: channel.tokenId, scale: channel.tokenScale ?? 0 },
          after: { sequence: channel.currentSequence, balances: Object.fromEntries(Object.entries(channel.balances ?? {}).map(([k, v]: [string, any]) => [k, v.toString()])) },
          transitionHash: channelTransitionHash(channel),
          evidence: { peerPublicKeyDigest: peer?.publicKeyDigest },
        });
      };
      const onSettlementProposed = (payload: any, peer: any): void => {
        void observation?.emit({
          domain: 'settlement', kind: 'settlement.proposed', phase: 'proposed',
          entity: { type: 'channel', id: payload?.channelId ?? 'unknown' },
          evidence: { peerPublicKeyDigest: peer?.publicKeyDigest },
          data: { payload },
        });
      };
      // R2-CON-5: a VC final write mutates the factory's allocations, so it must
      // take the factory lock, not the virtual channel's.
      const onVcMessage = (peer: any, msg: any): Promise<void> => withChannelLock(
        `factory:${(() => {
          const p = (msg?.payload ?? {}) as Record<string, unknown>;
          return typeof p.factoryId === 'string' ? p.factoryId : channelLockKey(msg);
        })()}`,
        async () => {
        if (!factories || !localBundle) return;
        const payload = (msg?.payload ?? {}) as Record<string, any>;
        if (msg?.type === 'VC_FINALIZED') {
          try {
            // CAN-007: require the VC proposal this host co-signed, the same
            // factory, and a single-sequence successor of the local copy.
            const { factory: finalizedFactory, channel: finalizedChannel } = assertVcFinalized({
              acceptances: vcAcceptances,
              factories,
              hasChannel: (id) => Boolean(channelStore?.get(id)),
              payload: payload as {
                kind?: unknown;
                factory?: ChannelFactory;
                channel?: OmniaChannel;
                channelId?: unknown;
              },
            });
            factories.set(finalizedFactory.factoryId, finalizedFactory);
            if (payload.kind === 'vc-open' && finalizedChannel) {
              channelStore?.set(finalizedChannel.channelId, finalizedChannel);
              void observation?.emit({
                domain: 'factory', kind: 'factory.vc_opened', phase: 'accepted',
                entity: { type: 'channel', id: payload.channel.channelId },
                data: { factoryId: payload.factory?.factoryId },
              });
            } else if (payload.kind === 'vc-close' && payload.channelId) {
              channelStore?.delete(payload.channelId);
              void observation?.emit({
                domain: 'factory', kind: 'factory.vc_closed', phase: 'closed',
                entity: { type: 'channel', id: payload.channelId },
                data: { factoryId: payload.factory?.factoryId },
              });
            }
            vcAcceptances.delete(
              payload.kind === 'vc-open'
                ? String(payload.channel?.channelId ?? '')
                : String(payload.channelId ?? ''),
            );
          } catch (err) {
            await peer.sendMessage({
              type: 'ERROR',
              channelId: msg.channelId,
              nonce: msg.nonce,
              payload: { error: err instanceof Error ? err.message : String(err) },
            }).catch(() => {});
          }
          return;
        }
        if (msg?.type !== 'VC_PROPOSAL') return;
        const key = vcReplies.key(peerCacheId(peer), msg.type, msg.channelId, msg.nonce, payload.kind);
        const reply = await vcReplies.run(key, async () => {
          try {
            const factory = factories.get(payload.factoryId);
            if (!factory) throw new Error(`Factory ${payload.factoryId} not found`);
            if (typeof payload.vcId !== 'string' || payload.vcId.length === 0) {
              throw new Error('VC_PROPOSAL without a vcId');
            }
            if (payload.kind === 'vc-open') {
              // OMN-132: a new virtual channel must not reuse an existing id.
              if (
                factory.virtualChannels.some((vc) => vc.channelId === payload.vcId)
                || channelStore?.get(payload.vcId)
              ) {
                throw new Error(`VC_PROPOSAL vcId '${payload.vcId}' already exists`);
              }
              // OMN-022: never sign the peer's plan object. Rebuild it from the
              // locally held factory and require the commitments to match.
              const localPlan = verifyVirtualChannelOpenPlan(factory, payload);
              const vcTotal = Object.values(localPlan.amounts).reduce((sum, value) => sum + value, 0n);
              await authorizeFactory({
                kind: 'open',
                factoryId: factory.factoryId,
                peerPublicKeyDigest: String(peer?.pubkey ?? ''),
                participants: factory.participants.length,
                totalValue: vcTotal.toString(),
                tokenId: factory.tokenId,
                tokenScale: factory.tokenScale ?? 0,
                digest: bytesToHex(localPlan.commitment),
                summary: `Open virtual channel ${localPlan.vcId} in factory ${factory.factoryId}`,
              });
              const signature = await signVirtualChannelOpen(factory, localPlan, localBundle);
              await localBundle.leaseProvider.commitKeyUse(
                signature.reservationId,
                `factory-vc-open-${payload.factoryId}`,
              );
              // CAN-007: remember what we agreed to, so VC_FINALIZED can be
              // checked against it instead of being trusted outright.
              vcAcceptances.set(payload.vcId, {
                kind: 'vc-open',
                factoryId: payload.factoryId,
                baseSequence: factory.currentSequence,
                localPartyId: signature.partyId,
                expected: {
                  balances: localPlan.amounts,
                  totalValue: vcTotal,
                  factoryAllocations: localPlan.newAllocations,
                },
              });
              return {
                type: 'VC_ACCEPT',
                channelId: payload.vcId,
                nonce: msg.nonce,
                payload: { kind: 'vc-open', signature },
              };
            }
            if (payload.kind === 'vc-close') {
              const channel = channelStore?.get(payload.vcId);
              if (!channel) throw new Error(`VC_PROPOSAL closes unknown virtual channel ${payload.vcId}`);
              const localPlan = buildVirtualChannelClose(factory, channel);
              const peerPlan = payload.plan as { vcId?: string; commitment?: Uint8Array | string };
              if (peerPlan?.vcId !== undefined && peerPlan.vcId !== localPlan.vcId) {
                throw new Error('VC_PROPOSAL vcId does not match the local close plan');
              }
              const peerCommitment = typeof peerPlan?.commitment === 'string'
                ? peerPlan.commitment.replace(/^0x/i, '')
                : bytesToHex(peerPlan?.commitment ?? new Uint8Array()).replace(/^0x/i, '');
              if (peerCommitment.toLowerCase() !== bytesToHex(localPlan.commitment).replace(/^0x/i, '').toLowerCase()) {
                throw new Error('VC_PROPOSAL close commitment does not match local channel state');
              }
              await authorizeFactory({
                kind: 'close',
                factoryId: factory.factoryId,
                peerPublicKeyDigest: String(peer?.pubkey ?? ''),
                participants: factory.participants.length,
                totalValue: channel.totalValue.toString(),
                tokenId: channel.tokenId,
                tokenScale: channel.tokenScale ?? 0,
                digest: bytesToHex(localPlan.commitment),
                summary: `Close virtual channel ${localPlan.vcId} in factory ${factory.factoryId}`,
              });
              const signature = await signVirtualChannelClose(factory, localPlan, localBundle);
              await localBundle.leaseProvider.commitKeyUse(
                signature.reservationId,
                `factory-vc-close-${payload.factoryId}`,
              );
              vcAcceptances.set(payload.vcId, {
                kind: 'vc-close',
                factoryId: payload.factoryId,
                baseSequence: factory.currentSequence,
                localPartyId: signature.partyId,
                expected: {
                  finalAllocations: localPlan.finalAllocations,
                  factoryAllocations: localPlan.newAllocations,
                },
              });
              return {
                type: 'VC_ACCEPT',
                channelId: payload.vcId,
                nonce: msg.nonce,
                payload: { kind: 'vc-close', signature },
              };
            }
            return null;
          } catch (e) {
            return {
              type: 'ERROR',
              channelId: msg.channelId,
              nonce: msg.nonce,
              payload: { error: String(e) },
            };
          }
        });
        if (reply) await peer.sendMessage(reply);
      });

      unsubscribe = createOmniaIntegration(swarm, channelStore, {
        signer: dependencies.signer,
        leaseProvider: dependencies.leaseProvider,
        chainProvider: dependencies.chainProvider ?? chainAdapter,
        // EVIDENCE-9 / R2-CH-2: the receiver judges an inbound timeout against
        // the tip at message time. A captured number is stale within minutes;
        // when no provider is available the callback returns undefined and the
        // verification fails closed instead of guessing.
        chainHeight: async () => {
          const provider = dependencies.chainProvider ?? chainAdapter;
          if (!provider?.getTip) return undefined;
          return Number((await provider.getTip()).block);
        },
        ...(config.localSettlementAddress !== undefined
          ? { localSettlementAddress: config.localSettlementAddress }
          : {}),
        onFactoryMessage,
        onVcMessage,
        onSpliceMessage,
        onPeerMessage,
        onChannelAccepted,
        onStateUpdated,
        onSettlementProposed,
        // R2-CON-3: inbound channel mutations share the RPC/peer lock.
        withChannelLock,
        ...(hostStateStore
          ? {
              settlementReplayStore: {
                get: <T,>(key: string) => hostStateStore!.get<T>(`omnia:${key}`),
                set: <T,>(key: string, value: T) => { hostStateStore!.set(`omnia:${key}`, value); },
              },
            }
          : {}),
        // R2-CON-6: cross-process settlement replay needs a CAS store. The
        // built-in sqlite-sync store cannot CAS, so this is an explicit
        // injection rather than a silent in-memory fallback.
        ...(dependencies.settlementCasStore
          ? { settlementCasStore: dependencies.settlementCasStore }
          : {}),
        ...(dependencies.requireDurableSettlementReplay !== undefined
          ? { requireDurableSettlementReplay: dependencies.requireDurableSettlementReplay }
          : {}),
      });
      const routerLedger = hostStateStore
        ? createDurableRouterLedger(createRouterLedgerAdapter(hostStateStore))
        : undefined;
      const preparedPay = new Map();
      const preparedSettle = new Map();
      const preparedOpen = new Map();
      const preparedSplice = new Map();
      const preparedFactory = new Map();
      const vtxoPools = hostMap<any>(HOST_NAMESPACES.vtxoPools);
      const vtxos = hostMap<any>(HOST_NAMESPACES.vtxos);
      const vtxoReceipts = hostMap<any>(HOST_NAMESPACES.vtxoReceipts);
      const preparedVtxoReceipts = new Map();
      const pools = hostMap<any>(HOST_NAMESPACES.pools);
      const poolPositions = hostMap<any>(HOST_NAMESPACES.poolPositions);
      // OMN-172/R2-HOST-3: broadcast-but-unconfirmed closes are durable host
      // state. They live in the host store so a restart can resume reconciling
      // them instead of stranding a `closing_mutual` channel in memory.
      const pendingSettlements = hostMap<PendingSettlementClose>(HOST_NAMESPACES.pendingSettlements);
      const pendingFactoryCloses = hostMap<PendingFactoryClose>(HOST_NAMESPACES.pendingFactoryCloses);
      // R2-CON-11: the OMN-049 consumed-leaf registry must outlive the process;
      // otherwise a leaf spent for one digest can sign another after a restart.
      const consumedSigningLeaves = durableStores?.consumedSigningLeaves
        ?? hostMap<string>(HOST_NAMESPACES.consumedSigningLeaves);
      let apiContext: HostApiContext | undefined;

      if (!controlServer) {
        // OMN-208: readOnly is an operator interlock, not just a proxy for
        // "signing material is missing". An embedder that injects a signer and
        // lease provider with readOnly:true still gets the read surface only.
        const readOnly = config.readOnly === true
          || !dependencies.signer
          || !dependencies.leaseProvider;
        if (readOnly) {
          console.log(
            config.readOnly === true
              ? '[omnia-host] OMNIA_HOST_READ_ONLY is set; starting READ-ONLY'
              : '[omnia-host] no signing material; starting READ-ONLY',
          );
        }
        ownedControlServer = true;
        controlServer = createControlServer({
          host: config.host,
          port: config.port,
          wsPath: config.wsPath,
          isReady: () => started,
          allowedOrigins: config.allowedOrigins,
          authToken: config.controlToken,
          observe: observationStore ? {
            store: observationStore,
            bus: observationBus,
            snapshot: async () => createObservationSnapshot({
              networkId: config.networkId ?? dependencies.networkId ?? 'omnia',
              sourceNodeId: config.sourceNodeId ?? dependencies.sourceNodeId ?? config.localPartyId ?? 'omnia-host',
              streamId: `${config.sourceNodeId ?? dependencies.sourceNodeId ?? config.localPartyId ?? 'omnia-host'}:${config.networkId ?? dependencies.networkId ?? 'omnia'}`,
              cursor: await observationStore!.head(),
              channels: channelStore?.values(),
              factories: factories?.values(),
              vtxoPools: vtxoPools.values(),
              vtxos: vtxos.values(),
              pools: pools.values(),
              operations: (dependencies.operationStoreForApi ?? operationStore) as unknown as { listByStatus?: (status: string) => unknown[] } | undefined,
            }),
          } : undefined,
          methods: dependencies.methods ?? createHostMethods(apiContext = {
            channels: channelStore,
            routing: routingProvider,
            operations: dependencies.operationStoreForApi ?? operationStore,
            observe: observation,
            signer: dependencies.signer,
            leaseProvider: dependencies.leaseProvider,
            chainProvider: dependencies.chainProvider ?? chainAdapter,
            fundingAddress: config.fundingAddress,
            swarm,
            channelPeers,
            localParticipant,
            transportPubkey: dependencies.transportPubkey,
            factories,
            factoryStore,
            factoryBundles,
            spliceProposals,
            spliceAcceptances,
            spliceStore,
            pendingSplices,
            spliceLeaseProvider,
            custodyMode: config.custodyMode ?? 'self',
            allowLocalOnlyPay: dependencies.allowLocalOnlyPay,
            allowLocalOnlyOpen: dependencies.allowLocalOnlyOpen,
            vtxoExitVerifier: dependencies.vtxoExitVerifier,
            vtxoExitWitnessVerifier: dependencies.vtxoExitWitnessVerifier,
            // OMN-007/OMN-114: the host supplies its own verifiers rather than
            // leaving the security branch un-supplied. Both are chain-backed;
            // an embedder can override either one.
            vtxoClaimVerifier: dependencies.vtxoClaimVerifier ?? createChainVtxoClaimVerifier({
              chainProvider: dependencies.chainProvider ?? chainAdapter,
            }),
            allocationRecoveryVerifier: dependencies.allocationRecoveryVerifier
              ?? createChainAllocationRecoveryVerifier({
                chainProvider: dependencies.chainProvider ?? chainAdapter,
                positionOf: (positionId) => poolPositions.get(positionId)?.position,
              }),
            allocationContext: dependencies.allocationContext,
            signerPort: dependencies.signerPort,
            preparedPay,
            preparedSettle,
            preparedOpen,
            preparedSplice,
            preparedFactory,
            routerLedger,
            vtxoPools,
            vtxos,
            vtxoReceipts,
            preparedVtxoReceipts,
            pools,
            poolPositions,
            pendingSettlements: pendingSettlements,
            pendingFactoryCloses: pendingFactoryCloses,
            consumedSigningLeaves,
            settlementMinConfirmations: dependencies.settlementMinConfirmations,
            // OMN-176: explicit funding-source overrides are opt-in, so the
            // default host only ever signs for the configured funding key.
            allowExplicitFundingSource: dependencies.allowExplicitFundingSource,
            fundingPubkey: config.fundingPubkey,
            coordinator: !dependencies.signer && !readOnly,
            fundingSigner: config.fundingPubkey
              ? async (digest: Uint8Array) => {
                  const sig = await chainAdapter!.signData(
                    config.fundingPubkey!,
                    '0x' + Buffer.from(digest).toString('hex'),
                  );
                  return Uint8Array.from(Buffer.from(sig.replace(/^0x/i, ''), 'hex'));
                }
              : undefined,
            readOnly,
            identity: dependencies.identity,
            manifest: dependencies.manifest,
            p2pHubUrl,
            refreshRouting: () => rebuildRoutes(),
          }),
        });
      }
      // CAN-014: a timelock is not a monitor. Watch the live channel coin so a
      // unilateral close and an expiring HTLC are observed, and treat a spent
      // coin with a successor as an update/splice rather than a close.
      try {
        watchService = createChannelWatchService({
          channels: channelStore as unknown as Map<string, OmniaChannel>,
          // OMN-105: watcher actions share the coordinator RPC and peer handlers
          // use, so an automatic contest cannot interleave with an operator or
          // peer-driven mutation of the same channel.
          lock: (channelId, run) => withChannelLock(channelId, run),
          chain: {
            getTip: async () => ({ block: Number((await chainAdapter!.getTip()).block) }),
            getCoin: async (coinId) => {
              const coin = await chainAdapter!.getCoin(coinId);
              return coin ? { spent: coin.spent, created: coin.created } : null;
            },
            getSuccessor: async (channel, spentCoinId) => {
              const coins = await chainAdapter!.getCoins({
                address: channel.fundingAddress,
                tokenId: channel.tokenId,
              });
              const successor = coins.find(
                (coin) => !coin.spent
                  && coin.coinid !== spentCoinId
                  && coinAmountAtoms(coin) === channel.totalValue,
              );
              if (!successor) return null;
              // OMN-096: the sequence is what distinguishes an update from a
              // stale-state publication.
              const sequence = (successor as { state?: unknown[] }).state
                ?.map((sv) => sv as { port?: number; value?: unknown })
                .find((sv) => sv.port === STATE_SEQUENCE_PORT)?.value;
              const parsed = sequence === undefined ? undefined : Number(sequence);
              return {
                coinId: successor.coinid,
                ...(parsed !== undefined && Number.isFinite(parsed) ? { sequence: parsed } : {}),
              };
            },
          },
          ...(hostStateStore
            ? {
                // Bridge the synchronous host store to the async StorageAdapter
                // the watch service expects.
                storage: {
                  get: async <T>(key: string) => hostStateStore!.get<T>(key),
                  set: async <T>(key: string, value: T) => { hostStateStore!.set(key, value); },
                  remove: async (key: string) => hostStateStore!.remove(key),
                  clear: async () => { hostStateStore!.clear(); },
                  keys: async () => hostStateStore!.keys(),
                  has: async (key: string) => hostStateStore!.has(key),
                },
              }
            : {}),
          onUnilateralClose: async (channel, finding) => {
            // OMN-015: a spent funding coin on an active channel is a close
            // claim. Contest it by broadcasting our latest signed state; do not
            // merely report it and stop watching.
            void observation?.emit({
              domain: 'channel', kind: 'channel.unilateral_close', phase: 'observed',
              entity: { type: 'channel', id: channel.channelId },
              data: { detail: finding.detail },
            });
            if (channel.status === 'closing_unilateral') {
              // We already broadcast our close; finalisation is driven by the
              // contest window, not by this hook.
              return;
            }
            if (!chainAdapter?.exportCoin) {
              throw new Error('unilateral close detected but no chain adapter is configured to contest it');
            }
            if (!channel.latestState?.closePackage) {
              throw new Error('unilateral close detected but no signed close package is available to contest it');
            }
            // OMN-096: prove the coin that is actually live. After the first
            // update the original funding coin is spent, so exporting it proves
            // nothing and the contest is rejected.
            const proofCoinId = finding.coinId ?? channel.fundingCoinId;
            if (!proofCoinId) {
              throw new Error('unilateral close detected but the channel has no funding coin to prove');
            }
            const exported = await chainAdapter.exportCoin(proofCoinId);
            if (!exported?.data) {
              throw new Error('unilateral close detected but the funding coin proof is unavailable');
            }
            const proofs = {
              coinProofs: [Uint8Array.from(Buffer.from(exported.data.replace(/^0x/i, ''), 'hex'))],
              scriptProofs: [await buildScriptProof(channel.fundingScript)],
            };
            const contested = await startUnilateralClose(channel, chainAdapter, proofs);
            channelStore?.set(contested.channel.channelId, contested.channel);
            void observation?.emit({
              domain: 'channel', kind: 'channel.unilateral_close', phase: 'broadcast',
              entity: { type: 'channel', id: channel.channelId },
              data: {
                detail: finding.detail,
                contestStartBlock: contested.contestStartBlock,
                contestDeadlineBlock: contested.contestDeadlineBlock,
                updateTxpowId: contested.updateTxpowId,
              },
            });
          },
          onCloseProgress: async (channel) => {
            // Exit path 3/5: drive the close to completion. `advanceUnilateralClose`
            // performs at most one transition per pass, so the watcher's own
            // interval paces recording, finalisation and confirmation.
            if (!chainAdapter) {
              throw new Error('unilateral close in progress but no chain adapter is configured');
            }
            const result = await advanceUnilateralClose(channel, chainAdapter, {
              broadcastProofs: async () => {
                const updateCoinId = channel.unilateralClose?.updateCoinId;
                if (!updateCoinId) {
                  throw new Error('unilateral close has no recorded update coin to prove');
                }
                if (!chainAdapter!.exportCoin) {
                  throw new Error('unilateral close cannot be finalised without an exportCoin capability');
                }
                const exported = await chainAdapter!.exportCoin(updateCoinId);
                if (!exported?.data) {
                  throw new Error('unilateral close cannot be finalised: the update coin proof is unavailable');
                }
                return {
                  coinProofs: [Uint8Array.from(Buffer.from(exported.data.replace(/^0x/i, ''), 'hex'))],
                  scriptProofs: [await buildScriptProof(channel.fundingScript)],
                };
              },
            });
            if (result.step === 'none') return;
            channelStore?.set(result.channel.channelId, result.channel);
            void observation?.emit({
              domain: 'channel',
              kind: 'channel.unilateral_close',
              phase: result.step === 'confirm' ? 'confirmed' : 'broadcast',
              entity: { type: 'channel', id: result.channel.channelId },
              transitionHash: channelTransitionHash(result.channel),
              data: {
                step: result.step,
                closeStatus: result.channel.unilateralClose?.status,
                ...(result.channel.unilateralClose?.settlementTxpowId
                  ? { settlementTxpowId: result.channel.unilateralClose.settlementTxpowId }
                  : {}),
              },
            });
          },
          onHtlcExpiring: async (channel, htlc, finding) => {
            // OMN-015: timeout the HTLC before its deadline and propagate the
            // signed timeout state to the counterparty.
            void observation?.emit({
              domain: 'channel', kind: 'channel.htlc_expiring', phase: 'observed',
              entity: { type: 'channel', id: channel.channelId },
              data: { htlcId: htlc.htlcId, blocksRemaining: finding.blocksRemaining },
            });
            if (!chainAdapter) {
              throw new Error('HTLC expiring but no chain adapter is configured to time it out');
            }
            if (!localBundle) {
              throw new Error('HTLC expiring but no local lease bundle is available to sign the timeout');
            }
            const timedOut = await timeoutHTLC(
              channel,
              htlc.htlcId,
              dependencies.leaseProvider as never,
              chainAdapter,
              dependencies.signer,
            );
            if (timedOut.error) throw new Error(timedOut.error);
            channelStore?.set(timedOut.channel.channelId, timedOut.channel);

            const localDigest = localParticipant?.publicKeyDigest;
            const remote = timedOut.channel.parties.find(
              (party) => party.publicKeyDigest !== localDigest,
            );
            if (remote && swarm) {
              try {
                const peer = await swarm.connectToPeer(
                  remote.publicKeyDigest,
                  timedOut.channel.channelId,
                  remote.transportPubkey,
                );
                await peer.sendMessage({
                  type: 'STATE_UPDATE',
                  channelId: timedOut.channel.channelId,
                  nonce: Date.now(),
                  payload: { ...timedOut.partialState },
                });
              } catch {
                // The timeout is already signed locally; the peer can catch up
                // on the next state exchange.
              }
            }
            void observation?.emit({
              domain: 'channel', kind: 'channel.htlc_expiring', phase: 'broadcast',
              entity: { type: 'channel', id: channel.channelId },
              data: { htlcId: htlc.htlcId, blocksRemaining: finding.blocksRemaining },
            });
          },
        });
      } catch (err) {
        console.error('[omnia-host] watch service disabled:', err instanceof Error ? err.message : String(err));
        watchService = undefined;
      }

      // OMN-172: an unconfirmed cooperative close keeps being monitored. Every
      // tip update re-checks pending closes: reaching depth closes the entity,
      // and a reorg that removes the transaction reopens it.
      if (apiContext && chainAdapter && typeof chainAdapter.subscribe === 'function') {
        unsubscribeTips = chainAdapter.subscribe(() => {
          void reconcilePendingCloses(apiContext!).catch(() => undefined);
        });
      }

      try {
        await controlServer.listen();
        started = true;
        watchService?.start(30_000);
        // R2-HOST-3: pending closes are durable, so startup resumes them rather
        // than waiting for the next chain tip (or an operator) to notice.
        if (apiContext) {
          void reconcilePendingCloses(apiContext).catch((error: unknown) => {
            console.error(
              '[omnia-host] pending-close resume failed:',
              error instanceof Error ? error.message : String(error),
            );
          });
          // R2-CON-8: an interrupted splice has a journal entry naming the exact
          // TxPoW and successor. Consume it now; the successor is persisted
          // before the entry is cleared.
          void recoverPendingSplices(apiContext).catch((error: unknown) => {
            console.error(
              '[omnia-host] pending-splice resume failed:',
              error instanceof Error ? error.message : String(error),
            );
          });
        }
      } catch (error) {
        // OMN-209: failure cleanup is scoped to resources this start created.
        // Closing an injected swarm/adapter/store here would break the caller's
        // object for every later attempt.
        unsubscribe?.();
        unsubscribe = undefined;
        unsubscribeTips?.();
        unsubscribeTips = undefined;
        updateChecker?.stop();
        updateChecker = undefined;
        if (p2pHubServer) await p2pHubServer.close().catch(() => undefined);
        p2pHubServer = undefined;
        p2pHubUrl = undefined;
        if (ownedControlServer && controlServer) {
          closedHandles.add(controlServer);
          await controlServer.close().catch(() => undefined);
          controlServer = undefined;
          ownedControlServer = false;
        }
        if (ownedChainAdapter && chainAdapter) {
          chainAdapter.close();
          chainAdapter = undefined;
          ownedChainAdapter = false;
        }
        if (ownedSwarm && swarm) {
          await swarm.close().catch(() => undefined);
          swarm = undefined;
          ownedSwarm = false;
        }
        if (ownedOperationStore) {
          await ownedOperationStore.close();
          ownedOperationStore = undefined;
          operationStore = undefined;
        }
        if (ownedObservationStore) {
          await ownedObservationStore.close();
          ownedObservationStore = undefined;
          observationStore = dependencies.observationStore;
        }
        observation = undefined;
        if (ownedHostStateStore) {
          ownedHostStateStore.close();
          ownedHostStateStore = undefined;
          hostStateStore = dependencies.hostStateStore;
        }
        if (ownedStore) {
          ownedStore.close();
          ownedStore = undefined;
          channelStore = dependencies.channelStore;
        }
        started = false;
        throw error;
      }
  }
}
