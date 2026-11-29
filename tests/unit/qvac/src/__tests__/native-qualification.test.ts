/**
 * TTI-001 — native QVAC runtime qualification.
 *
 * The load-bearing property: an injected/mock runtime can never be reported as
 * `native-qualified`, and a missing or failing probe is a failure — never a
 * silent pass.
 */

import {
  assertNativeQualified,
  qualifyQvacNativeRuntime,
  type QvacNativeRuntimeIdentity,
} from '../native-qualification.js';
import type { QvacSdkLike } from '../qvac-sdk.js';

const NATIVE_IDENTITY: QvacNativeRuntimeIdentity = {
  kind: 'native',
  name: '@qvac/sdk',
  version: '0.25.0',
  platform: 'bare-darwin-arm64',
  evidence: { build: 'sha256:deadbeef' },
};

function nativeSdk(): QvacSdkLike {
  return {
    version: '0.25.0',
    completion: async (params: Record<string, unknown>, opts: { signal?: AbortSignal }) => {
      if (params.hang) {
        return new Promise((_resolve, reject) => {
          if (opts.signal?.aborted) {
            reject(new Error('aborted'));
            return;
          }
          opts.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      if (params.stream) {
        return {
          events: (async function* () {
            yield { type: 'token', text: 'native' };
            yield { type: 'token', text: '-stream' };
          })(),
          final: Promise.resolve({ stats: { tokensIn: 2, tokensOut: 2 } }),
        };
      }
      return { text: 'ok' };
    },
    ragSearch: async () => ({ results: [] }),
  };
}

describe('@totemsdk/qvac — native qualification (TTI-001)', () => {
  it('certifies a native runtime that passes its required probes', async () => {
    const report = await qualifyQvacNativeRuntime({
      sdk: nativeSdk(),
      identity: NATIVE_IDENTITY,
      requiredCapabilities: ['completion', 'streaming', 'cancellation', 'rag'],
    });
    expect(report.level).toBe('native-qualified');
    expect(report.provider).toBe('qvac');
    expect(report.failed).toEqual([]);
    expect(report.passed).toEqual(['completion', 'streaming', 'cancellation', 'rag']);
    expect(report.identity.evidence).toEqual({ build: 'sha256:deadbeef' });
    expect(() => assertNativeQualified(report)).not.toThrow();
  });

  it('never certifies an injected or mock runtime, even when every probe passes', async () => {
    for (const kind of ['injected', 'mock'] as const) {
      const report = await qualifyQvacNativeRuntime({
        sdk: nativeSdk(),
        identity: { ...NATIVE_IDENTITY, kind },
        requiredCapabilities: ['completion'],
      });
      expect(report.level).toBe('unqualified');
      expect(report.passed).toContain('completion');
      expect(report.failed.map((f) => f.id)).toContain('runtime-identity');
      expect(() => assertNativeQualified(report)).toThrow(/not native-qualified/);
    }
  });

  it('records a failing probe instead of claiming qualification', async () => {
    const broken = nativeSdk();
    (broken as Record<string, unknown>).completion = async () => {
      throw new Error('runtime crashed loading the model');
    };
    const report = await qualifyQvacNativeRuntime({ sdk: broken, identity: NATIVE_IDENTITY });
    expect(report.level).toBe('unqualified');
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0].id).toBe('probe:completion');
    expect(report.failed[0].reason).toContain('runtime crashed loading the model');
  });

  it('treats a required capability with no probe as a failure (never a silent skip)', async () => {
    const report = await qualifyQvacNativeRuntime({
      sdk: nativeSdk(),
      identity: NATIVE_IDENTITY,
      requiredCapabilities: ['completion', 'telepathy' as never],
    });
    expect(report.level).toBe('unqualified');
    expect(report.failed.map((f) => f.id)).toContain('probe:telepathy');
  });

  it('uses a caller-supplied probe in place of the built-in one', async () => {
    const seen: string[] = [];
    const report = await qualifyQvacNativeRuntime({
      sdk: nativeSdk(),
      identity: NATIVE_IDENTITY,
      requiredCapabilities: ['completion'],
      probes: [
        {
          capability: 'completion',
          run: async () => {
            seen.push('custom');
          },
        },
      ],
    });
    expect(seen).toEqual(['custom']);
    expect(report.level).toBe('native-qualified');
  });
});
