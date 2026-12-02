#!/usr/bin/env node
/**
 * Audit-ledger validator.
 *
 * The Omnia R2 audit lived in a temp directory, which is how a ledger becomes
 * archaeology. Every audit now lives in `docs/audits/<date>-<name>/` with a
 * `findings.json` that this gate validates:
 *
 *   1. schema — id, severity, package, title, status; enums are closed;
 *   2. identity — ids are unique within an audit and across all audits;
 *   3. evidence — a high/critical finding that is `open` or `claimed` must name
 *      a probe path that exists (the rule that high/critical findings need
 *      reproduction, not just a code read);
 *   4. traceability — a `fixed` finding must name the fixing commit.
 *
 * Usage:
 *   node scripts/audit-ledger.mjs           # gate
 *   node scripts/audit-ledger.mjs --report  # counts only
 */
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const AUDITS = join(ROOT, 'docs', 'audits');
const REPORT = process.argv.includes('--report');

const SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);
const STATUSES = new Set(['fixed', 'already-fixed', 'open', 'claimed', 'wontfix']);
const NEEDS_PROBE = new Set(['critical', 'high']);

const failures = [];
const fail = (message) => failures.push(message);

function auditDirs() {
  if (!existsSync(AUDITS)) return [];
  return readdirSync(AUDITS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(AUDITS, entry.name))
    .filter((dir) => existsSync(join(dir, 'findings.json')));
}

const seenIds = new Map();
const totals = { audits: 0, findings: 0, bySeverity: {}, byStatus: {}, byPackage: {} };

for (const dir of auditDirs()) {
  const rel = join('docs', 'audits', dir.split(/[\\/]/).pop());
  let ledger;
  try {
    ledger = JSON.parse(readFileSync(join(dir, 'findings.json'), 'utf8'));
  } catch (error) {
    fail(`${rel}/findings.json: cannot parse (${error.message})`);
    continue;
  }

  totals.audits += 1;
  if (ledger.schemaVersion !== 1) fail(`${rel}: schemaVersion must be 1`);
  if (typeof ledger.audit !== 'string' || !ledger.audit) fail(`${rel}: "audit" must be a non-empty string`);
  if (typeof ledger.commit !== 'string' || !/^[0-9a-f]{7,40}$/.test(ledger.commit)) {
    fail(`${rel}: "commit" must be the audited commit hash`);
  }
  if (!Array.isArray(ledger.findings) || ledger.findings.length === 0) {
    fail(`${rel}: "findings" must be a non-empty array`);
    continue;
  }

  for (const finding of ledger.findings) {
    const where = `${rel}: ${finding?.id ?? '(missing id)'}`;
    if (typeof finding?.id !== 'string' || !/^R\d+-[A-Z]+-\d+$/.test(finding.id)) {
      fail(`${where}: id must look like R2-OMN-1`);
      continue;
    }
    if (seenIds.has(finding.id)) fail(`${where}: duplicate id (also in ${seenIds.get(finding.id)})`);
    else seenIds.set(finding.id, rel);

    if (!SEVERITIES.has(finding.severity)) fail(`${where}: severity "${finding.severity}" is not one of ${[...SEVERITIES].join(', ')}`);
    if (!STATUSES.has(finding.status)) fail(`${where}: status "${finding.status}" is not one of ${[...STATUSES].join(', ')}`);
    if (typeof finding.package !== 'string' || !finding.package) fail(`${where}: "package" must be a non-empty string`);
    if (typeof finding.title !== 'string' || finding.title.trim().length < 12) fail(`${where}: "title" is missing or too short`);

    if (finding.status === 'fixed' && !/^[0-9a-f]{7,40}$/.test(String(finding.commit ?? ''))) {
      fail(`${where}: a fixed finding must name the fixing commit`);
    }
    if (NEEDS_PROBE.has(finding.severity) && (finding.status === 'open' || finding.status === 'claimed')) {
      if (typeof finding.probe !== 'string' || !finding.probe) {
        fail(`${where}: an ${finding.severity} finding must name a probe`);
      } else if (!existsSync(join(dir, finding.probe))) {
        fail(`${where}: probe "${finding.probe}" does not exist`);
      }
    }

    totals.findings += 1;
    totals.bySeverity[finding.severity] = (totals.bySeverity[finding.severity] ?? 0) + 1;
    totals.byStatus[finding.status] = (totals.byStatus[finding.status] ?? 0) + 1;
    totals.byPackage[finding.package] = (totals.byPackage[finding.package] ?? 0) + 1;
  }
}

if (REPORT) {
  console.log(`audit-ledger: ${totals.audits} audit(s), ${totals.findings} finding(s)`);
  console.log('  severity:', Object.entries(totals.bySeverity).map(([k, v]) => `${k}=${v}`).join(' '));
  console.log('  status:  ', Object.entries(totals.byStatus).map(([k, v]) => `${k}=${v}`).join(' '));
  console.log('  packages:', Object.entries(totals.byPackage).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(' '));
  if (failures.length) {
    console.error(`audit-ledger: ${failures.length} problem(s)`);
    for (const message of failures) console.error(`  - ${message}`);
    process.exit(1);
  }
  process.exit(0);
}

if (failures.length) {
  console.error(`✗ audit-ledger: ${failures.length} problem(s)`);
  for (const message of failures) console.error(`  - ${message}`);
  process.exit(1);
}

console.log(`audit-ledger: ${totals.audits} audit(s), ${totals.findings} finding(s) — schema, ids, probes and fix commits are consistent.`);
