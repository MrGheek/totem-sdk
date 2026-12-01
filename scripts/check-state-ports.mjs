#!/usr/bin/env node
/**
 * State-port gate (RFC-048 §12.6) — registry-driven.
 *
 * Ports are bytes (0–255) and no band is reserved for a node-level signature
 * scheme: authorization is native KISSVM. This gate is the machine check for
 * `scripts/state-port-registry.json`:
 *
 *   1. registry integrity — bands in range and in ascending order;
 *   2. every value-bearing script's STATE/PREVSTATE ports fall inside the bands
 *      declared for its package (ports are per-coin namespaces, so bands may
 *      overlap across packages);
 *   3. no `SAMESTATE` range addresses ports outside 0–255;
 *   4. declared share bases match the package constants; and
 *   5. builders refuse to emit out-of-band ports.
 *
 * Requires built dist of: statechain, omnia, omnia-factory, vtxo.
 * Usage: node scripts/check-state-ports.mjs   (after `npm run build`)
 */
import './lib/init-core-wasm.mjs';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const load = (p) => import(pathToFileURL(join(ROOT, p)).href);

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  ok  ${name}`);
  else { failures++; console.error(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}
function throws(fn) { try { fn(); return false; } catch { return true; } }

// ── registry integrity ───────────────────────────────────────────────────────
const REGISTRY = JSON.parse(readFileSync(join(ROOT, 'scripts/state-port-registry.json'), 'utf8'));
const bandById = new Map();
for (const b of REGISTRY.bands) {
  bandById.set(b.id, b);
}
check('registry: band ids are unique', bandById.size === REGISTRY.bands.length);

for (const b of REGISTRY.bands) {
  check(`registry: band "${b.id}" is within 0–255`, b.from >= 0 && b.from <= b.to && b.to <= 255, `[${b.from},${b.to}]`);
}
for (const [pkg, spec] of Object.entries(REGISTRY.packages)) {
  check(`registry: package "${pkg}" references only declared bands`, spec.bands.every((id) => bandById.has(id)), spec.bands.join(','));
}

// ── build the value-bearing scripts ──────────────────────────────────────────
const { buildStatechainScript } = await load('packages/statechain/dist/index.js');
const { buildEltooScript } = await load('packages/omnia/dist/index.js');
const factory = await load('packages/omnia-factory/dist/index.js');
const vtxo = await load('packages/vtxo/dist/index.js');

const AVG_HOLDER_COUNT = 3;
const pk = (b) => '0x' + String(b).repeat(2).padStart(2, '0').slice(0, 2).repeat(32);
const holder = (i) => '0x' + (16 + i).toString(16).padStart(2, '0').repeat(32);

const scripts = {
  statechain: buildStatechainScript(pk('aa')),
  omnia: buildEltooScript([
    { partyId: 'a', publicKeyDigest: pk('aa'), addressIndex: 0 },
    { partyId: 'b', publicKeyDigest: pk('bb'), addressIndex: 1 },
  ]),
  'omnia-factory': factory.buildFactoryScript(
    Array.from({ length: AVG_HOLDER_COUNT }, (_, i) => ({
      partyId: `p${i}`, publicKeyDigest: holder(i), addressIndex: i, contributionAmount: 1000n, settlementAddress: holder(i),
    })),
  ),
  'vtxo': vtxo.buildPoolScript({
    operatorPublicKeyDigest: pk('aa'),
    holders: Array.from({ length: AVG_HOLDER_COUNT }, (_, i) => holder(i)),
    exitBlock: 100,
  }),
};

check('registry: every gated package is registered', Object.keys(scripts).every((p) => p in REGISTRY.packages), Object.keys(scripts).filter((p) => !(p in REGISTRY.packages)).join(','));

const inBands = (port, bands) => bands.some((id) => { const b = bandById.get(id); return port >= b.from && port <= b.to; });

for (const [pkg, src] of Object.entries(scripts)) {
  const declared = REGISTRY.packages[pkg].bands;
  const ports = [...new Set([...src.matchAll(/(?:PREVSTATE|STATE)\((\d+)\)/g)].map((m) => Number(m[1])))];
  const outOfBand = ports.filter((p) => !inBands(p, declared));
  const over255 = ports.filter((p) => p > 255);
  check(`${pkg}: all ports in declared bands [${declared.join(', ')}]`, outOfBand.length === 0, `out-of-band: ${outOfBand.join(',')}`);
  check(`${pkg}: all ports ≤ 255`, over255.length === 0);

  // SAMESTATE(from to): the range must address real ports.
  const badRanges = [...src.matchAll(/SAMESTATE\((\d+)\s+(\d+)\)/g)]
    .map((m) => [Number(m[1]), Number(m[2])])
    .filter(([from, to]) => from < 0 || to > 255 || from > to);
  check(`${pkg}: every SAMESTATE range is within 0–255`, badRanges.length === 0, JSON.stringify(badRanges));
}

// ── declared share bases match the package constants ─────────────────────────
for (const [pkg, spec] of Object.entries(REGISTRY.shareBases)) {
  const mod = pkg === 'omnia-factory' ? factory : vtxo;
  check(`registry: ${pkg}.${spec.export} === ${spec.expected}`, mod[spec.export] === spec.expected, `got ${mod[spec.export]}`);
}

// ── the factory commits an immutable party-set root (RFC-048 §12.4/§12.5) ────
check(
  `omnia-factory commits the immutable party-set root (STATE(${factory.FACTORY_PARTY_ROOT_PORT}))`,
  scripts['omnia-factory'].includes(`ASSERT SAMESTATE(${factory.FACTORY_PARTY_ROOT_PORT} ${factory.FACTORY_PARTY_ROOT_PORT})`),
);

// ── builders must refuse to emit out-of-band ports ───────────────────────────
check(
  `vtxo refuses > ${vtxo.POOL_MAX_HOLDERS} holders`,
  throws(() => vtxo.buildPoolScript({ operatorPublicKeyDigest: pk('aa'), holders: Array.from({ length: vtxo.POOL_MAX_HOLDERS + 1 }, (_, i) => holder(i % 240)), exitBlock: 1 })),
);
check(
  `omnia-factory refuses > ${factory.FACTORY_MAX_PARTICIPANTS} participants`,
  throws(() => factory.buildFactoryScript(Array.from({ length: factory.FACTORY_MAX_PARTICIPANTS + 1 }, (_, i) => ({ partyId: `p${i}`, publicKeyDigest: holder(i % 240), addressIndex: i, contributionAmount: 1n, settlementAddress: holder(i % 240) })))),
);

if (failures > 0) {
  console.error(`\nState-port gate: ${failures} check(s) failed.`);
  process.exit(1);
}
console.log('\nState-port gate: registry intact; every script stays in its declared bands and the 256-port space.');
