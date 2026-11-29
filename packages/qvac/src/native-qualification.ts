/**
 * @module @totemsdk/qvac/native-qualification
 *
 * TTI-001 — native QVAC runtime qualification.
 *
 * `provider-verification.ts` exercises the *injected runtime's* crash/disk
 * behaviour and deliberately labels the result `adapter-verified`. That is
 * the honest ceiling for a mock or a Node stand-in.
 *
 * This module is the next, stricter rung: it only ever returns
 * `native-qualified` when the caller presents a runtime that *self-identifies*
 * as native (`identity.kind === 'native'`) **and** every required capability
 * probe actually ran against it. There is no path from an injected/mock
 * runtime to `native-qualified`; an unavailable probe is a failure, not a
 * skip, and `assertNativeQualified()` fails closed for callers that gate on
 * the claim.
 *
 * What this is not: a cryptographic attestation of the binary. The identity
 * record is *evidence supplied by the caller* (build hash, device, package
 * provenance) and is reported verbatim so an operator can audit it. Treat it
 * like a test report, not a remote attestation.
 */

import type { QvacSdkLike } from './qvac-sdk.js';
import { createQvacIntelligenceProvider } from './provider.js';

export type QvacNativeCapability =
  | 'completion'
  | 'streaming'
  | 'cancellation'
  | 'rag';

export type QvacNativeRuntimeKind = 'native' | 'injected' | 'mock';

/**
 * Caller-supplied description of the runtime being qualified. `kind` is the
 * load-bearing field: only `native` is eligible for `native-qualified`.
 */
export interface QvacNativeRuntimeIdentity {
  readonly kind: QvacNativeRuntimeKind;
  readonly name: string;
  readonly version: string;
  /** Platform/device string, e.g. `android-arm64` or `bare-darwin-arm64`. */
  readonly platform?: string;
  /** Auditable evidence: build hash, package tarball digest, device model, … */
  readonly evidence?: Readonly<Record<string, string>>;
}

export interface QvacNativeQualificationFailure {
  readonly id: string;
  readonly reason: string;
}

export interface QvacNativeQualificationReport {
  readonly level: 'native-qualified' | 'unqualified';
  readonly provider: 'qvac';
  readonly identity: QvacNativeRuntimeIdentity;
  readonly requiredCapabilities: readonly QvacNativeCapability[];
  readonly passed: readonly string[];
  readonly failed: readonly QvacNativeQualificationFailure[];
  /** Epoch milliseconds at which the probes ran. */
  readonly exercisedAt: number;
}

export interface QvacNativeQualificationProbe {
  readonly capability: QvacNativeCapability;
  run(sdk: QvacSdkLike): Promise<void>;
}

export interface QualifyQvacNativeRuntimeInput {
  readonly sdk: QvacSdkLike;
  readonly identity: QvacNativeRuntimeIdentity;
  /**
   * Capabilities that must be exercised. Defaults to `['completion']` — the
   * minimum a runtime must do to be a usable QVAC runtime at all.
   */
  readonly requiredCapabilities?: readonly QvacNativeCapability[];
  /** Replace or extend the built-in probes (custom probes win on capability). */
  readonly probes?: readonly QvacNativeQualificationProbe[];
}

const DEFAULT_CAPABILITIES: readonly QvacNativeCapability[] = ['completion'];

/**
 * Run the native qualification probes and return a report. Failed probes are
 * recorded, never thrown: a caller that wants hard failure should use
 * {@link assertNativeQualified}.
 */
export async function qualifyQvacNativeRuntime(
  input: QualifyQvacNativeRuntimeInput,
): Promise<QvacNativeQualificationReport> {
  const requiredCapabilities = input.requiredCapabilities ?? DEFAULT_CAPABILITIES;
  const passed: string[] = [];
  const failed: QvacNativeQualificationFailure[] = [];

  const record = (id: string, reason: string): void => {
    failed.push({ id, reason });
  };

  // Gate 1 — identity. A runtime that does not self-identify as native can
  // never be reported as native-qualified, regardless of probe results.
  if (input.identity.kind !== 'native') {
    record(
      'runtime-identity',
      `runtime identity is '${input.identity.kind}', not 'native'; native qualification cannot be claimed`,
    );
  }

  // Gate 2 — probes. Every required capability must have a probe that runs
  // cleanly; a missing probe is a failure (never a silent skip).
  const probes = new Map<string, QvacNativeQualificationProbe>();
  for (const probe of BUILTIN_PROBES) probes.set(probe.capability, probe);
  for (const probe of input.probes ?? []) probes.set(probe.capability, probe);

  for (const capability of requiredCapabilities) {
    const probe = probes.get(capability);
    if (!probe) {
      record(`probe:${capability}`, 'no qualification probe is registered for this capability');
      continue;
    }
    try {
      await probe.run(input.sdk);
      passed.push(capability);
    } catch (error) {
      record(`probe:${capability}`, errorMessage(error));
    }
  }

  return {
    level: failed.length === 0 ? 'native-qualified' : 'unqualified',
    provider: 'qvac',
    identity: input.identity,
    requiredCapabilities,
    passed,
    failed,
    exercisedAt: Date.now(),
  };
}

/** Throws unless the report is a clean `native-qualified` result. */
export function assertNativeQualified(report: QvacNativeQualificationReport): void {
  if (report.level === 'native-qualified') return;
  const reasons = report.failed.map((f) => `${f.id}: ${f.reason}`).join('; ');
  throw new Error(`QVAC runtime is not native-qualified (${reasons || 'unknown reason'})`);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

async function invokeCompletion(sdk: QvacSdkLike): Promise<void> {
  const provider = createQvacIntelligenceProvider({ sdk, defaultTimeoutMs: 30_000 });
  const result = await provider.invoke({
    domain: 'llm',
    op: 'completion',
    params: { prompt: 'native-qualification ping' },
    requestId: 'native-qualify-completion',
  });
  if (result.ok !== true) {
    throw new Error(`completion probe failed: ${result.code ?? 'unknown'} ${result.message ?? ''}`.trim());
  }
  if (result.data === undefined) {
    throw new Error('completion probe returned no data');
  }
}

async function invokeStreaming(sdk: QvacSdkLike): Promise<void> {
  const provider = createQvacIntelligenceProvider({ sdk });
  let chunks = 0;
  let done = false;
  for await (const chunk of provider.invokeStream({
    domain: 'llm',
    op: 'completion',
    params: { prompt: 'native-qualification stream', stream: true },
    requestId: 'native-qualify-stream',
  })) {
    if (chunk.type === 'done') done = true;
    else chunks += 1;
  }
  if (chunks === 0) throw new Error('streaming probe produced no chunks');
  if (!done) throw new Error('streaming probe never emitted a done chunk');
}

async function invokeCancellation(sdk: QvacSdkLike): Promise<void> {
  const provider = createQvacIntelligenceProvider({ sdk });
  const pending = provider.invoke({
    domain: 'llm',
    op: 'completion',
    params: { prompt: 'native-qualification cancel', hang: true },
    requestId: 'native-qualify-cancel',
  });
  // Let the provider register + dispatch the request before cancelling.
  await Promise.resolve();
  await Promise.resolve();
  const cancelled = await provider.cancel('native-qualify-cancel');
  if (cancelled.ok !== true) {
    throw new Error(`cancel probe failed: ${cancelled.message ?? 'cancel was rejected'}`);
  }
  const outcome = await withTimeout(pending, 5_000, 'cancelled request did not settle');
  if (outcome.ok !== false) {
    throw new Error('a cancelled request was reported as completed');
  }
  if (provider.activeRequests.size !== 0) {
    throw new Error('a cancelled request remained registered');
  }
}

async function invokeRag(sdk: QvacSdkLike): Promise<void> {
  const provider = createQvacIntelligenceProvider({ sdk, defaultTimeoutMs: 30_000 });
  const result = await provider.invoke({
    domain: 'rag',
    op: 'ragSearch',
    params: { query: 'native-qualification' },
    requestId: 'native-qualify-rag',
  });
  if (result.ok !== true) {
    throw new Error(`rag probe failed: ${result.code ?? 'unknown'} ${result.message ?? ''}`.trim());
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const BUILTIN_PROBES: readonly QvacNativeQualificationProbe[] = [
  { capability: 'completion', run: invokeCompletion },
  { capability: 'streaming', run: invokeStreaming },
  { capability: 'cancellation', run: invokeCancellation },
  { capability: 'rag', run: invokeRag },
];
