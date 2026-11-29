#!/usr/bin/env node
/**
 * TTI-005 — native Bare / Pear / Android qualification runner.
 *
 * Runs the executable probes declared in `qualification/native-platforms.json`
 * on the current machine and reports each target as qualified or unqualified.
 * A target needs BOTH a working command and every declared artifact; an absent
 * toolchain is reported as unqualified, never assumed.
 *
 * Usage:
 *   node scripts/qualify-native-platforms.mjs
 *   node scripts/qualify-native-platforms.mjs --best-effort   # discovery: exit 0
 *   node scripts/qualify-native-platforms.mjs --json
 *   node scripts/qualify-native-platforms.mjs --target=bare    # one target
 *
 * Exit codes: 0 all required targets qualified, 1 otherwise.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bestEffort = process.argv.includes('--best-effort');
const wantJson = process.argv.includes('--json');
const only = process.argv
  .filter((a) => a.startsWith('--target='))
  .map((a) => a.slice('--target='.length));

const specPath = join(root, 'qualification', 'native-platforms.json');
const spec = JSON.parse(readFileSync(specPath, 'utf8'));

/** Resolve a Bare binary the same way scripts/run-bare.mjs does. */
function resolveBare() {
  if (process.env.BARE_BIN) return process.env.BARE_BIN;
  const pnpmDir = join(root, 'node_modules', '.pnpm');
  if (existsSync(pnpmDir)) {
    const prefix = `bare-runtime-${process.platform}-${process.arch}@`;
    for (const entry of readdirSync(pnpmDir)) {
      if (!entry.startsWith(prefix)) continue;
      const bin = join(pnpmDir, entry, 'node_modules', prefix.slice(0, -1), 'bin', 'bare');
      if (existsSync(bin)) return bin;
    }
  }
  return 'bare';
}

function which(command) {
  const result = spawnSync(process.platform === 'win32' ? 'where' : 'which', [command], {
    encoding: 'utf8',
  });
  if (result.status !== 0) return null;
  const first = (result.stdout ?? '').split('\n').map((s) => s.trim()).find(Boolean);
  return first ?? null;
}

function probe(target) {
  const binary = target.command === 'bare' ? resolveBare() : which(target.command) ?? target.command;
  const result = spawnSync(binary, target.args ?? [], {
    encoding: 'utf8',
    timeout: target.timeoutMs ?? 30_000,
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();

  if (result.error) {
    return { qualified: false, binary, reason: result.error.message, output };
  }
  if (result.status !== 0) {
    return { qualified: false, binary, reason: `exited ${result.status}`, output };
  }
  if (!output) {
    return { qualified: false, binary, reason: 'command produced no output', output };
  }

  if (target.requiresDevice === true) {
    const devices = spawnSync(binary, ['devices'], { encoding: 'utf8', timeout: 30_000 });
    const lines = `${devices.stdout ?? ''}`
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('List of devices'));
    const attached = lines.filter((line) => !line.startsWith('*') && line.includes('device'));
    if (attached.length === 0) {
      return { qualified: false, binary, reason: 'no adb device attached', output };
    }
  }

  return { qualified: true, binary, reason: 'ok', output };
}

function checkArtifacts(target) {
  const missing = [];
  for (const relative of target.artifacts ?? []) {
    if (!existsSync(join(root, relative))) missing.push(relative);
  }
  return missing;
}

const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  targets: [],
};

for (const target of spec.targets) {
  if (only.length > 0 && !only.includes(target.id)) continue;
  const missing = checkArtifacts(target);
  const result = probe(target);
  const qualified = result.qualified && missing.length === 0;
  report.targets.push({
    id: target.id,
    required: target.required !== false,
    qualified,
    binary: result.binary,
    reason: qualified
      ? 'ok'
      : missing.length > 0
        ? `missing artifacts: ${missing.join(', ')}`
        : result.reason,
    version: qualified ? result.output.split('\n')[0] : undefined,
  });
}

const requiredFailures = report.targets.filter((t) => t.required && !t.qualified);
report.qualified = requiredFailures.length === 0;

if (wantJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`native-platform-qualification: ${report.qualified ? 'QUALIFIED' : 'UNQUALIFIED'}`);
  console.log(`  host: ${report.platform} (${report.node})`);
  for (const target of report.targets) {
    const mark = target.qualified ? 'PASS' : target.required ? 'FAIL' : 'SKIP';
    console.log(`  [${mark}] ${target.id}${target.version ? ` — ${target.version}` : ''}`);
    if (!target.qualified) console.log(`         ${target.reason}`);
  }
  if (!report.qualified) {
    console.log('  Required toolchains are absent. Run this on the qualification host (Bare + Pear installed, device attached).');
  }
}

process.exitCode = report.qualified || bestEffort ? 0 : 1;
