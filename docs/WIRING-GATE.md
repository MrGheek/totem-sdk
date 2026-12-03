# Wiring gate

`scripts/check-wiring.mjs` implements one rule in three shapes: **a control
that is written but never wired is not a control**. It does not test behaviour.
It answers a cheaper, earlier question — does anything in this repository call,
construct or supply the thing we just shipped?

This is the machine check for the audit class "security control written, never
wired": exported guards with no call site, durable stores exported but never
constructed, and optional dependencies (`verifier?`, `store?`, `journal?`) that
no host supplies, so the branch that would run them is never reached.

## Scope

- Inventory: `packages/*/src/**/*.ts` (`dist`, `node_modules`, tests, mocks,
  fixtures and `test-vectors` excluded).
- Call sites: all non-test `.ts`/`.mts`/`.cts` under `packages/*`, including
  package `scripts/`, so a guard wired from a build helper is still counted.
- Comments, string literals and `interface`/`type` bodies are blanked before
  matching. A name mentioned in JSDoc, a doc string or a type member is not a
  call site.
- Symbol identity is `packages/<pkg>/src/<file>.ts#<name>` (for a rule-3
  property: `…#<Container>.<property>`).

## Rules

1. **Guard** — an exported function whose name starts with `assert`,
   `require`, `enforce` or `verify` needs at least one call site in a file
   other than its own. `name(`, `obj.name(`, `obj?.name?.(`, `name<T>(` and
   `(fallback ?? name)(x)` all count.
2. **Store** — an exported `createDurable*` or `*Store` factory function or
   class needs at least one construction site outside tests. A class that
   constructs itself inside its own module (for example inside the factory that
   wraps it) counts: the rule is about construction, not module boundaries.
3. **Control** — an optional property at the top level of an `interface` or
   object `type` alias whose name ends in `verifier`, `store`, `journal`,
   `registry`, `casStore` or `signerPort` must appear as `name:` in at least
   one non-test file. If nothing supplies it, the control can never run.
   Matching is case-insensitive, so `replayStore?` and `proofVerifier?` are
   both covered.

A rule-3 hit is a *question*, not a verdict: some optional ports have a safe
default or fail closed. The review decides, and the allowlist records it.

## Running

```bash
node scripts/check-wiring.mjs --report   # full inventory (symbol → sites), exit 0
node scripts/check-wiring.mjs            # violations only, exit 1 if any
```

Exit codes: `0` pass or report, `1` unwired controls, `2` allowlist or usage
error. See also the type-contract gate below. Both modes are deterministic and
run in about two seconds.

## What this gate cannot see

The gate proves a control is **constructed**. It cannot prove the public type
surface **exposes** it: `ReplicatedManifestStore` was constructed by
`HyperbeeDistributedIndex.manifests()` while `openPearReplicatedIndex` declared
its return type as `DistributedIndex`, so an embedder following the documented
entry could not call the accessor without a cast. Every runtime test passed.

`tests/typecheck/` holds compile-time fixtures for contracts like this;
`npm run validate:types` compiles them, and CI runs it next to this gate.

`--report` prints every declared symbol with its call/construction/supply
sites, whether it is wired, allowlisted or failing, plus in-module-only call
sites. Use it to review a change or to pick the next thing to wire.

## Allowlist

`scripts/wiring-allowlist.json` holds reviewed exceptions. Every entry needs a
`symbol` and a **concrete** `reason` (at least 20 characters); a missing reason,
a duplicate or a stale entry fails the gate with exit 2. An entry is stale when
the symbol no longer exists **or** the symbol is now wired — the allowlist can
only shrink as work lands, it cannot silently cover code that has since been
fixed.

Every entry carries a `kind`:

- **`public-api`** (default) — a reviewed exception; the gate passes and the
  entry disappears from the failure list.
- **`known-gap`** — a reviewed exception that is still a defect. The default run
  passes and prints it; `node scripts/check-wiring.mjs --strict` fails on every
  known gap, which is the burn-down ratchet. Use it for "nothing wires this and
  it should be wired/deleted", never for "it is fine".

Current state: **no known gaps**. The eight that the first run reported were
closed — the host now supplies both chain-backed verifiers, the receipt verifier
is exported from `@totemsdk/omnia` as `public-api`, the three `recursive-mast`
signing hooks get real defaults from `createSigningRequestVerifier`, and the
proofgraph evidence store and hole-punch manifest store are constructed by their
consumers. `--strict` is green, so CI runs it: a new gap fails the build.

Do not allowlist to get green. The two accepted reasons are:

- **Public API.** The symbol is re-exported from a package entry and is meant
  to be called by an embedder on its own artifacts. A verifier that a host
  library exports for downstream applications is not an unwired internal
  control, but the gate still asks a human to say so.
- **Safe absence.** The optional dependency is not a silent skip: either the
  code falls back to a working default (in-memory journal, in-memory replay
  ledger), or it fails closed / refuses to proceed. Cite the line that proves
  it in the reason.

Anything else — especially a durable/storage-backed store that no host
constructs, or a check that is simply skipped when a dependency is absent — is
a **real gap** and stays failing.

Implementation detail: the allowlist is looked up by symbol; it is not a
wildcard or a per-package exemption, so a new unwired `assert*` in the same
file still fails.

## Textual limits

The gate is intentionally dependency-free and syntactic:

- A call through a renamed import (`import { verifyX as check }`) is not
  matched under the alias.
- A call reachable only through dynamic dispatch (`handlers[key](x)`,
  `Reflect.apply`) or a reflection-built constructor is not matched.
- A same-named method declared in a class in another file can be mistaken for
  a call site. Guards with generic names (`verify`) are the exposed case; the
  inventory lists the sites so the review can see them.
- Only top-level optional properties of interface/object types are scanned;
  a nested `deps: { verifier?: … }` is not descended into.

These limits make the gate cheap and stable. A pass means "something textual
wires this", not "the control is proven reachable at runtime".

## Current state (2026-12-02)

Default mode exits **1**: 30 real gaps, 132 reviewed exceptions.

| Shape | Count | Where |
|---|---|---|
| Durable / storage-backed stores never constructed | 23 | `act-core` (5 durable factories), `agent-policy` (`SqliteRunStateStore`), `edge-adapters` (`createSQLiteCommerceStore`), `edge-lorawan` / `edge-mqtt` (storage replay stores, durable queue), `liquidity-bond`, `omnia-host` (`SqliteAuditStore`), `omnia-pool`, `omnia-relay`, `omnia`, `proofgraph` (2), `provider-bond`, `replication-holepunch`, `statechain`, `storage` (`createSqliteRagDocumentStore`), `vtxo` |
| Guards with no call site at all | 2 | `omnia/src/htlc.ts#verifyHtlcFulfillmentReceipt` (not in the package barrel), `recursive-mast/src/proof-chain.ts#verifyProofChain` (barrel re-exports kissvm's same-named function, so this module's is dead) |
| Optional deps that silently disable a check | 5 | `omnia-host` `HostApiContext.vtxoClaimVerifier` / `allocationRecoveryVerifier` (no composition root supplies them, so the RPC methods always throw), `recursive-mast` `branchVerifier` / `transactionDigestVerifier` / `replayStore` (the check simply disappears from `valid` when absent) |

The remaining unwired guards are the packages' published verification surface
(`@totemsdk/proof`, `@totemsdk/vtxo`, `@totemsdk/liquidity-bond`, …). Each is
allowlisted with its export entry, and the README where one documents it.

## Wiring it into CI

The release/verification wiring is deliberately left to the owner of
`package.json` and `.github/workflows`:

```bash
node scripts/check-wiring.mjs
```

Until the 30 findings above are fixed or reviewed, that step fails. That is the
intended signal: the gate is not a formality to be baselined away. Shrink the
allowlist as symbols get wired; never grow it to hide a new unwired control.
