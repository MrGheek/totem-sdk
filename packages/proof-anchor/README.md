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
