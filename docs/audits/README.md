# Audits

This directory holds audit records. An audit is a dated, scoped, adversarial
review with findings that someone is expected to close.

## Convention

One directory per audit, named `<YYYY-MM>-<subject>`:

```
docs/audits/
  2026-12-omnia-r2/
    README.md        scope, audited commit, method, counts, fidelity notes
    findings.json    machine-readable source of truth
    LEDGER.md        human-readable view
    probes/          PoCs, probes and reproduction harnesses
```

The date is the month the audit started. The subject is the package family,
subsystem or claim under review. Do not reopen a directory for a later audit:
start a new dated directory and diff against the old one.

The flat `*.md` files in this directory predate this convention. They are kept
for history and are not validated by the gate; new audits use a directory.

## `findings.json` is the source of truth

```json
{
  "schemaVersion": 1,
  "audit": "2026-12-omnia-r2",
  "commit": "<audited commit sha>",
  "findings": [
    {
      "id": "R2-FAC-1",
      "severity": "critical",
      "package": "@totemsdk/omnia-factory",
      "title": "One line, mechanism first",
      "status": "fixed",
      "invariant": "AUTH-7",
      "probe": "probes/probe-r2-splice-finalized.cjs",
      "commit": "6b62d76"
    }
  ]
}
```

- `id` is unique inside the audit **and across every audit**, so IDs are never
  reused and a later audit can cite an earlier one without ambiguity.
- `severity` is `critical`, `high`, `medium` or `low`.
- `status` is `fixed`, `open`, `claimed` or `already-fixed`:
  - `fixed` — code changed, a regression test fails without the change, and
    `commit` names the fix;
  - `already-fixed` — the mechanism was closed before this remediation reached
    it, proven by a test that goes red when the old behaviour is restored;
  - `open` — still present, not yet fixed;
  - `claimed` — reported and code-confirmed, but not independently re-run.
- `package` is the owning package or package pair (`@totemsdk/omnia`,
  `pool/bond`, `splice/host`). It is never empty.
- `invariant` (optional) cites a row in
  [`docs/audit/INVARIANTS.md`](../audit/INVARIANTS.md).
- `probe` (optional) is a path relative to the audit directory. It is
  **required** for an `open` or `claimed` finding at `high` or `critical`
  severity, and the file must exist: a high/critical finding that cannot be
  reproduced is not a finding.
- `commit` is a 7–40 character hex sha. It is required for `fixed`.

## Markdown

`findings.json` is authoritative. `LEDGER.md` is a rendered view, produced from
the same row data when the audit is consolidated and then **kept in sync by
hand**. `scripts/audit-ledger.mjs` validates the JSON only; if you edit the
ledger, mirror the change in the JSON (and vice versa). The `README.md` is
prose and is not machine-checked.

## Validation

```sh
node scripts/audit-ledger.mjs --report   # counts by severity, status and package
node scripts/audit-ledger.mjs            # exit 1 on any violation
```

Wire the second form into the release gate. It fails on duplicate IDs, unknown
severity/status, an empty package, a `fixed` row without a commit, or an
`open`/`claimed` high/critical row whose probe is missing.
