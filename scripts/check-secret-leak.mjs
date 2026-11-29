#!/usr/bin/env node
/**
 * Secret-term leak gate.
 *
 * Scans the repository (tracked + untracked non-ignored files) for configured
 * forbidden terms and fails if any are found. Used to keep confidential
 * programmes (network/chains under private development, unreleased primitives,
 * internal programme names) out of the public repository before launch.
 *
 * The term list is deliberately NOT committed — a committed list would itself
 * become a source of the terms in the repo. Terms are supplied at runtime via:
 *
 *   1. --terms-file <path>        JSON array of strings, or newline-separated
 *   2. --term <substring>         repeatable, appended to the list
 *   3. env LEAK_SCAN_TERMS        JSON array or newline-separated (CI secret)
 *   4. scripts/secret-terms.local.json   local default (gitignored)
 *
 * Matching is case-insensitive substring. Every term must be a plain string;
 * no regex. Keep terms unambiguous to avoid false positives.
 *
 * Usage:
 *   node scripts/check-secret-leak.mjs              # scan with configured terms
 *   node scripts/check-secret-leak.mjs --list       # print the active term list
 *   node scripts/check-secret-leak.mjs --allow-empty # permit zero terms (harness test)
 *
 * Exit codes: 0 clean, 1 forbidden term(s) found, 2 misconfigured.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_FILE_BYTES = 2 * 1024 * 1024; // skip large artifacts
const DEFAULT_LOCAL = join(ROOT, 'scripts', 'secret-terms.local.json');

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const hasFlag = (name) => args.includes(name);

function parseTerms(raw) {
  if (raw === undefined || raw === null) return [];
  const text = String(raw).trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error('JSON term list must be an array of strings');
    return parsed.map((t) => String(t).trim()).filter(Boolean);
  }
  return text.split(/\r?\n/).map((t) => t.trim()).filter((t) => t && !t.startsWith('#'));
}

function collectTerms() {
  const terms = [];
  const file = flag('--terms-file');
  if (file) {
    const p = resolve(file);
    if (!existsSync(p)) throw new Error(`--terms-file not found: ${p}`);
    terms.push(...parseTerms(readFileSync(p, 'utf8')));
  }
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--term') terms.push(args[i + 1] ?? '');
  }
  if (process.env.LEAK_SCAN_TERMS) terms.push(...parseTerms(process.env.LEAK_SCAN_TERMS));
  if (terms.length === 0 && existsSync(DEFAULT_LOCAL)) {
    terms.push(...parseTerms(readFileSync(DEFAULT_LOCAL, 'utf8')));
  }
  // de-dupe, preserve order, keep lowercased keys for matching
  const seen = new Set();
  return terms.filter((t) => {
    const key = t.toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

if (hasFlag('--list')) {
  try {
    const terms = collectTerms();
    console.log(terms.length ? terms.join('\n') : '(no terms configured)');
    process.exit(0);
  } catch (e) {
    console.error(`check-secret-leak: ${e.message}`);
    process.exit(2);
  }
}

const allowEmpty = hasFlag('--allow-empty');
let terms;
try {
  terms = collectTerms();
} catch (e) {
  console.error(`check-secret-leak: ${e.message}`);
  process.exit(2);
}
if (terms.length === 0) {
  if (allowEmpty) {
    console.log('check-secret-leak: no terms configured (--allow-empty) — gate inactive');
    process.exit(0);
  }
  console.error(
    'check-secret-leak: no terms configured.\n'
    + 'Set LEAK_SCAN_TERMS (CI secret), pass --terms-file/--term, or create '
    + 'scripts/secret-terms.local.json (gitignored).',
  );
  process.exit(2);
}

let files;
try {
  files = execFileSync(
    'git', ['ls-files', '--cached', '--others', '--exclude-standard'],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  ).split('\n').map((l) => l.trim()).filter(Boolean);
} catch (e) {
  console.error(`check-secret-leak: git ls-files failed: ${String(e.stderr ?? e.message).split('\n')[0]}`);
  process.exit(2);
}

const lowered = terms.map((t) => t.toLowerCase());
const hits = [];

for (const rel of files) {
  const abs = join(ROOT, rel);
  let buf;
  try {
    buf = readFileSync(abs);
  } catch {
    continue; // symlink, vanished, etc.
  }
  if (buf.length > MAX_FILE_BYTES) continue;
  if (buf.includes(0)) continue; // binary
  const text = buf.toString('utf8').toLowerCase();
  for (const term of lowered) {
    if (text.includes(term)) {
      // locate the first line containing the term for a useful report
      let lineNo = 0;
      for (const line of text.split('\n')) {
        lineNo++;
        if (line.includes(term)) {
          hits.push(`${rel}:${lineNo}  [${term}]  ${line.trim().slice(0, 120)}`);
          break;
        }
      }
    }
  }
}

if (hits.length) {
  console.error(`check-secret-leak: ${hits.length} forbidden-term hit(s) across ${terms.length} configured term(s):\n`);
  for (const h of hits) console.error(`  ${h}`);
  process.exit(1);
}

console.log(`check-secret-leak: clean — no forbidden terms across ${files.length} files (${terms.length} terms).`);
process.exit(0);
