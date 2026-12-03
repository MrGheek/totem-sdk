/**
 * Provider resilience boundary.
 *
 * - `submit` is never retried here: an unknown outcome is the journal's
 *   `ambiguous` state, resolved by `checkIntent`/reconcile, not by a blind
 *   retry.
 * - `check`, `verify` and `checkIntent` may retry within an explicit budget.
 * - A circuit breaker fails fast during a provider outage instead of burning
 *   the retry budget on every anchor.
 */

import type {
  AnchorCheck,
  AnchorIntent,
  AnchorProvider,
  AnchorRecord,
  AnchorSubmission,
  AnchorVerification,
  FinalityPolicy,
} from './types.js';

export interface AnchorResilienceOptions {
  /** Per-call timeout. Default 30s. */
  timeoutMs?: number;
  /** Total attempts for read-only provider calls. Default 3. */
  maxReadAttempts?: number;
  /** Base backoff between read attempts. Default 250ms. */
  retryBaseMs?: number;
  /** Max backoff. Default 5000ms. */
  retryMaxMs?: number;
  /** Consecutive failures before the circuit opens. Default 5. */
  failureThreshold?: number;
  /** How long the circuit stays open. Default 30s. */
  cooldownMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface AnchorProviderStats {
  state: 'closed' | 'open' | 'half-open';
  consecutiveFailures: number;
  openedAt?: number;
  submitCalls: number;
  readCalls: number;
  retries: number;
  timeouts: number;
  rejectedByCircuit: number;
}

export type ResilientAnchorProvider = AnchorProvider & {
  stats(): AnchorProviderStats;
  reset(): void;
};

export class AnchorProviderError extends Error {
  constructor(
    readonly code: 'PROVIDER_TIMEOUT' | 'PROVIDER_CIRCUIT_OPEN' | 'PROVIDER_RATE_LIMITED' | 'PROVIDER_ERROR',
    message: string,
  ) {
    super(message);
    this.name = 'AnchorProviderError';
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRateLimited(error: unknown): boolean {
  const message = String((error as Error)?.message ?? error).toLowerCase();
  return message.includes('429') || message.includes('rate limit') || message.includes('too many requests');
}

export function withAnchorResilience(
  provider: AnchorProvider,
  options: AnchorResilienceOptions = {},
): ResilientAnchorProvider {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxReadAttempts = Math.max(1, options.maxReadAttempts ?? 3);
  const retryBaseMs = options.retryBaseMs ?? 250;
  const retryMaxMs = options.retryMaxMs ?? 5_000;
  const failureThreshold = Math.max(1, options.failureThreshold ?? 5);
  const cooldownMs = options.cooldownMs ?? 30_000;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;

  const state: AnchorProviderStats = {
    state: 'closed',
    consecutiveFailures: 0,
    submitCalls: 0,
    readCalls: 0,
    retries: 0,
    timeouts: 0,
    rejectedByCircuit: 0,
  };

  function gate(): void {
    if (state.state !== 'open') return;
    if (now() - (state.openedAt ?? 0) >= cooldownMs) {
      state.state = 'half-open';
      return;
    }
    state.rejectedByCircuit += 1;
    throw new AnchorProviderError(
      'PROVIDER_CIRCUIT_OPEN',
      `provider ${provider.id} circuit is open; retry after cooldown`,
    );
  }

  function recordSuccess(): void {
    state.state = 'closed';
    state.consecutiveFailures = 0;
    state.openedAt = undefined;
  }

  function recordFailure(): void {
    state.consecutiveFailures += 1;
    if (state.state === 'half-open' || state.consecutiveFailures >= failureThreshold) {
      state.state = 'open';
      state.openedAt = now();
    }
  }

  async function withTimeout<T>(label: string, work: () => Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            state.timeouts += 1;
            reject(new AnchorProviderError('PROVIDER_TIMEOUT', `provider ${provider.id} ${label} timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function read<T>(label: string, work: () => Promise<T>): Promise<T> {
    gate();
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxReadAttempts; attempt += 1) {
      try {
        state.readCalls += 1;
        const result = await withTimeout(label, work);
        recordSuccess();
        return result;
      } catch (error) {
        lastError = error;
        if (error instanceof AnchorProviderError && error.code === 'PROVIDER_CIRCUIT_OPEN') throw error;
        recordFailure();
        if (attempt >= maxReadAttempts) break;
        if (!(error instanceof AnchorProviderError) && !isRateLimited(error)) {
          // Deterministic provider errors (not found, unsupported) are not retried.
          const message = String((error as Error)?.message ?? error).toLowerCase();
          if (message.includes('not found') || message.includes('unsupported') || message.includes('invalid')) break;
        }
        state.retries += 1;
        const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** (attempt - 1));
        await sleep(delay);
      }
    }
    if (lastError instanceof AnchorProviderError) throw lastError;
    const code = isRateLimited(lastError) ? 'PROVIDER_RATE_LIMITED' : 'PROVIDER_ERROR';
    throw new AnchorProviderError(code, String((lastError as Error)?.message ?? lastError));
  }

  const wrapped: ResilientAnchorProvider = {
    id: provider.id,
    capabilities: provider.capabilities,

    async submit(intent: AnchorIntent): Promise<AnchorSubmission> {
      gate();
      state.submitCalls += 1;
      try {
        const result = await withTimeout('submit', () => provider.submit(intent));
        recordSuccess();
        return result;
      } catch (error) {
        recordFailure();
        throw error;
      }
    },

    async check(record: AnchorRecord, finality?: FinalityPolicy): Promise<AnchorCheck> {
      return read('check', () => provider.check(record, finality));
    },

    async verify(record: AnchorRecord): Promise<AnchorVerification> {
      return read('verify', () => provider.verify(record));
    },

    stats() {
      return { ...state };
    },

    reset() {
      state.state = 'closed';
      state.consecutiveFailures = 0;
      state.openedAt = undefined;
    },
  };

  if (provider.checkIntent) {
    wrapped.checkIntent = (intent: AnchorIntent) => read('checkIntent', () => provider.checkIntent!(intent));
  }

  return wrapped;
}
