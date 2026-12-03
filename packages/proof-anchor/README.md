# @totemsdk/proof-anchor

Durable proof anchoring contracts for [`@totemsdk/proof`](https://www.npmjs.com/package/@totemsdk/proof).

**Status: P0 (contracts).** This package defines the anchor lifecycle and
provider boundary. It does not sign proofs, construct transactions or talk to a
chain directly.

## What it owns

- `AnchorIntent` — deterministic commitment + provider + chain + state port.
- `AnchorRecord` — `draft → submitted → confirmed`, plus `failed` / `reorged`.
- `AnchorJournal` — durable outbox/index contract; memory and CAS-backed `@totemsdk/storage` adapters.
- `AnchorProvider` — the hosted (Integritas) or native-node boundary.
- `createNativeNodeAnchorProvider` — composes `tx-builder` state output with `chain-provider` submission/read truth.
- `createIntegritasAnchorProvider` — maps the hosted `stampHash`/`checkHash`/`verifyHash` provider.
- `withAnchorResilience` — timeout, read retry budget, rate-limit handling and a circuit breaker. `submit` is never retried here.
- `AnchorService.metrics()` — status counts, pending age, confirmation latency and provider errors.
- `AnchorService` — state transitions with idempotency and fail-closed checks.
- `PROOF_ANCHOR_PORT` — the dedicated `proof-anchor` state band (port 0).

## What it does not do

- WOTS signing — use `@totemsdk/proof`.
- Chain reads, coin proofs or transaction submission — use
  `@totemsdk/chain-provider`.
- State-output construction — use `@totemsdk/tx-builder` (`recipientState` /
  `storeState`).
- Graph queries — use `@totemsdk/proofgraph`.
- Claiming an anchor is confirmed without a provider confirmation at the
  configured finality depth.

## Composition

```text
proof.createAnchorCommitment
  → proof-anchor.AnchorIntent / AnchorRecord
  → provider.submit
      ├─ proof-integritas (hosted)
      └─ native: tx-builder + chain-provider
  → provider.check (finality / reorg)
  → proofgraph.addAnchor (status snapshot)
```

`@totemsdk/proof` and `@totemsdk/proofgraph` remain chain-neutral. Omnia and
VTXO anchors link to their own transaction/state proof; they do not use the
proof-anchor coin or its state port.

## Durable journal

```ts
import { FileStore } from '@totemsdk/storage/fs';
import { createDurableAnchorJournal } from '@totemsdk/proof-anchor';

const journal = createDurableAnchorJournal(new FileStore('.state/proof-anchor'));
```

The journal stores intents, records, idempotency/proof/status indexes, submission claims and worker leases. `saveRecord` is CAS-guarded so a confirmed anchor cannot be downgraded. `submit()` records `submitting` before provider I/O; an expired claim is escalated to `ambiguous` by `recover()`, never retried blindly. `reconcile()` resolves it through `provider.checkIntent()`. End-to-end exactly-once therefore requires a provider with an idempotent/`checkIntent` implementation.

## Providers

### Native node

```ts
const provider = createNativeNodeAnchorProvider({
  provider: chainProvider,          // MinimaRpcProvider
  ownerAddresses: ['MxOwner...'],
  ownerPublicKey: '0x...',
  signer,                           // tx-builder TransactionSigner
  anchorAddress: 'MxAnchor...',
  port: PROOF_ANCHOR_PORT,
});
```

`submit()` builds a funded state output and submits it; `check()` enforces finality depth and reports `reorged` when a confirmed transaction disappears; `verify()` checks the commitment in the transaction state output. `checkIntent()` can prove the state coin exists but a generic chain provider does not expose its creating tx id, so that path stays ambiguous.

### Integritas

```ts
const provider = createIntegritasAnchorProvider({
  provider: createIntegritasProofProvider({ apiKey }),
  explorerUrl: 'https://explorer/tx/{txId}',
});
```

`stampHash` → submission, `verifyHash` → confirmation, `checkHash` → ambiguous-submission reconciliation. Integritas does not report confirmation depth, so `confirmations` is only set when the API returns it.

## Batch anchors

```ts
const batch = createAnchorBatch(proofs, 'minima-node');
const { record } = await service.createBatch(proofs);
await service.submit(record.anchorId);

verifyAnchorBatchInclusion(batch, proof.proofId);
```

One root is submitted; each proof keeps a Merkle inclusion path. Leaves are canonically sorted by `proofId`, duplicate proofs are rejected, and only the root goes on-chain. Batch size/payload limits and provider batch conformance are not yet enforced.

## Limits and operations

- Default batch ceiling: 256 proofs / 256 KiB canonical leaf payload. Override with `maxBatchSize` / `maxBatchBytes`.
- `submit` is single-attempt at the resilience boundary; ambiguity is resolved by `checkIntent` + `reconcile`, never a blind retry.
- `metrics({ now?, limitPerStatus? })` reports `truncated` when a status index exceeded the sample limit. Treat counts as lower bounds in that case.
- Run `node scripts/proof-anchor-f1-gate.mjs` for the F1 matrix. It reports **NOT F1** until live node, testnet, Integritas and audit evidence exist.
- Operator procedures: `RUNBOOK.md`.

## Qualification

```bash
npm --prefix packages/proof-anchor run build
node --test tests/qualification/proof-anchor/conformance.test.mjs
node scripts/proof-anchor-f1-gate.mjs
```

Live evidence is opt-in and skipped without `MINIMA_RPC_URL`:

```bash
MINIMA_RPC_URL=http://127.0.0.1:9002 PROOF_ANCHOR_TX_ID=<txid> PROOF_ANCHOR_COMMITMENT=<commitment> node --test tests/qualification/proof-anchor/live-node.test.mjs
```

A full submit additionally needs `PROOF_ANCHOR_LIVE_SUBMIT=1`, a signer module
(`PROOF_ANCHOR_SIGNER_MODULE`) and the owner/anchor addresses. That signer is
external by design: `proof-anchor` never holds keys.
