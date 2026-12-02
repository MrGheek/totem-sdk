# Omnia R2 audit — November/December 2026

**Scope:** the Omnia family — `omnia`, `omnia-host`, `omnia-factory`, `omnia-splice`,
`omnia-pool`, `omnia-lsp` / `omnia-lsp-provider`, `omnia-router`, `omnia-relay`,
`liquidity-bond`, `core`.

**Method:** eleven package-scoped auditors (parallel, no cross-package edits) over
a frozen branch, each finding reproduced before it was accepted. Fixes were
applied in waves with a counterfactual discipline: the regression test is written
first, the source is temporarily reverted to prove the test fails, then restored
byte-identically. A single integrator ran the full suite against every wave.

**Result:** 115 findings — **3 critical, 29 high, 50 medium, 33 low**. All are
`fixed` or `already-fixed`; there are no open findings.

| Severity | Count |
|---|---:|
| Critical | 3 |
| High | 29 |
| Medium | 50 |
| Low | 33 |

## Why this ledger is in the repository

The previous round lived in a temp directory and became archaeology. `findings.json`
is the source of truth here; `LEDGER.md` is the readable consolidated report and
`probes/` holds the reproduction scripts that survived triage.

## Rules this audit produced

1. **A fix names the invariant it restores** — see
   [`docs/audit/INVARIANTS.md`](../../audit/INVARIANTS.md). Findings are instances;
   invariants are the regression net.
2. **High/critical findings need a probe**, not a code read. The validator
   (`scripts/audit-ledger.mjs`) fails a release ledger that omits one.
3. **Red before green.** A fix that was not observed failing is not a fix.
4. **No masking at the call site.** When a caller has to patch state after signing
   to make a flow work, the builder is wrong (this is how R2-WIT-1 hid for a round).

## Recurring shapes worth watching

The audit found the same defect classes repeatedly:

- **Peer-supplied objects treated as authority** (3 critical) — always rebuild from
  local records.
- **Release/advance without a chain fact** — the exit-path invariants and
  `settlementInclusion` now cover this.
- **Guards written but never wired** — nine findings plus one whole fix; now gated by
  `scripts/check-wiring.mjs`.
- **Regressions of earlier fixes** — OMN-166 → R2-SET-2, OMN-164 → R2-WIT-1. Both are
  now `proven` rows (`STATE-4`, `STATE-1`).

## Running the gates

```bash
node scripts/audit-ledger.mjs            # schema, ids, probes, fix commits
node scripts/verify-invariants.mjs       # every proven invariant still has its test
node scripts/check-wiring.mjs            # no exported control without a wiring site
```
