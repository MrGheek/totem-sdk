#!/usr/bin/env node
/**
 * Audit-ledger gate.
 *
 * Every audit lives in `docs/audits/<date-scoped-name>/` and publishes a
 * machine-readable `findings.json`. This gate is the check that keeps those
 * files honest, so a release gate can read them without trusting prose:
 *
 *   1. structure    — schemaVersion, audit slug, audited commit, findings[];
 *   2. identity     — ids are unique inside an audit and across all audits;
 *   3. vocabulary   — severity and status are from the fixed sets;
 *   4. ownership    — every finding names a package;
 *   5. closure      — a `fixed` finding carries a commit-looking sha;
 *   6. reproduction — an `open`/`claimed` high or critical finding carries a
 *                     `probe` path that exists next to its findings.json.
 *
 * Rule 6 mirrors the audit convention: a high/critical finding that is still
 * open must be reproducible, otherwise it is a rumour, not a finding.
 *
 * Usage:
 *   node scripts/audit-ledger.mjs --report   # counts by severity/status/package
 *   node scripts/audit-ledger.mjs            # validate; exit 1 on violations
 *
 * Exit codes: 0 pass, 1 violations, 2 usage/data error.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const AUDITS_DIR = join(ROOT, 'docs', 'audits');

const SEVERITIES = ['critical', 'high', 'medium', 'low'];
const STATUSES = ['fixed', 'open', 'claimed', 'already-fixed'];
const REPRODUCIBLE = new Set(['high', 'critical']);
const COMMIT = /^[0-9a-f]{7,40}$/i;

const args = process.argv.slice(2);
const report = args.includes('--report');
const unknown = args.filter((a) => a !== '--report');
if (unknown.length) {
  process.stderr.write(`audit-ledger: unknown argument(s): ${unknown.join(' ')}\n`);
  process.exit(2);
}

if (!existsSync(AUDITS_DIR) || !statSync(AUDITS_DIR).isDirectory()) {
  process.stderr.write(`audit-ledger: ${AUDITS_DIR} does not exist\n`);
  process.exit(2);
}

const violations = [];
const globalIds = new Map();
const audits = [];

function fail(file, message) {
  violations.push(`${file}: ${message}`);
}

const entries = readdirSync(AUDITS_DIR, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

for (const name of entries) {
  const dir = join(AUDITS_DIR, name);
  const file = join(dir, 'findings.json');
  if (!existsSync(file)) continue;

  let doc;
  try {
    doc = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    fail(file, `not valid JSON (${error.message})`);
    continue;
  }

  const rel = `docs/audits/${name}/findings.json`;
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    fail(rel, 'top level must be an object');
    continue;
  }
  if (doc.schemaVersion !== 1) fail(rel, 'schemaVersion must be 1');
  if (typeof doc.audit !== 'string' || doc.audit.length === 0) fail(rel, 'audit must be a non-empty string');
  if (typeof doc.commit !== 'string' || !COMMIT.test(doc.commit)) {
    fail(rel, 'commit must be the audited commit sha');
  }
  if (!Array.isArray(doc.findings) || doc.findings.length === 0) {
    fail(rel, 'findings must be a non-empty array');
    continue;
  }

  const localIds = new Set();
  const bySeverity = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  const byPackage = new Map();

  doc.findings.forEach((finding, index) => {
    const where = `${rel} findings[${index}]`;
    if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
      fail(where, 'must be an object');
      return;
    }

    const id = finding.id;
    if (typeof id !== 'string' || id.length === 0) {
      fail(where, 'id must be a non-empty string');
    } else {
      if (localIds.has(id)) fail(where, `duplicate id "${id}" in this audit`);
      localIds.add(id);
      const previous = globalIds.get(id);
      if (previous) fail(where, `id "${id}" is already used by ${previous}`);
      else globalIds.set(id, rel);
    }

    const severity = finding.severity;
    if (!SEVERITIES.includes(severity)) {
      fail(where, `severity ${JSON.stringify(severity)} is not one of ${SEVERITIES.join(', ')}`);
    } else {
      bySeverity[severity] += 1;
    }

    const status = finding.status;
    if (!STATUSES.includes(status)) {
      fail(where, `status ${JSON.stringify(status)} is not one of ${STATUSES.join(', ')}`);
    } else {
      byStatus[status] += 1;
    }

    if (typeof finding.package !== 'string' || finding.package.trim().length === 0) {
      fail(where, 'package must be a non-empty string');
    } else {
      byPackage.set(finding.package, (byPackage.get(finding.package) ?? 0) + 1);
    }

    if (typeof finding.title !== 'string' || finding.title.trim().length === 0) {
      fail(where, 'title must be a non-empty string');
    }

    if (status === 'fixed') {
      if (typeof finding.commit !== 'string' || !COMMIT.test(finding.commit)) {
        fail(where, 'fixed requires a commit-looking sha (7-40 hex characters)');
      }
    }

    if ((status === 'open' || status === 'claimed') && REPRODUCIBLE.has(severity)) {
      if (typeof finding.probe !== 'string' || finding.probe.length === 0) {
        fail(where, `${status} ${severity} finding requires a probe path`);
      } else {
        const probe = resolve(dir, finding.probe);
        if (!probe.startsWith(dir)) {
          fail(where, `probe "${finding.probe}" escapes the audit directory`);
        } else if (!existsSync(probe) || !statSync(probe).isFile()) {
          fail(where, `probe "${finding.probe}" does not exist`);
        }
      }
    }
  });

  audits.push({ name, rel, doc, bySeverity, byStatus, byPackage });
}

if (audits.length === 0) {
  process.stderr.write('audit-ledger: no docs/audits/*/findings.json found\n');
  process.exit(2);
}

if (report) {
  const totalSeverity = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
  const totalStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  const totalPackage = new Map();

  for (const audit of audits) {
    console.log(`\n${audit.doc.audit} (${audit.doc.findings.length} findings, audited ${audit.doc.commit.slice(0, 8)})`);
    console.log(`  severity  ${SEVERITIES.map((s) => `${s} ${audit.bySeverity[s]}`).join('  ')}`);
    console.log(`  status    ${STATUSES.map((s) => `${s} ${audit.byStatus[s]}`).join('  ')}`);
    const packages = [...audit.byPackage.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    for (const [pkg, count] of packages) {
      console.log(`  package   ${String(count).padStart(3)}  ${pkg}`);
    }
    for (const s of SEVERITIES) totalSeverity[s] += audit.bySeverity[s];
    for (const s of STATUSES) totalStatus[s] += audit.byStatus[s];
    for (const [pkg, count] of audit.byPackage) totalPackage.set(pkg, (totalPackage.get(pkg) ?? 0) + count);
  }

  if (audits.length > 1) {
    console.log('\nall audits');
    console.log(`  severity  ${SEVERITIES.map((s) => `${s} ${totalSeverity[s]}`).join('  ')}`);
    console.log(`  status    ${STATUSES.map((s) => `${s} ${totalStatus[s]}`).join('  ')}`);
    for (const [pkg, count] of [...totalPackage.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
      console.log(`  package   ${String(count).padStart(3)}  ${pkg}`);
    }
  }
}

if (violations.length) {
  console.error(`\naudit-ledger: ${violations.length} violation(s)`);
  for (const violation of violations) console.error(`  ${violation}`);
  process.exit(1);
}

if (!report) console.log(`audit-ledger: ${audits.length} audit(s) valid`);
