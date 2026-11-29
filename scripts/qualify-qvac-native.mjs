#!/usr/bin/env node
/**
 * TTI-001 — qualify a real, native QVAC runtime against the @totemsdk/qvac
 * adapter.
 *
 * The SDK never ships the native @qvac/sdk runtime, so qualification must be
 * driven by the environment that actually has it. This script loads a
 * user-supplied runtime module and runs the same probes the package exports
 * (`qualifyQvacNativeRuntime`), then fails closed unless the runtime
 * self-identifies as native and every required probe passes.
 *
 * Runtime module contract (ESM):
 *
 *   export const identity = {
 *     kind: 'native',                 // 'native' | 'injected' | 'mock'
 *     name: '@qvac/sdk',
 *     version: '0.25.0',
 *     platform: 'bare-darwin-arm64',
 *     evidence: { build: 'sha256:…' },
 *   };
 *   export const sdk = await import('@qvac/sdk'); // or createQvacSdk()
 *
 * Usage:
 *   QVAC_NATIVE_MODULE=/path/to/runtime.mjs node scripts/qualify-qvac-native.mjs
 *   ... --capabilities=completion,streaming,cancellation,rag
 *   ... --best-effort     # report unqualified but exit 0 (discovery only)
 *   ... --json
 *
 * Exit codes: 0 qualified, 1 unqualified / missing runtime (fail-closed).
 */

import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bestEffort = process.argv.includes('--best-effort');
const json = process.argv.includes('--json');
const capabilitiesArg = process.argv.find((a) => a.startsWith('--capabilities='));
const capabilities = capabilitiesArg
  ? capabilitiesArg.slice('--capabilities='.length).split(',').map((s) => s.trim()).filter(Boolean)
  : ['completion'];

const distEntry = join(root, 'packages', 'qvac', 'dist', 'index.js');

function emit(report) {
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`qvac-native-qualification: ${report.level.toUpperCase()}`);
  console.log(`  runtime : ${report.identity.name}@${report.identity.version} (${report.identity.kind})`);
  if (report.identity.platform) console.log(`  platform: ${report.identity.platform}`);
  console.log(`  passed  : ${report.passed.join(', ') || '(none)'}`);
  for (const failure of report.failed) console.log(`  FAILED  : ${failure.id} — ${failure.reason}`);
}

function unqualified(reason) {
  return {
    level: 'unqualified',
    provider: 'qvac',
    identity: { kind: 'mock', name: '(none)', version: '0.0.0' },
    requiredCapabilities: capabilities,
    passed: [],
    failed: [{ id: 'runtime-module', reason }],
    exercisedAt: Date.now(),
  };
}

async function main() {
  const modulePath = process.env.QVAC_NATIVE_MODULE;
  if (!modulePath) {
    const report = unqualified(
      'QVAC_NATIVE_MODULE is not set — no native runtime was supplied, so native qualification cannot run',
    );
    emit(report);
    if (bestEffort) return 0;
    console.error(
      'qvac-native-qualification: set QVAC_NATIVE_MODULE to a module exporting { identity, sdk } from a machine with the native @qvac/sdk runtime.',
    );
    return 1;
  }

  const absolute = isAbsolute(modulePath) ? modulePath : resolve(process.cwd(), modulePath);
  if (!existsSync(absolute)) {
    const report = unqualified(`runtime module not found: ${absolute}`);
    emit(report);
    return bestEffort ? 0 : 1;
  }

  if (!existsSync(distEntry)) {
    console.error('qvac-native-qualification: packages/qvac/dist/index.js is missing — run `pnpm --filter @totemsdk/qvac build` first.');
    return 1;
  }

  const { qualifyQvacNativeRuntime } = await import(pathToFileURL(distEntry).href);
  const mod = await import(pathToFileURL(absolute).href);
  const sdk = mod.sdk ?? mod.default?.sdk ?? mod.default;
  const identity = mod.identity ?? mod.default?.identity;
  if (!sdk || typeof sdk !== 'object') {
    const report = unqualified('runtime module did not export a usable `sdk` object');
    emit(report);
    return bestEffort ? 0 : 1;
  }
  if (!identity || typeof identity !== 'object') {
    const report = unqualified('runtime module did not export an `identity` record');
    emit(report);
    return bestEffort ? 0 : 1;
  }

  const report = await qualifyQvacNativeRuntime({ sdk, identity, requiredCapabilities: capabilities });
  emit(report);
  return report.level === 'native-qualified' ? 0 : bestEffort ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`qvac-native-qualification: ${error?.stack ?? error}`);
    process.exitCode = 1;
  });
