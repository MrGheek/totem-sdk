#!/usr/bin/env node
/**
 * Wiring gate — "a control that is written but never wired is not a control".
 *
 * The failure shape this gate targets is not a wrong check but an absent one:
 * an exported guard nobody calls, a durable store nobody constructs, or an
 * optional dependency (`verifier?`, `store?`, `journal?`) the host never
 * supplies, so the security branch silently never runs.
 *
 * Scope: `packages/*\/src/**\/*.ts` (dist, node_modules and tests excluded).
 * Call sites are counted textually across non-test TypeScript in `packages/*`,
 * so `name(`, `obj.name(` and `obj?.name?.(` all count. Comments, string
 * literals and interface/type members are ignored: a name mentioned in JSDoc
 * or declared as a type member is not a call site.
 *
 * Rules
 *   1. guard   — an exported `assert*` / `require*` / `enforce*` / `verify*`
 *                function needs a call site in a file other than its own.
 *   2. store   — an exported `createDurable*` / `*Store` factory or class needs
 *                a construction site outside tests.
 *   3. control — an optional property ending in verifier / store / journal /
 *                registry / casStore / signerPort must appear as `name:` in at
 *                least one non-test file; otherwise nothing can ever supply it.
 *
 * Usage
 *   node scripts/check-wiring.mjs            # report violations, exit 1 on any
 *   node scripts/check-wiring.mjs --report   # full inventory, exit 0
 *
 * Exceptions live in `scripts/wiring-allowlist.json`. Every entry needs a
 * `reason`, and a stale entry (symbol gone, or now wired) fails the gate.
 *
 * Exit codes: 0 pass, 1 violations, 2 usage/config error.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWLIST_PATH = join(ROOT, 'scripts', 'wiring-allowlist.json');

const args = process.argv.slice(2);
const reportOnly = args.includes('--report');
const strictOnly = args.includes('--strict');
const unknownArgs = args.filter((a) => a !== '--report' && a !== '--strict');
if (unknownArgs.length) {
  process.stderr.write(`wiring-gate: unknown argument(s): ${unknownArgs.join(' ')}\n`);
  process.exit(2);
}

// ── file selection ───────────────────────────────────────────────────────────
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'coverage', '.turbo', '.git', 'target', 'rust',
]);
const TEST_DIR_RE = /(^|\/)(?:test|tests|__tests__|__mocks__|test-vectors|fixtures|e2e)\//;
const TEST_FILE_RE = /\.(?:test|spec|e2e|mock)\.[cm]?[jt]sx?$/;

const toPosix = (p) => p.split(sep).join('/');
const relOf = (abs) => toPosix(relative(ROOT, abs));

function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(abs, out);
    } else if (entry.isFile() && /\.(?:ts|mts|cts)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(abs);
    }
  }
  return out;
}

const packagesDir = join(ROOT, 'packages');
const packageDirs = readdirSync(packagesDir, { withFileTypes: true })
  .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
  .map((e) => join(packagesDir, e.name))
  .sort();

const isTestPath = (rel) => TEST_DIR_RE.test(rel) || TEST_FILE_RE.test(rel);

/** Inventory scope: packages/*\/src. Corpus scope: everything non-test in packages/*. */
const inventoryFiles = [];
const corpusFiles = [];
for (const pkg of packageDirs) {
  const src = join(pkg, 'src');
  if (existsSync(src)) {
    for (const abs of walk(src)) {
      const rel = relOf(abs);
      if (!isTestPath(rel)) inventoryFiles.push(abs);
    }
  }
  for (const abs of walk(pkg)) {
    const rel = relOf(abs);
    if (!isTestPath(rel)) corpusFiles.push(abs);
  }
}

// ── source sanitation (keeps offsets/line numbers stable) ────────────────────
/**
 * Blank comments and string/template literals so that a name mentioned in
 * documentation or an error message is not mistaken for a call site. Newlines
 * and character offsets are preserved.
 */
function sanitize(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && text[i] !== '\n') { out += ' '; i += 1; }
      continue;
    }
    if (c === '/' && d === '*') {
      out += '  ';
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) {
        out += text[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < n) { out += '  '; i += 2; }
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      out += ' ';
      i += 1;
      while (i < n) {
        const ch = text[i];
        if (ch === '\\') {
          out += text[i + 1] === '\n' ? ' \n' : '  ';
          i += 2;
          continue;
        }
        if (ch === quote) { out += ' '; i += 1; break; }
        out += ch === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/** Blank the body of `interface X {…}` and `type X = {…}` declarations. */
function blankTypeBodies(text) {
  const chars = text.split('');
  const blank = (from, to) => {
    for (let i = from; i < to; i += 1) if (chars[i] !== '\n') chars[i] = ' ';
  };
  const bodies = [
    /\binterface\s+[A-Za-z_$][\w$]*[^{};\n]*\{/g,
    /\btype\s+([A-Za-z_$][\w$]*)\s*=\s*(?:[^;{}\n]*&\s*)?\{/g,
  ];
  for (const re of bodies) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const braceIndex = m.index + m[0].length - 1;
      if (m[0].includes('=>')) continue;
      let depth = 0;
      let end = -1;
      for (let i = braceIndex; i < text.length; i += 1) {
        if (text[i] === '{') depth += 1;
        else if (text[i] === '}') {
          depth -= 1;
          if (depth === 0) { end = i; break; }
        }
      }
      if (end > braceIndex) blank(braceIndex + 1, end);
    }
  }
  return chars.join('');
}

const textCache = new Map();
function sourceOf(abs) {
  if (!textCache.has(abs)) {
    const raw = readFileSync(abs, 'utf8');
    textCache.set(abs, {
      text: sanitize(raw),
      code: blankTypeBodies(sanitize(raw)),
    });
  }
  return textCache.get(abs);
}

const lineStarts = (text) => {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') starts.push(i + 1);
  return starts;
};
const lineOf = (starts, index) => {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
};

// ── corpus index: identifier → call sites ────────────────────────────────────
// Direct calls (`name(`, `obj.name(`, `obj?.name?.(`, `name<T>(`) and calls
// through a parenthesised reference (`(fallback ?? name)(x)`).
const CALL_RES = [
  /([A-Za-z_$][\w$]*)\s*(?:\?\.\s*)?(?:<[^<>{};\n()]*>)?\s*\(/g,
  /([A-Za-z_$][\w$]*)\s*\)\s*\(/g,
];
const DECLARATION_PREFIX_RE = /\b(?:function|class|interface|type|enum|namespace|abstract)\s+$/;

const callSites = new Map(); // name → [{ file, line }]
const callSiteKeys = new Map(); // name → Set<`file:line`>
for (const abs of corpusFiles) {
  const rel = relOf(abs);
  const code = sourceOf(abs).code;
  const starts = lineStarts(code);
  for (const re of CALL_RES) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(code)) !== null) {
      const name = match[1];
      const before = code.slice(Math.max(0, match.index - 40), match.index);
      if (DECLARATION_PREFIX_RE.test(before)) continue;
      const line = lineOf(starts, match.index);
      const key = `${rel}:${line}`;
      if (!callSiteKeys.has(name)) { callSiteKeys.set(name, new Set()); callSites.set(name, []); }
      const keys = callSiteKeys.get(name);
      if (keys.has(key)) continue;
      keys.add(key);
      callSites.get(name).push({ file: rel, line });
    }
  }
}

// ── inventory ────────────────────────────────────────────────────────────────
const EXPORT_FN_RE = /export\s+(?:declare\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g;
const EXPORT_CONST_FN_RE = /export\s+const\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=;\n]+)?=>|[A-Za-z_$][\w$]*\s*=>)/g;
const EXPORT_CLASS_RE = /export\s+(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/g;

const isGuardName = (name) => /^(?:assert|require|enforce|verify)/i.test(name);
const isStoreFactoryName = (name) => /^createDurable/.test(name) || /Store$/.test(name);

/** @type {{kind:'guard'|'store', symbol:string, name:string, file:string, line:number, sites:{file:string,line:number}[]}[]} */
const symbols = [];
const seenSymbols = new Set();
for (const abs of inventoryFiles) {
  const file = relOf(abs);
  const text = sourceOf(abs).text;
  const starts = lineStarts(text);

  const add = (kind, name, index) => {
    const symbol = `${file}#${name}`;
    if (seenSymbols.has(symbol)) return;
    seenSymbols.add(symbol);
    const all = callSites.get(name) ?? [];
    // A guard used only by its own module is not wired into any boundary; a
    // store constructed by its own module (e.g. inside its factory) is.
    const sites = kind === 'store' ? all : all.filter((site) => site.file !== file);
    const localSites = kind === 'store' ? [] : all.filter((site) => site.file === file);
    symbols.push({ kind, symbol, name, file, line: lineOf(starts, index), sites, localSites });
  };

  for (const re of [EXPORT_FN_RE, EXPORT_CONST_FN_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (isGuardName(m[1])) add('guard', m[1], m.index);
    }
  }
  EXPORT_CLASS_RE.lastIndex = 0;
  let m;
  while ((m = EXPORT_CLASS_RE.exec(text)) !== null) {
    if (/^abstract\b/.test(text.slice(m.index, m.index + 40))) continue;
    if (isStoreFactoryName(m[1])) add('store', m[1], m.index);
  }
  for (const re of [EXPORT_FN_RE, EXPORT_CONST_FN_RE]) {
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) {
      if (isStoreFactoryName(m[1])) add('store', m[1], m.index);
    }
  }
}

// ── rule 3: optional security controls ───────────────────────────────────────
const CONTROL_SUFFIX_RE = /(?:verifier|store|journal|registry|casstore|signerport)$/i;
const CONTAINER_RES = [
  /\binterface\s+([A-Za-z_$][\w$]*)[^{};\n]*\{/g,
  /\btype\s+([A-Za-z_$][\w$]*)\s*=\s*(?:[^;{}\n]*&\s*)?\{/g,
];

/** @type {{kind:'control', symbol:string, name:string, container:string, file:string, line:number, supplied:{file:string,line:number}[]}[]} */
const controls = [];
const seenControls = new Set();
for (const abs of inventoryFiles) {
  const file = relOf(abs);
  const text = sourceOf(abs).text;
  const starts = lineStarts(text);
  for (const re of CONTAINER_RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[0].includes('=>')) continue;
      const container = m[1];
      const braceIndex = m.index + m[0].length - 1;
      let depth = 0;
      let end = -1;
      for (let i = braceIndex; i < text.length; i += 1) {
        if (text[i] === '{') depth += 1;
        else if (text[i] === '}') {
          depth -= 1;
          if (depth === 0) { end = i; break; }
        }
      }
      if (end < 0) continue;
      const bodyStart = braceIndex + 1;
      const body = text.slice(bodyStart, end);
      let offset = bodyStart;
      let inner = 0;
      for (const line of body.split('\n')) {
        const startDepth = inner;
        inner += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
        if (startDepth === 0) {
          const prop = /^\s*(?:readonly\s+)?([A-Za-z_$][\w$]*)\?\s*:/.exec(line);
          if (prop && CONTROL_SUFFIX_RE.test(prop[1])) {
            const name = prop[1];
            const symbol = `${file}#${container}.${name}`;
            if (!seenControls.has(symbol)) {
              seenControls.add(symbol);
              controls.push({ kind: 'control', symbol, name, container, file, line: lineOf(starts, offset), supplied: [] });
            }
          }
        }
        offset += line.length + 1;
      }
    }
  }
}

/** Single pass over the corpus: `name:` supply sites, `name → [{file,line}]`. */
const supplyIndex = new Map();
const SUPPLY_RE = /(?<![\w$])([A-Za-z_$][\w$]*):/g;
for (const abs of corpusFiles) {
  const rel = relOf(abs);
  const code = sourceOf(abs).code;
  const starts = lineStarts(code);
  SUPPLY_RE.lastIndex = 0;
  let m;
  while ((m = SUPPLY_RE.exec(code)) !== null) {
    if (!supplyIndex.has(m[1])) supplyIndex.set(m[1], []);
    supplyIndex.get(m[1]).push({ file: rel, line: lineOf(starts, m.index) });
  }
}
// A supply site counts when it is in the declaring package, or the supplying
// file imports that package. A bare `name:` match across the monorepo made an
// unrelated option (e.g. `replayStore` elsewhere) look like a wiring site;
// requiring the container type name in the supplying file would wrongly reject
// a host that passes the option into a constructor.
const packageNameCache = new Map();
function packageNameOf(dir) {
  if (packageNameCache.has(dir)) return packageNameCache.get(dir);
  let name = `@totemsdk/${dir}`;
  try {
    name = JSON.parse(readFileSync(join(ROOT, 'packages', dir, 'package.json'), 'utf8')).name ?? name;
  } catch { /* keep the convention */ }
  packageNameCache.set(dir, name);
  return name;
}
const rawTextCache = new Map();
function rawTextOf(abs) {
  if (!rawTextCache.has(abs)) rawTextCache.set(abs, readFileSync(abs, 'utf8'));
  return rawTextCache.get(abs);
}
for (const control of controls) {
  const pkg = control.file.split('/')[1];
  const declaringName = packageNameOf(pkg);
  control.supplied = (supplyIndex.get(control.name) ?? []).filter((site) => {
    if (site.file.split('/')[1] === pkg) return true;
    try {
      // Raw text: `sourceOf` blanks string literals, which would erase the
      // import path we are matching.
      const code = rawTextOf(join(ROOT, site.file));
      return new RegExp(`from ['"]${declaringName}['"]`).test(code);
    } catch {
      return false;
    }
  });
}

// ── allowlist ────────────────────────────────────────────────────────────────
let allowlist = [];
let allowlistError = null;
if (existsSync(ALLOWLIST_PATH)) {
  try {
    const parsed = JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8'));
    if (parsed && Array.isArray(parsed.entries)) allowlist = parsed.entries;
    else allowlistError = 'expected an object with an "entries" array';
  } catch (error) {
    allowlistError = `cannot parse: ${error.message}`;
  }
}
if (allowlistError) {
  process.stderr.write(`wiring-gate: ${relOf(ALLOWLIST_PATH)} ${allowlistError}\n`);
  process.exit(2);
}

const allowlistErrors = [];
const allowlistBySymbol = new Map();
allowlist.forEach((entry, index) => {
  const where = `entry ${index}`;
  if (!entry || typeof entry !== 'object') { allowlistErrors.push(`${where}: not an object`); return; }
  if (typeof entry.symbol !== 'string' || !entry.symbol) { allowlistErrors.push(`${where}: missing "symbol"`); return; }
  if (typeof entry.reason !== 'string' || entry.reason.trim().length < 20) {
    allowlistErrors.push(`${entry.symbol}: needs a "reason" (at least 20 characters) explaining why it is unwired`);
    return;
  }
  if (entry.kind !== undefined && entry.kind !== 'public-api' && entry.kind !== 'known-gap') {
    allowlistErrors.push(`${entry.symbol}: "kind" must be "public-api" or "known-gap"`);
    return;
  }
  if (allowlistBySymbol.has(entry.symbol)) { allowlistErrors.push(`${entry.symbol}: duplicate entry`); return; }
  allowlistBySymbol.set(entry.symbol, entry);
});

// ── evaluate ─────────────────────────────────────────────────────────────────
const bySymbol = new Map();
for (const item of [...symbols, ...controls]) bySymbol.set(item.symbol, item);

const inventory = [...symbols, ...controls]
  .map((item) => ({ ...item, wired: (item.kind === 'control' ? item.supplied : item.sites).length > 0 }))
  .sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));

for (const entry of allowlistBySymbol.values()) {
  const found = bySymbol.get(entry.symbol);
  if (!found) allowlistErrors.push(`${entry.symbol}: stale — symbol no longer exists`);
  else if ((found.kind === 'control' ? found.supplied : found.sites).length > 0) {
    allowlistErrors.push(`${entry.symbol}: stale — symbol now has a wiring site`);
  }
}

const violations = [];
const allowlisted = [];
const knownGaps = [];
for (const item of inventory) {
  if (item.wired) continue;
  const entry = allowlistBySymbol.get(item.symbol);
  if (!entry) { violations.push(item); continue; }
  if (entry.kind === 'known-gap') {
    knownGaps.push(item);
    // --strict is the burn-down ratchet: a reviewed gap still fails the build.
    if (strictOnly) violations.push(item);
  } else {
    allowlisted.push(item);
  }
}

// ── output ───────────────────────────────────────────────────────────────────
const KIND_LABEL = { guard: 'guard', store: 'store', control: 'control' };
const packageCount = new Set(inventoryFiles.map((f) => relOf(f).split('/')[1])).size;

function describe(item) {
  if (item.kind === 'control') {
    return `${item.symbol}  — optional ${item.container}.${item.name}; nothing supplies \`${item.name}:\``;
  }
  const what = item.kind === 'guard' ? 'call site' : 'construction site';
  return `${item.symbol}  — no ${what} outside its own file`;
}

if (reportOnly) {
  console.log(`wiring-gate inventory — ${inventoryFiles.length} files, ${packageCount} packages`);
  console.log('');
  for (const kind of ['guard', 'store', 'control']) {
    const items = inventory.filter((i) => i.kind === kind);
    const unwired = items.filter((i) => !i.wired);
    console.log(`${kind}s: ${items.length} declared, ${unwired.length} unwired`);
    for (const item of items) {
      const sites = item.kind === 'control' ? item.supplied : item.sites;
      const label = item.wired ? 'ok   ' : allowlistBySymbol.has(item.symbol) ? 'allow' : 'FAIL ';
      const local = item.kind !== 'control' && item.localSites?.length
        ? `  (in-file: ${item.localSites.length})`
        : '';
      const suffix = item.kind === 'control' ? '' : `  → ${sites.length} site(s)${local}`;
      console.log(`  ${label} ${item.symbol}${suffix}`);
      for (const site of sites.slice(0, 6)) console.log(`          ${site.file}:${site.line}`);
      if (sites.length > 6) console.log(`          … ${sites.length - 6} more`);
      for (const site of item.localSites ?? []) console.log(`          in-file ${site.file}:${site.line}`);
    }
    console.log('');
  }
  for (const item of allowlisted) console.log(`allowlisted: ${item.symbol}`);
  if (allowlistErrors.length) {
    console.error('wiring-gate: allowlist problems');
    for (const error of allowlistErrors) console.error(`  ${error}`);
    process.exit(2);
  }
  process.exit(0);
}

if (allowlistErrors.length) {
  console.error('wiring-gate: allowlist problems (fix scripts/wiring-allowlist.json)');
  for (const error of allowlistErrors) console.error(`  ${error}`);
  process.exit(2);
}

if (knownGaps.length > 0) {
  console.log(`wiring-gate: ${knownGaps.length} reviewed known gap(s) (fail with --strict)`);
  for (const item of knownGaps) console.log(`  gap  ${item.symbol}`);
}

if (violations.length) {
  console.error(`wiring-gate: ${violations.length} unwired control(s)`);
  for (const item of violations) console.error(`  ${KIND_LABEL[item.kind].padEnd(7)} ${describe(item)}`);
  console.error('');
  console.error('A guard, store or optional dependency that nothing wires cannot protect anything.');
  console.error('Either wire it, delete it, or add a scripts/wiring-allowlist.json entry with a reason.');
  process.exit(1);
}

console.log(
  `wiring-gate: ok — ${inventory.length} symbols wired`
  + (allowlisted.length ? `, ${allowlisted.length} allowlisted` : ''),
);
process.exit(0);
