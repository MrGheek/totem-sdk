# proof-anchor runbook

Operational procedures for `@totemsdk/proof-anchor` 0.1.x. This package is
alpha and non-custodial. It does not hold keys and does not sign proofs.

## Status model

```text
draft -> submitting -> submitted -> confirmed
                  \-> ambiguous -> submitted | confirmed | failed | reorged
submitted -> confirmed | reorged | failed
confirmed -> reorged (explicit observation only)
```

`submitting` means a worker claimed the provider call. It is persisted before
provider I/O. `ambiguous` means the provider may or may not have accepted the
anchor; the service never resubmits blind.

## Provider outage

1. Run `service.metrics()` and inspect `counts`, `providerErrors`,
   `oldestPendingAgeMs`, `rejectedByCircuit` (provider stats).
2. If `ambiguous > 0`, wait for the provider to recover, then:
   `service.reconcile(anchorId)`.
3. If `checkIntent` is unavailable, do not resubmit. Export the record, confirm
   with the provider operator, then record the tx id manually through a
   journal write or a new anchor with a new scope.
4. `withAnchorResilience` opens the circuit after `failureThreshold`
   consecutive failures. Reads are retried within `maxReadAttempts`; `submit`
   is never retried. A circuit-open rejection happens before provider I/O and
   is recorded as `failed` (retryable), not `ambiguous`.

## Reorg

1. `service.check(anchorId)` returns `reorged` only when a previously observed
   transaction is gone or the provider reports it.
2. Keep the record as `reorged`; do not write `confirmed` again until the
   transaction is re-observed at the configured depth.
3. Re-anchor only with an explicit operator decision. A new submission must use
   a new scope or the journal must first record the prior attempt.

## Stuck outbox

1. Identify records in `submitting` whose `submissionLeaseUntil` is in the past.
2. Call `journal.recover(now)`. Expired submissions become `ambiguous`.
3. Resolve each through `service.reconcile(anchorId)`.
4. If the provider has no lookup, escalate to manual reconciliation.

## Key rotation

`proof-anchor` never stores keys. Rotate the signer used by the native provider:

1. Stop the worker (no new submissions).
2. Drain `submitting` records through `recover()` + `reconcile()`.
3. Rotate the signer/lease provider outside this package.
4. Restart with the new signer. Existing records remain valid: the commitment
   is over the proof, not the signing key.

## Manual reconciliation

Required inputs: `anchorId`, provider, observed `txId`, block/confirmations.

1. Read the record and intent.
2. Verify the transaction carries `port`/`commitment` through
   `provider.verify(record)`.
3. Write the record as `submitted` with the tx id, then `check()` until
   confirmed.
4. Record the operator, timestamp and reason in the incident log. Do not claim
   exactly-once if the provider cannot prove single submission.

## Metrics

`AnchorService.metrics({ now?, limitPerStatus? })` returns counts, pending
count and oldest age, confirmation p50/p95/max, provider error counts and
`truncated` when a status index exceeded the sample limit. Treat `truncated`
as a lower bound, not an exact count.

## F1 gate

```bash
node scripts/proof-anchor-f1-gate.mjs
```

The gate is expected to report **NOT F1** until real native-node, testnet,
Integritas and audit evidence is recorded in
`docs/audits/proof-anchor/evidence.json`. Unit tests cannot satisfy those gates.
