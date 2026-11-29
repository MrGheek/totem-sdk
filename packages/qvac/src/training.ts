/**
 * @module @totemsdk/qvac/training
 *
 * RFC-077 §7.3 — concrete QVAC `TrainingPort`.
 *
 * The provider-neutral contract lives in `@totemsdk/intelligence/training`;
 * this module is one implementation. It deliberately owns the long-running
 * `FinetuneHandle` beyond the initial call: the generic inference provider
 * clears `activeRequests` when the invocation returns, but a `FinetuneHandle`
 * represents work that is still running. Do not route training through the
 * inference lifecycle.
 *
 * Honesty rules:
 *  - `capabilities()` reports only what this adapter can actually do. It does
 *    not inherit claims from upstream documentation.
 *  - A terminal `confirmed` result requires a digest-bearing `adapterRef`; a
 *    result without one is `failed`, never "probably fine".
 *  - `cancel()` acknowledges the request; it does not claim a terminal state.
 *  - Checkpoint resume is reported as unsupported until it is verified on a
 *    real worker (v0.24 documents orderly pause/resume, not crash recovery).
 *
 * The SDK is injected structurally, exactly like the inference adapter, so the
 * heavy native dependency is never a workspace dependency.
 */

import { sha3_256 } from '@totemsdk/core';
import { canonicalJson } from '@totemsdk/intelligence/training';
import type {
  PreparedTrainingJob,
  TrainingArtifactRef,
  TrainingCancelAcknowledgement,
  TrainingCapabilityReport,
  TrainingObservation,
  TrainingPort,
  TrainingProgressEvent,
  TrainingRequest,
  TrainingStartOutcome,
} from '@totemsdk/intelligence/training';
import type {
  FinetuneHandle,
  FinetuneProgress,
  FinetuneRunParams,
} from './vendor/qvac-sdk.js';

/** Structural subset of the QVAC SDK used for training. */
export interface QvacTrainingSdkLike {
  readonly version?: string;
  finetune(params: FinetuneRunParams, rpcOptions?: unknown): FinetuneHandle | Promise<FinetuneHandle>;
  cancel?(params: { requestId: string }, options?: unknown): unknown;
  loadModel?(params: Record<string, unknown>): unknown;
  unloadModel?(params: Record<string, unknown>): unknown;
}

/** Alias kept for callers that imported the old structural name. */
export type QvacFinetuneHandle = FinetuneHandle;

export type QvacTrainingDigest = (domain: string, canonicalBody: string) => string;

export interface QvacTrainingPortOptions {
  /** Injected SDK, or use `sdkLoader`. */
  readonly sdk?: QvacTrainingSdkLike;
  readonly sdkLoader?: () => Promise<QvacTrainingSdkLike> | QvacTrainingSdkLike;
  readonly providerId?: string;
  readonly adapterNamespace?: string;
  /**
   * Translate the neutral request into QVAC's `FinetuneRunParams` (dataset
   * directory, validation split, output directory, hyperparameters). Required
   * for a real run: the neutral request is not a QVAC dataset configuration.
   */
  readonly mapRequest?: (
    request: TrainingRequest,
    prepared: PreparedTrainingJob,
  ) => FinetuneRunParams;
  /**
   * Resolve the terminal `.gguf` adapter to a digest-bearing ref. QVAC 0.24's
   * `FinetuneResult` carries status/stats only — it does not carry the output
   * path — so a real integration must read `options.outputParametersDir`,
   * hash the bytes and return the ref. May be async.
   */
  readonly resolveAdapter?: (input: {
    result: unknown;
    request: TrainingRequest;
    prepared: PreparedTrainingJob;
    params: FinetuneRunParams;
  }) => Promise<TrainingArtifactRef | undefined> | TrainingArtifactRef | undefined;
  /** @deprecated Use `resolveAdapter`, which also receives the mapped params. */
  readonly extractAdapter?: (result: unknown, request: TrainingRequest) => TrainingArtifactRef | undefined;
  /** Override conservative defaults with capabilities verified on this host. */
  readonly capabilities?: Partial<Omit<TrainingCapabilityReport, 'providerId'>>;
  readonly digest?: QvacTrainingDigest;
  readonly onLog?: (level: string, message: string, context?: unknown) => void;
}

interface JobRecord {
  readonly jobRef: string;
  readonly prepared: PreparedTrainingJob;
  readonly handle: QvacFinetuneHandle;
  readonly requestId?: string;
  terminal?: TrainingObservation;
  lastFraction?: number;
  cancelRequested?: boolean;
}

const DOMAIN_PREPARED = 'TOTEM_TRAINING_PREPARED_JOB_V1';

/** Conservative defaults; every one is a statement about *this adapter*. */
const BASE_CAPABILITIES: Omit<TrainingCapabilityReport, 'providerId'> = {
  supports: ['prepare', 'start', 'inspect', 'cancel', 'progress'],
  checkpointResume: false,
  modelFormats: ['llama.cpp-gguf'],
  adapters: ['lora'],
  outputFormats: ['gguf'],
  requiresAccelerator: false,
  cancellation: 'targeted',
  progress: 'stream',
  checkpoint: { save: false, resume: false, evidence: 'none' },
  limitations: [
    'checkpoint save/resume not verified on a real worker (orderly pause/resume is documented upstream, crash recovery is not)',
    'no native-runtime qualification: requires a host-supplied @qvac/sdk worker',
  ],
};

export function createQvacTrainingPort(options: QvacTrainingPortOptions = {}): TrainingPort {
  const providerId = options.providerId ?? 'qvac';
  const adapterNamespace = options.adapterNamespace ?? 'training/adapters';
  const digest = options.digest ?? defaultDigest;
  const log = options.onLog ?? (() => {});
  const jobs = new Map<string, JobRecord>();
  const byIdempotency = new Map<string, string>();
  let sdkRef: QvacTrainingSdkLike | undefined = options.sdk;

  async function resolveSdk(): Promise<QvacTrainingSdkLike> {
    if (sdkRef) return sdkRef;
    if (!options.sdkLoader) {
      throw new Error(
        'qvac/training: no sdk or sdkLoader was provided — inject the native @qvac/sdk runtime (host-only API)',
      );
    }
    sdkRef = await options.sdkLoader();
    return sdkRef;
  }

  const port: TrainingPort = {
    providerId,

    async capabilities(): Promise<TrainingCapabilityReport> {
      return { providerId, ...BASE_CAPABILITIES, ...options.capabilities };
    },

    async prepare(request: TrainingRequest): Promise<PreparedTrainingJob> {
      validateRequest(request);
      const body = {
        providerId,
        adapterNamespace,
        request,
      };
      return {
        runId: request.runId,
        providerId,
        preparedCommandDigest: digest(DOMAIN_PREPARED, canonicalJson(body)),
        request,
      };
    },

    async start(prepared: PreparedTrainingJob, idempotencyKey: string): Promise<TrainingStartOutcome> {
      if (!idempotencyKey) return { status: 'rejected', reason: 'idempotency key is required' };
      if (prepared.providerId !== providerId) {
        return { status: 'rejected', reason: `prepared job belongs to provider '${prepared.providerId}'` };
      }

      // Idempotent replay: return the original job, never dispatch a second run.
      const existing = byIdempotency.get(idempotencyKey);
      if (existing) {
        const record = jobs.get(existing);
        if (record) {
          return { status: 'accepted', jobRef: existing, operationId: record.prepared.runId };
        }
      }

      if (!options.mapRequest) {
        return {
          status: 'rejected',
          reason:
            'qvac/training requires mapRequest: the neutral TrainingRequest is not a QVAC FinetuneRunParams',
        };
      }

      const sdk = await resolveSdk();
      const params = options.mapRequest(prepared.request, prepared);

      let handle: FinetuneHandle;
      try {
        handle = await sdk.finetune(params);
      } catch (error) {
        return { status: 'rejected', reason: `qvac finetune rejected the job: ${messageOf(error)}` };
      }

      const requestId = typeof handle?.requestId === 'string' ? handle.requestId : undefined;
      const jobRef = requestId ? `qvac-job:${requestId}` : `qvac-job:${prepared.runId}:${idempotencyKey}`;
      const record: JobRecord = { jobRef, prepared, handle, requestId };
      jobs.set(jobRef, record);
      byIdempotency.set(idempotencyKey, jobRef);

      // Own the long-running handle: settle the terminal record out of band.
      void (async () => {
        try {
          const result = await handle.result;
          record.terminal = await terminalFrom(result, prepared, options, adapterNamespace, params);
          log('debug', 'qvac training settled', { jobRef, status: record.terminal.status });
        } catch (error) {
          record.terminal = { status: 'failed', error: messageOf(error) };
          log('warn', 'qvac training failed', { jobRef, error: messageOf(error) });
        }
      })();

      return { status: 'accepted', jobRef, operationId: prepared.runId };
    },

    async inspect(jobRef: string): Promise<TrainingObservation> {
      const record = jobs.get(jobRef);
      if (!record) return { status: 'unknown', error: 'unknown qvac training job' };
      if (record.terminal) return record.terminal;
      return {
        // A cancellation request is nonterminal: report the phase, not success.
        status: record.cancelRequested ? 'cancelling' : 'running',
        ...(record.lastFraction !== undefined ? { progress: record.lastFraction } : {}),
      };
    },

    async cancel(jobRef: string): Promise<TrainingCancelAcknowledgement> {
      const record = jobs.get(jobRef);
      if (!record) return { acknowledged: false };
      if (!record.requestId) {
        log('warn', 'qvac training cancel has no upstream requestId', { jobRef });
        return { acknowledged: false };
      }
      const sdk = await resolveSdk();
      if (typeof sdk.cancel !== 'function') return { acknowledged: false };
      try {
        await sdk.cancel({ requestId: record.requestId });
        record.cancelRequested = true;
        return { acknowledged: true };
      } catch (error) {
        log('warn', 'qvac training cancel failed', { jobRef, error: messageOf(error) });
        return { acknowledged: false };
      }
    },

    async *progress(jobRef: string): AsyncIterable<TrainingProgressEvent> {
      const record = jobs.get(jobRef);
      if (!record) {
        yield { status: 'unknown', detail: 'unknown qvac training job' };
        return;
      }
      const stream = record.handle.progressStream;
      if (!stream) {
        yield { status: 'running', detail: 'provider exposes no progress stream' };
        return;
      }
      for await (const event of stream) {
        const fraction = fractionOf(event);
        if (fraction !== undefined) record.lastFraction = fraction;
        const detail = detailOf(event);
        yield {
          status: 'running',
          ...(fraction !== undefined ? { fraction } : {}),
          ...(detail !== undefined ? { detail } : {}),
        };
      }
    },
  };

  return port;
}

function validateRequest(request: TrainingRequest): void {
  if (!request || typeof request !== 'object') throw new Error('training request must be an object');
  if (!request.runId) throw new Error('training request requires runId');
  if (!request.collectionId) throw new Error('training request requires collectionId');
  if (!request.baseModel || !request.baseModel.digest) {
    throw new Error('training request requires a digest-bearing baseModel');
  }
  if (!Array.isArray(request.trainingExampleIds) || request.trainingExampleIds.length === 0) {
    throw new Error('training request requires at least one training example');
  }
  if (!Array.isArray(request.seeds) || request.seeds.length === 0) {
    throw new Error('training request requires at least one seed');
  }
}

async function terminalFrom(
  result: unknown,
  prepared: PreparedTrainingJob,
  options: QvacTrainingPortOptions,
  adapterNamespace: string,
  params: FinetuneRunParams,
): Promise<TrainingObservation> {
  const adapterRef = options.resolveAdapter
    ? await options.resolveAdapter({
        result,
        request: prepared.request,
        prepared,
        params,
      })
    : options.extractAdapter
      ? options.extractAdapter(result, prepared.request)
      : defaultExtractAdapter(result, adapterNamespace);

  if (!adapterRef) {
    // A confirmed run without a digest-verified adapter is not deployable.
    return {
      status: 'failed',
      error:
        'qvac training returned no digest-bearing adapter reference — supply resolveAdapter to read and hash options.outputParametersDir',
    };
  }
  return { status: 'confirmed', adapterRef };
}

function defaultExtractAdapter(result: unknown, adapterNamespace: string): TrainingArtifactRef | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const value = result as Record<string, unknown>;
  const direct = value.adapterRef;
  if (isArtifactRef(direct)) return direct;
  if (typeof value.adapterDigest === 'string' && value.adapterDigest.length > 0) {
    return { namespace: adapterNamespace, algorithm: 'sha3-256', digest: value.adapterDigest };
  }
  if (typeof value.digest === 'string' && typeof value.namespace === 'string') {
    return {
      namespace: value.namespace,
      algorithm: 'sha3-256',
      digest: value.digest,
    };
  }
  return undefined;
}

function isArtifactRef(value: unknown): value is TrainingArtifactRef {
  if (!value || typeof value !== 'object') return false;
  const ref = value as Record<string, unknown>;
  return (
    typeof ref.namespace === 'string' &&
    ref.algorithm === 'sha3-256' &&
    typeof ref.digest === 'string'
  );
}

function fractionOf(event: unknown): number | undefined {
  if (typeof event === 'number') return clampFraction(event);
  if (!event || typeof event !== 'object') return undefined;
  const value = event as Record<string, unknown>;
  // QVAC's FinetuneProgress reports per-epoch batch position.
  if (
    typeof value.current_batch === 'number' &&
    typeof value.total_batches === 'number' &&
    value.total_batches > 0
  ) {
    return clampFraction(value.current_batch / value.total_batches);
  }
  for (const key of ['fraction', 'progress', 'percent']) {
    const raw = value[key];
    if (typeof raw === 'number') {
      return clampFraction(key === 'percent' ? raw / 100 : raw);
    }
  }
  return undefined;
}

function detailOf(event: unknown): string | undefined {
  if (!event || typeof event !== 'object') return undefined;
  const value = event as Partial<FinetuneProgress> & Record<string, unknown>;
  if (typeof value.message === 'string') return value.message;
  const parts: string[] = [];
  if (typeof value.current_epoch === 'number') parts.push(`epoch ${value.current_epoch}`);
  if (typeof value.global_steps === 'number') parts.push(`step ${value.global_steps}`);
  if (typeof value.loss === 'number') parts.push(`loss ${value.loss}`);
  if (typeof value.eta_ms === 'number') parts.push(`eta ${Math.round(value.eta_ms / 1000)}s`);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function defaultDigest(domain: string, canonicalBody: string): string {
  const bytes = sha3_256(new TextEncoder().encode(`${domain}\u0000${canonicalBody}`));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
