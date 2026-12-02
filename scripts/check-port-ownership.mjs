#!/usr/bin/env node
/**
 * Port ownership gate (RFC-048 §12.6).
 *
 * `check-state-ports.mjs` proves that the scripts it can build stay inside their
 * declared *bands*. That is not the same as proving that two programs do not
 * claim the same port: a new program may pick any number inside `omnia-programs`
 * and the band gate will pass.
 *
 * This gate makes every fixed `*_PORT` constant an explicit, reviewed
 * allocation:
 *
 *   1. It parses `export const <NAME>_PORT = <n>` from every package's source.
 *   2. Within one coin class, two different symbols may not share a port
 *      (ports are per-coin namespaces, so the same number in another class is
 *      fine).
 *   3. Every port must fall inside one of the bands the registry declares for
 *      its package.
 *   4. The discovered set must equal `scripts/port-allocations.json` exactly —
 *      a new constant cannot land without a reviewed table entry, and a table
 *      entry cannot outlive its constant.
 *
 * Usage:
 *   node scripts/check-port-ownership.mjs            # gate
 *   node scripts/check-port-ownership.mjs --write    # refresh the table
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TABLE = join(ROOT, 'scripts', 'port-allocations.json');
const WRITE = process.argv.includes('--write');

const registry = JSON.parse(readFileSync(join(ROOT, 'scripts', 'state-port-registry.json'), 'utf8'));
const bands = new Map(registry.bands.map((band) => [band.id, band]));

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'rust') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(path);
  }
  return out;
}

function packageName(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).name;
  } catch {
    return null;
  }
}

const discovered = [];
const unknownPackages = new Set();
const packagesDir = join(ROOT, 'packages');
for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const dir = join(packagesDir, entry.name);
  const spec = registry.packages[entry.name];
  if (!spec) {
    unknownPackages.add(entry.name);
    continue;
  }
  const name = packageName(dir) ?? entry.name;
  for (const file of walk(dir)) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/export const ([A-Z0-9_]+_PORT)\s*=\s*(\d+)\b/g)) {
      discovered.push({
        coinClass: spec.coinClass,
        port: Number(match[2]),
        symbol: match[1],
        package: name,
        file: relative(ROOT, file),
      });
    }
  }
}

discovered.sort((a, b) => a.coinClass.localeCompare(b.coinClass) || a.port - b.port || a.symbol.localeCompare(b.symbol));

const failures = [];
const report = (message) => failures.push(message);

// 2. uniqueness within a coin class
const byClassPort = new Map();
for (const allocation of discovered) {
  const key = `${allocation.coinClass}:${allocation.port}`;
  const list = byClassPort.get(key) ?? [];
  list.push(allocation);
  byClassPort.set(key, list);
}
for (const [key, list] of byClassPort) {
  const symbols = new Set(list.map((entry) => entry.symbol));
  if (symbols.size > 1) {
    report(
      `collision: ${key} claimed by ${[...symbols].join(', ')} `
      + `(${[...new Set(list.map((entry) => entry.package))].join(', ')})`,
    );
  }
}

// 3. every port inside a band the package declares
for (const allocation of discovered) {
  const spec = Object.values(registry.packages).find((entry) => entry.coinClass === allocation.coinClass);
  const declared = spec?.bands ?? [];
  const inside = declared.some((id) => {
    const band = bands.get(id);
    return band && allocation.port >= band.from && allocation.port <= band.to;
  });
  if (!inside) {
    report(
      `out-of-band: ${allocation.package} ${allocation.symbol} = ${allocation.port} `
      + `is not inside [${declared.join(', ')}]`,
    );
  }
}

// 4. table parity
const table = WRITE
  ? { version: 1, note: 'Reviewed fixed port allocations. Regenerated with node scripts/check-port-ownership.mjs --write after review.', allocations: [] }
  : JSON.parse(readFileSync(TABLE, 'utf8'));

const keyOf = (entry) => `${entry.coinClass}|${entry.port}|${entry.symbol}`;
const discoveredKeys = new Set(discovered.map(keyOf));
const tableKeys = new Set((table.allocations ?? []).map(keyOf));

if (!WRITE) {
  for (const entry of discovered) {
    if (!tableKeys.has(keyOf(entry))) {
      report(`unregistered: ${entry.package} ${entry.symbol} = ${entry.port} (${entry.coinClass}) has no reviewed allocation`);
    }
  }
  for (const entry of table.allocations ?? []) {
    if (!discoveredKeys.has(keyOf(entry))) {
      report(`stale allocation: ${entry.coinClass} port ${entry.port} ${entry.symbol} no longer exists in source`);
    }
  }
}

if (unknownPackages.size > 0 && !WRITE) {
  // Not a failure: a package without value-bearing state is simply not registered.
  console.log(`  note: ${unknownPackages.size} package(s) have no coin class and are not scanned`);
}

if (WRITE) {
  table.allocations = discovered.map(({ coinClass, port, symbol, package: pkg, file }) => ({ coinClass, port, symbol, package: pkg, file }));
  writeFileSync(TABLE, `${JSON.stringify(table, null, 2)}\n`);
  console.log(`Port ownership: wrote ${discovered.length} allocations to scripts/port-allocations.json`);
  process.exit(0);
}

if (failures.length > 0) {
  console.error('✗ Port ownership gate failed:');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}

console.log(`Port ownership: ${discovered.length} fixed allocations are unique per coin class, in band, and match the reviewed table.`);
