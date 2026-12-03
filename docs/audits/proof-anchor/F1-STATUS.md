# Proof-anchor F1 status

**Status: NOT F1.** The code-level gates pass; the live evidence gates are open.

Run `node scripts/proof-anchor-f1-gate.mjs` for the current, machine-checked
result. A passing unit test is not evidence of on-chain behaviour.

## Functional

| Gate | State | Evidence |
|---|---|---|
| Deterministic `proofId`, canonical JSON, WOTS verification | pass (offline) | `tests/qualification/proof`, proof unit suite |
| `draft → submitted → confirmed`, `failed`, `reorged` | pass (offline) | `tests/qualification/proof-anchor/conformance.test.mjs` |
| Store survives restart; no duplicate anchor | pass (offline) | durable journal + recovery tests |
| Graph answers anchored/unconfirmed questions | pass (offline) | proofgraph anchor suite (52 tests) |
| Batch inclusion path verifies | pass (offline) | proof-anchor batch tests |
| Omnia/VTXO anchors do not collide | pass (SDK) | proofgraph cross-service subjects; live-host composition blocked |

## Security

| Gate | State | Evidence |
|---|---|---|
| Forged/wrong-issuer/expired/tampered proof rejected | pass (offline) | proof + proof-anchor adversarial tests |
| Parallel anchors cannot double-submit | pass (offline) | claim/lease/outbox tests |
| Wrong chain/provider/port/state coin fails closed | partial | port/state checks in providers; live wrong-node vector blocked |
| Reorg marks `reorged`, no stale `confirmed` | pass (offline) | native provider + service tests |
| Provider cannot rewrite a confirmed record | pass (offline) | CAS monotonicity tests |
| Stored payload redaction/encryption | policy pending | policy definition required before F1 |

## Durability

| Gate | State | Evidence |
|---|---|---|
| CAS writes, monotonic status, lease recovery | pass (offline) | durable journal tests |
| Crash between submit and confirm converges to one anchor | pass (offline) | ambiguous + reconcile tests |
| Corrupt/truncated records fail as `corrupt` | pass (offline) | `validateRecord` tests |
| Backup/restore and pruning | blocked | not implemented/qualified |

## Operations

| Gate | State | Evidence |
|---|---|---|
| Metrics for pending/confirmed/failed/reorged | pass (code) | `AnchorService.metrics()` tests |
| Retry budget, backoff, rate limit, circuit breaker | pass (code) | `withAnchorResilience` tests |
| Runbooks | pass (docs) | `packages/proof-anchor/RUNBOOK.md` |
| No silent downgrade to local witness for L4 | pass (code) | provider selection is explicit; live outage vector blocked |

## Evidence (F1 exit)

| Gate | State |
|---|---|
| Native-node E2E on a real node | **blocked** |
| Testnet E2E with published tx ids | **blocked** |
| Integritas E2E with a real API key | **blocked** |
| Independent audit | **blocked** |

F1 cannot be claimed until all four evidence gates have a recorded artifact and
the gate script exits 0.
