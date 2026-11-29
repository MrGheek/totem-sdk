/**
 * RFC-007 Phase 3a — QVAC provider-verification gate.
 *
 * Crash/disk behavior is exercised against the *injected runtime* and labelled
 * `adapter-verified` — never an @totemsdk SDK guarantee. Includes the RFC
 * `provider-restart-does-not-resume-inference` assertion.
 */

import {
  QVAC_PROVIDER_VERIFIED_CLAIMS,
  verifyQvacRuntimeBehavior,
  type QvacRuntimeVerificationMark,
} from '../provider-verification.js';
import { createQvacIntelligenceProvider } from '../provider.js';
import type { QvacSdkLike } from '../qvac-sdk.js';

/** Minimal healthy runtime used as the base surface for the crash scenarios. */
function baseSdk(): QvacSdkLike {
  return {
    version: '0.24.2',
    completion: async () => ({ text: 'ok' }),
  };
}

describe('@totemsdk/qvac — provider-verification gate (Phase 3a)', () => {
  it('labels the boundary: adapter-verified, not an SDK guarantee', () => {
    expect(QVAC_PROVIDER_VERIFIED_CLAIMS.provider).toBe('qvac');
    expect(QVAC_PROVIDER_VERIFIED_CLAIMS.level).toBe('adapter-verified');
    expect(QVAC_PROVIDER_VERIFIED_CLAIMS.boundary).toContain('adapter-verified');
    expect(QVAC_PROVIDER_VERIFIED_CLAIMS.boundary).toContain('not an @totemsdk SDK guarantee');
    expect(QVAC_PROVIDER_VERIFIED_CLAIMS.boundary).toContain('@totemsdk/storage');
  });

  it('verifies both surviving scenarios against the injected runtime and returns an adapter-verified mark', async () => {
    const mark: QvacRuntimeVerificationMark = await verifyQvacRuntimeBehavior({ sdk: baseSdk() });
    expect(mark.level).toBe('adapter-verified');
    expect(mark.provider).toBe('qvac');
    expect(mark.exercised).toEqual([
      'in-flight-runs-die-with-runtime',
      'restart-does-not-resume',
    ]);
    expect(mark.details).toHaveLength(2);
    for (const observation of mark.details) {
      expect(mark.exercised).toContain(observation.scenario);
      expect(observation.verifies.length).toBeGreaterThan(0);
    }
  });

  describe('provider-restart-does-not-resume-inference', () => {
    it('a fresh provider instance over the same runtime never resumes an in-flight run', async () => {
      let completions = 0;
      let settle!: (value: unknown) => void;
      const sdk = baseSdk();
      (sdk as Record<string, unknown>).completion = () => {
        completions += 1;
        return new Promise((resolve) => {
          settle = resolve;
        });
      };

      const first = createQvacIntelligenceProvider({ sdk });
      const pending = first.invoke({
        domain: 'llm',
        op: 'completion',
        params: { prompt: 'x' },
        requestId: 'req-1',
      });
      await Promise.resolve();

      const second = createQvacIntelligenceProvider({ sdk });
      expect(second.activeRequests.size).toBe(0);
      expect((await second.cancel('req-1')).ok).toBe(false);

      settle({ text: 'done' });
      expect((await pending).ok).toBe(true);
      expect(completions).toBe(1);
    });

    it('a new dispatch through the restarted provider is a brand-new request', async () => {
      let completions = 0;
      const sdk = baseSdk();
      (sdk as Record<string, unknown>).completion = async () => {
        completions += 1;
        return { text: 'ok' };
      };

      const first = createQvacIntelligenceProvider({ sdk });
      await first.invoke({ domain: 'llm', op: 'completion', params: { prompt: 'a' } });

      const second = createQvacIntelligenceProvider({ sdk });
      const result = await second.invoke({
        domain: 'llm',
        op: 'completion',
        params: { prompt: 'b' },
        requestId: 'req-2',
      });
      expect(result.ok).toBe(true);
      expect(result.requestId).toBe('req-2');
      expect(completions).toBe(2);
    });
  });

  describe('in-flight runs die with the runtime', () => {
    it('a completion interrupted by runtime death is a soft failure, never completed', async () => {
      const sdk = baseSdk();
      (sdk as Record<string, unknown>).completion = async () => {
        throw new Error('runtime process died');
      };
      const provider = createQvacIntelligenceProvider({ sdk });
      const result = await provider.invoke({
        domain: 'llm',
        op: 'completion',
        params: { prompt: 'x' },
        requestId: 'death',
      });
      expect(result.ok).toBe(false);
      expect(provider.activeRequests.size).toBe(0);
    });
  });
});