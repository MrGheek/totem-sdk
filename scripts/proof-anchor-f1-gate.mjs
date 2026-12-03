#!/usr/bin/env node
/**
 * Proof-anchor F1 gate.
 *
 * Runs the offline conformance vectors, then evaluates the evidence manifest.
 * The gate never infers live evidence from a passing unit test: native-node,
 * testnet, Integritas and audit stay BLOCKED until an operator records real
 * evidence in docs/audits/proof-anchor/evidence.json.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const evidencePath = resolve(root, 'docs/audits/proof-anchor/evidence.json');
const conformance = resolve(root, 'tests/qualification/proof-anchor/conformance.test.mjs');
const json = process.argv.includes('--json');

const evidenceGates = [
  {
    id: 'native-node',
    label: 'Native-node E2E (real node)',
    required: ['txId', 'recordedAt'],
    statusOf: (entry) => entry?.nativeNode,
  },
  {
    id: 'testnet',
    label: 'Testnet E2E with published tx ids',
    required: ['txIds', 'confirmations', 'recordedAt'],
    statusOf: (entry) => entry?.testnet,
  },
  {
    id: 'integritas',
    label: 'Integritas E2E (real API key)',
    required: ['txId', 'verifiedAt'],
    statusOf: (entry) => entry?.integritas,
  },
  {
    id: 'audit',
    label: 'Independent audit published',
    required: ['report', 'auditor', 'publishedAt'],
    statusOf: (entry) => entry?.audit,
  },
];

function loadEvidence() {
  if (!existsSync(evidencePath)) return null;
  try {
    return JSON.parse(readFileSync(evidencePath, 'utf8'));
  } catch (error) {
    return { __error: String(error) };
  }
}

function evaluateEvidence(gate, evidence) {
  if (!evidence) return { state: 'blocked', reason: 'evidence.json is missing' };
  if (evidence.__error) return { state: 'blocked', reason: `evidence.json is unreadable: ${evidence.__error}` };
  const entry = gate.statusOf(evidence);
  if (!entry) return { state: 'blocked', reason: 'no evidence recorded' };
  if (entry.status !== 'passed') return { state: entry.status ?? 'blocked', reason: entry.reason ?? 'not passed' };
  const missing = gate.required.filter((key) => {
    const value = entry[key];
    return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
  });
  if (missing.length > 0) return { state: 'blocked', reason: `missing ${missing.join(', ')}` };
  return { state: 'passed', reason: entry.reference ?? 'evidence recorded' };
}

const run = spawnSync(process.execPath, ['--test', conformance], { cwd: root, encoding: 'utf8' });
const codeGate = {
  id: 'offline-conformance',
  label: 'Offline lifecycle/conformance vectors',
  state: run.status === 0 ? 'passed' : 'failed',
  reason: run.status === 0 ? '6 vectors passed' : 'conformance test failed',
};

const evidence = loadEvidence();
const evidenceResults = evidenceGates.map((gate) => ({
  id: gate.id,
  label: gate.label,
  ...evaluateEvidence(gate, evidence),
}));

const all = [codeGate, ...evidenceResults];
const blocked = all.filter((entry) => entry.state !== 'passed');

if (json) {
  console.log(JSON.stringify({ f1: blocked.length === 0, gates: all }, null, 2));
} else {
  console.log('PROOF-ANCHOR F1 GATE');
  for (const entry of all) {
    const tag = entry.state === 'passed' ? 'PASS' : entry.state === 'failed' ? 'FAIL' : 'BLOCKED';
    console.log(`  [${tag}] ${entry.label} — ${entry.reason}`);
  }
  console.log('');
  console.log(blocked.length === 0 ? 'RESULT: F1 evidence complete' : `RESULT: NOT F1 (${blocked.length} gate${blocked.length === 1 ? '' : 's'} open)`);
  if (run.status !== 0 && run.stdout) console.log(run.stdout);
  if (run.status !== 0 && run.stderr) console.error(run.stderr);
}

process.exit(blocked.length === 0 ? 0 : 1);
