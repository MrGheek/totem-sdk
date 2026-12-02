# Audit ledgers

One directory per audit, date-prefixed: `YYYY-MM-<subject>/`. Each contains:

| File | Purpose |
|---|---|
| `findings.json` | **Source of truth.** Machine-readable findings; validated by `scripts/audit-ledger.mjs`. |
| `LEDGER.md` | Human-readable consolidated report (scope, method, tables). |
| `README.md` | What was audited, the commit, the method, and the rules the audit produced. |
| `probes/` | Reproduction scripts that survive triage. |

## Rules

1. **The ledger lives with the code.** Never in a temp directory.
2. **A high/critical finding needs a probe.** `open`/`claimed` findings at those
   severities must name a probe path that exists; `scripts/audit-ledger.mjs`
   enforces it.
3. **A fixed finding names its commit.** No anonymous "fixed".
4. **Ids are unique across audits.** `R2-OMN-1` style, never reused.
5. **A fix names the invariant it restores** (`docs/audit/INVARIANTS.md`). If no
   invariant covers it, add one first.
6. **Regressions are findings.** A property that reappears after being marked fixed
   gets a new id and, once proven, a new invariant test.

## Validating

```bash
node scripts/audit-ledger.mjs           # gate (exit 1 on any problem)
node scripts/audit-ledger.mjs --report  # counts by severity / status / package
```
