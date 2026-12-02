# Omnia audit round 2 — 2026-12

Adversarial audit of the Omnia family (channels, host, splice, factory, pool,
LSP, router/relay, settlement, witness/programmes) after the 89-finding
`OMN-128..216` remediation.

## Scope

- **Audited commit:** `da23185026f3f17f058b246e71956abcbd838db2`
  (branch `fix/omnia-audit-4`).
- **Audited packages:** `@totemsdk/omnia`, `@totemsdk/omnia-host`,
  `@totemsdk/omnia-splice`, `@totemsdk/omnia-factory`, `@totemsdk/omnia-pool`,
  `@totemsdk/omnia-lsp`, `@totemsdk/omnia-lsp-provider`, `@totemsdk/omnia-router`,
  `@totemsdk/omnia-relay`, `@totemsdk/liquidity-bond`, `@totemsdk/core`.
- **Out of scope:** the 89 findings fixed in the previous remediation, except
  where the round-2 auditor could show the fix itself did not hold, covered only
  the happy path, or introduced a regression.

## Method

The audit ran as **twelve package-scoped auditor teams in parallel**, each
read-only against the audited commit: LSP, splice, pool, router/relay, host,
factory, signing/programmes, channel/HTLC, concurrency/durability,
settlement/custody, witness/scripts, plus a duplicate LSP pass that independently
corroborated two LSP findings and added three.

Every finding had to carry a concrete attack or failure sequence, the exact
`path:line` evidence, current vs required behaviour, and a verification command.
A finding only entered the ledger after the lead re-ran its probe
(`repro`), or was marked `claimed` when it was code-confirmed but not re-run.

Remediation used **red-before-green**:

1. write a regression test that fails against the audited behaviour;
2. apply the fix;
3. temporarily revert the fix, confirm the test goes red, then restore the
   source byte-identically (the harness is
   [`probes/verify_red.py`](probes/verify_red.py));
4. confirm green and the package typecheck.

The durable lesson is captured separately in
[`docs/audit/INVARIANTS.md`](../../audit/INVARIANTS.md): a fix that does not name
an invariant test regresses. `R2-SET-2` was a regression of `OMN-166`; `R2-WIT-1`
a regression of `OMN-164`.

## Result

| Severity | Count |
|---|---:|
| critical | 3 |
| high | 29 |
| medium | 50 |
| low | 33 |
| **total** | **115** |

| Status | Count |
|---|---:|
| `fixed` | 113 |
| `already-fixed` | 2 |
| `open` | 0 |
| `claimed` | 0 |

> The audit summary quoted 3 critical / 30 high / 52 medium / 33 low (118). The
> 115 ledger rows carry 3 / 29 / 50 / 33. The row-level values are what
> `findings.json` records and what `scripts/audit-ledger.mjs --report` prints.
> Nothing was added, dropped or re-graded to make the totals match.

Remediation landed on `main` in the train `a71af03..35da87e` (plus the port
registration `8a592d0`), with `R2-SET-2` closed earlier by the exit-path lineage
commit `c13ec8e`. The two `already-fixed` rows were already closed when their
batch reached them and were proven with tests rather than re-fixed:

- `R2-SIGN-11` — the registry anchor already used port 145, not the shared 140;
  `c90b11a` records the allocation and the proof test.
- `R2-SET-7` — already closed by the `R2-WIT-2` funding-witness re-derivation;
  `2cb6926` adds the two proof tests.

## The rule

**A fix names its ledger ID.** Every remediation commit subject or changelog
entry cites the `R2-*` row(s) it closes, and the regression test name carries the
same ID. When a fix covers several rows with one mechanism it names all of them
(for example `R2-SIGN-4` / `R2-CH-4` / `R2-SPL-6`). A change that closes an
audited finding without a ledger ID is not considered closed, and the next audit
may re-report it.

## Follow-up pass (2026-12-02) — the gates' first findings

The audit infrastructure built after the remediation immediately found sixteen
properties that nothing would notice breaking. All sixteen are now closed; both
gates run `--strict` in CI and the publish workflow.

**Eight invariant gaps** (`docs/audit/INVARIANTS.md`):

| Row | What was missing | Now proven by |
|---|---|---|
| AUTH-9 | Only the deny branch of splice acceptance was tested | Acceptance requires an explicit `true`; a no-op callback no longer consents |
| CONC-8 | No test drove two concurrent VC finals through different record keys | One final applies at `sequence+1`, the other is refused, allocations conserved |
| CONC-9 | The splice mutex was keyed per splice id, not per channel | One acceptance per channel; second concurrent proposal refused |
| CONC-10 | Relay-client rollback after an ACK timeout was untested | Signed sequence preserved, a different payload signs at the next sequence |
| EVIDENCE-7 | `FACTORY_CLOSE_FINALIZED` omitted the settlement transaction | Payload carries the transaction the acceptor co-signed |
| EVIDENCE-8 | The fulfilment preimage was not proven on the wire | Receiver co-signs the terminal state only with the preimage |
| EVIDENCE-9 | The receiver read timeout height from static config | The host supplies a live tip; the same host refuses, then accepts, as the chain moves |
| PORT-1 / PORT-3 | Band and shared-base rules lived only in scripts | Builders refuse overflow; factory and pool pin the same 128 base |

**Eight wiring gaps** (`scripts/wiring-allowlist.json` now has no `known-gap`
entries): the host supplies chain-backed `allocationRecoveryVerifier` and
`vtxoClaimVerifier`; `verifyHtlcFulfillmentReceipt` is exported as the public
verification half of the receipt API; `createSigningRequestVerifier` gives the
three `recursive-mast` hooks real defaults; and the proofgraph evidence store and
hole-punch manifest store are constructed by the consumers that replicate them.

EVIDENCE-9 was added during the pass rather than papered over: EVIDENCE-8's
preimage half was provable, but its height half was a real second defect.

## Layout

| Path | Purpose |
|---|---|
| [`findings.json`](findings.json) | Source of truth: schema version, audit slug, audited commit, one object per finding. |
| [`LEDGER.md`](LEDGER.md) | Human-readable ledger, grouped by auditor team. Kept in sync with the JSON. |
| [`probes/`](probes/) | The read-only PoCs and probes that remain meaningful. |
| [`probes/verify_red.py`](probes/verify_red.py) | The red-before-green harness (mutates source, restores byte-identically). |
| [`../../../scripts/audit-ledger.mjs`](../../../scripts/audit-ledger.mjs) | Validator and report. |

## Fidelity notes

- **Probe provenance.** The probes were copied from the audit workspace. They
  are read-only PoCs, assume the repository root as the working directory and
  the built `dist` of the packages they import. They are evidence, not CI: they
  are not wired into a test runner.
- **Not copied.** Generated fixtures, built binaries, bench outputs, `.mjs` and
  `.ts` probe variants and `.bak` files were left out. The `.mjs`/`.ts` probes
  either duplicate a copied `.cjs` probe or are already represented by the
  committed regression tests.
- **Commit attribution.** `R2-CON-1` has no commit subject of its own; it is the
  `SPLICE_FINALIZED` acceptor path committed with `R2-SPL-2` (`90d8bda`).
  `R2-CH-6` was fixed host-side inside the `R2-HOST-3..9` batch (`6874284`).
  `R2-CH-4` and `R2-SPL-6` share the `R2-SIGN-4` fix (`baa19f2`).

Validate with:

```sh
node scripts/audit-ledger.mjs --report
node scripts/audit-ledger.mjs
```
