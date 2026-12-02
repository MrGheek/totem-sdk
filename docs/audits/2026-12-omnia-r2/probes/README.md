# Probes — Omnia audit round 2

Read-only PoCs and probes from the 2026-12 Omnia R2 audit. They are evidence for
specific ledger rows, not a test suite. Nothing here is wired into CI.

## Running

Most scripts assume:

- the repository root as the working directory;
- the built CJS/ESM `dist` of the packages they import (`npm run build`);
- `node` for `.cjs`, `python3` for `.py`.

They print observations and exit; they do not write to the repository.

`verify_red.py` is different: it **temporarily mutates package source**, runs a
named Jest test, and restores the file byte-identically, aborting on a restore
mismatch. Read it before running it and make sure the working tree is clean.

## Map

| Probe | Covers |
|---|---|
| `probe-r2-splice-finalized.cjs` | `R2-CON-1` — peer-authored channel in `SPLICE_FINALIZED` |
| `probe-r2-rollback-watermark.cjs` | `R2-SPL-1`, `R2-CON-2` — watermark stays sealed after rollback |
| `probe-r2-splicein-burn.cjs` | `R2-SPL-4` — `splice_in` with `withdrawAmount` burns the withdrawal |
| `probe-r2-settlement-outputs.cjs` | `R2-HOST-1` — settlement "confirmed" from an unrelated coin |
| `poc-factory-commitment.cjs` | `R2-FAC-2` — factory funding evidence not bound |
| `poc-leaf-reuse.cjs` | `R2-CON-11` — one WOTS leaf signs two digests |
| `poc-v1-downgrade.cjs` | `R2-CH-10` — fresh v1 proposal without the channel domain |
| `poc-settlement-address.cjs` | proposer-relative settlement address adoption |
| `r2-poc-expiry-mismatch.cjs` | `R2-RTR-1` — router plan vs relay forwarder gap |
| `r2-probe1.cjs` | `R2-SIGN-1` — unsigned `CHANNEL_PROPOSAL` accepted |
| `r2-probe2.cjs` | `R2-SIGN-2` — relay rollback seals the sequence |
| `r2-probe3.cjs` | `R2-SIGN-9` — `stateRequestKey` collision |
| `r2-lineage.cjs` | `R2-SET-2` — lineage against a real node body |
| `r2-replay.cjs` | `R2-RTR-3` — re-route re-settles the hashlock |
| `r2-toctou.cjs`, `r2-toctou2.cjs` | `R2-CON-3`, `R2-CON-6` — check-then-act windows |
| `r2-rollback.cjs`, `r2-rollback-durable.cjs` | `R2-CON-2` — rollback unit |
| `r2-second-splice.cjs`, `r2-exit-block.cjs` | `R2-SPL-3` — successor inherits `latestCoinId` |
| `r2-scale.cjs` | `R2-FAC-5` — scaled units written to raw-atom ports |
| `r2-quiesce-stuck.cjs` | `R2-SPL-9` — post-sign failure keeps the channel quiesced |
| `lsp-auditor-A-concurrency.cjs`, `lsp-auditor-A-probe-all.cjs` | `R2-LSP-1/2/10` — capacity admission |
| `r2-probe.cjs`, `r2-probe1..5.cjs`, `probe1..5.cjs` | mixed round-2 probes |
| `jest-r2.cjs` | Jest config used by the probe harness |
| `verify_red.py` | red-before-green harness for the 20 reverted fixes |

`.mjs` and `.ts` probe variants were not copied: they either duplicate a `.cjs`
probe above or are already represented by the committed regression tests under
`tests/unit/`.
