#!/usr/bin/env node
/**
 * Invariant catalog gate.
 *
 * `docs/audit/INVARIANTS.md` is the audit's durable memory: every fix must name
 * the invariant it restores, and every `proven` row must cite a test that fails
 * when the property breaks. This script is the machine check for that table.
 *
 * It parses the pipe table and:
 *   1. refuses duplicate IDs;
 *   2. requires every `proven` row's test file to exist;
 *   3. requires every segment of the cited `describe > it` name to appear in
 *      that file (whitespace-normalised substring match, so wrapping is fine);
 *   4. reports the proven/gap split per theme with `--report`.
 *
 * `gap` rows are reported but do not fail: a gap is an honest statement that
 * nothing proves the invariant yet. Pass `--strict` to fail on gaps too (use it
 * in a burn-down job, not on every PR).
 *
 * Usage:
 *   node scripts/verify-invariants.mjs            # prove the proven rows
 *   node scripts/verify-invariants.mjs --report   # + coverage by theme, gaps
 *   node scripts/verify-invariants.mjs --strict   # also fail on every gap
 *
 * Exit codes: 0 pass, 1 failed invariant, 2 usage or catalog-format error.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG = join(ROOT, 'docs', 'audit', 'INVARIANTS.md');

const args = process.argv.slice(2);
const known = new Set(['--report', '--strict']);
const unknown = args.filter((a) => !known.has(a));
if (unknown.length > 0) {
  process.stderr.write(`invariants: unknown argument(s): ${unknown.join(' ')}\n`);
  process.stderr.write('usage: node scripts/verify-invariants.mjs [--report] [--strict]\n');
  process.exit(2);
}
const report = args.includes('--report');
const strict = args.includes('--strict');

// Themes in catalog order. A new theme is allowed but must be listed here so
// the report stays deterministic.
const THEME_ORDER = ['EXIT', 'AUTH', 'STATE', 'EVIDENCE', 'PORT', 'CONC', 'WIRING'];

function die(message) {
  process.stderr.write(`invariants: ${message}\n`);
  process.exit(2);
}

if (!existsSync(CATALOG)) die(`catalog not found at ${CATALOG}`);

const source = readFileSync(CATALOG, 'utf8');
const normalise = (s) => s.replace(/\s+/g, ' ').trim();
const unquote = (cell) => cell.replace(/`/g, '').trim();
const EMPTY = new Set(['', '—', '-', 'n/a', 'none']);

// ── parse ────────────────────────────────────────────────────────────────────
// Row shape:
// | ID | statement | adversary | test file | test name | status | note |
const ROW = /^\|\s*([A-Z][A-Z0-9]*-\d+)\s*\|/;

const rows = [];
const seen = new Map();
const malformed = [];

for (const [index, line] of source.split(/\r?\n/).entries()) {
  const match = ROW.exec(line);
  if (!match) continue;

  const cells = line.replace(/^\|/, '').replace(/\|\s*$/, '').split('|').map(unquote);
  if (cells.length < 7) {
    malformed.push(`line ${index + 1}: expected 7 cells, found ${cells.length}`);
    continue;
  }
  const [id, statement, adversary, testFile, testName, status, note] = cells;
  if (seen.has(id)) {
    malformed.push(`line ${index + 1}: duplicate ID ${id} (first at line ${seen.get(id)})`);
    continue;
  }
  seen.set(id, index + 1);

  if (status !== 'proven' && status !== 'gap') {
    malformed.push(`line ${index + 1}: ${id} has status "${status}" (expected proven or gap)`);
    continue;
  }
  if (!statement) malformed.push(`line ${index + 1}: ${id} has no statement`);

  const theme = id.slice(0, id.lastIndexOf('-'));
  rows.push({ id, theme, statement, adversary, testFile, testName, status, note, line: index + 1 });
}

if (rows.length === 0) die('no invariant rows found in the catalog table');
if (malformed.length > 0) {
  process.stderr.write('invariants: catalog format error\n');
  for (const problem of malformed) process.stderr.write(`  - ${problem}\n`);
  process.exit(2);
}

// ── check ────────────────────────────────────────────────────────────────────
const failures = [];
const warnings = [];
const byTheme = new Map();
for (const theme of THEME_ORDER) byTheme.set(theme, { proven: 0, gap: 0 });

for (const row of rows) {
  if (!byTheme.has(row.theme)) byTheme.set(row.theme, { proven: 0, gap: 0 });
  byTheme.get(row.theme)[row.status]++;

  if (row.status === 'gap') {
    if (!EMPTY.has(row.testFile) || !EMPTY.has(row.testName)) {
      warnings.push(`${row.id}: marked gap but cites a test; drop the citation or flip it to proven`);
    }
    if (strict) {
      failures.push(`${row.id}: gap — ${row.note || 'no test proves this invariant'}`);
    }
    continue;
  }

  // proven
  if (EMPTY.has(row.testFile)) {
    failures.push(`${row.id}: proven but cites no test file`);
    continue;
  }
  if (EMPTY.has(row.testName)) {
    failures.push(`${row.id}: proven but cites no test name`);
    continue;
  }

  const target = resolve(ROOT, row.testFile);
  if (!(target === ROOT || target.startsWith(ROOT + sep))) {
    failures.push(`${row.id}: test path escapes the repository: ${row.testFile}`);
    continue;
  }
  if (!existsSync(target)) {
    failures.push(`${row.id}: test file does not exist: ${row.testFile}`);
    continue;
  }

  const content = normalise(readFileSync(target, 'utf8'));
  const segments = row.testName.split('>').map(normalise).filter(Boolean);
  if (segments.length === 0) {
    failures.push(`${row.id}: empty test name`);
    continue;
  }
  const missing = segments.filter((segment) => !content.includes(segment));
  if (missing.length > 0) {
    for (const segment of missing) {
      failures.push(`${row.id}: test name not found in ${row.testFile}: "${segment}"`);
    }
  }
}

// ── report ───────────────────────────────────────────────────────────────────
const proven = rows.filter((r) => r.status === 'proven').length;
const gaps = rows.length - proven;

if (report) {
  process.stdout.write('\nInvariant coverage\n');
  process.stdout.write('──────────────────\n');
  for (const [theme, counts] of byTheme) {
    const total = counts.proven + counts.gap;
    if (total === 0) continue;
    const pct = Math.round((counts.proven / total) * 100);
    process.stdout.write(
      `  ${theme.padEnd(9)} ${String(counts.proven).padStart(3)} proven  ${String(counts.gap).padStart(3)} gap  ${String(total).padStart(3)} total  ${String(pct).padStart(3)}%\n`,
    );
  }
  process.stdout.write(
    `  ${'TOTAL'.padEnd(9)} ${String(proven).padStart(3)} proven  ${String(gaps).padStart(3)} gap  ${String(rows.length).padStart(3)} total\n`,
  );

  if (gaps > 0) {
    process.stdout.write('\nGaps (reported, not failed unless --strict)\n');
    for (const row of rows.filter((r) => r.status === 'gap')) {
      process.stdout.write(`  ${row.id}  ${row.statement}\n`);
      if (row.note) process.stdout.write(`          ${row.note}\n`);
    }
  }
  process.stdout.write('\n');
}

if (warnings.length > 0) {
  for (const warning of warnings) process.stderr.write(`invariants: warning: ${warning}\n`);
}

if (failures.length > 0) {
  process.stderr.write(`\ninvariants: ${failures.length} failed check(s)\n`);
  for (const failure of failures) process.stderr.write(`  FAIL ${failure}\n`);
  process.exit(1);
}

process.stdout.write(
  `invariants: ${rows.length} rows, ${proven} proven, ${gaps} gap — OK${strict ? ' (strict)' : ''}\n`,
);
if (!report && gaps > 0) {
  process.stdout.write('  (run with --report to list the gaps)\n');
}
