# @totemsdk/intelligence

Provider-neutral intelligence contracts — capabilities, operations, receipts,
and errors for local, self-hosted AI inference.

Zero runtime dependencies. Never imports a concrete inference provider.
Concrete providers (e.g. [`@totemsdk/qvac`](../qvac) wrapping `@qvac/sdk`)
implement the contracts defined here.

## Design principle

**The AI proposes, Totem authorizes.** An `IntelligenceProvider` is a compute
surface, never a signing surface. All authorization happens in policy layers
upstream (`@totemsdk/agent-policy`, `@totemsdk/authority`) keyed by
`proposalId` / `runId`.

## Quick start

```ts
import type { IntelligenceProvider, IntelligenceOperation } from '@totemsdk/intelligence';

declare const provider: IntelligenceProvider;

const op: IntelligenceOperation = {
  domain: 'llm',
  op: 'completion',
  params: { model: 'qvac-llm', prompt: 'Summarize the invoice' },
  context: { proposalId: 'proposal-123' },
};

const result = await provider.invoke(op);
if (result.ok) {
  console.log(result.data, result.usage?.tokensOut);
}
```

## Domains

`llm`, `embed`, `rag`, `asr`, `translate`, `tts`, `diffusion`, `ocr`,
`classify`, `audiogen`, `video`, `vla`, `world`, `models`, `system`, `plugins`
— each surfaces as an `intelligence:<domain>` capability string compatible with
`@totemsdk/edge`'s `domain:action` capability convention.

## Errors

`IntelligenceError` carries a stable error code and a `retryable` flag so
consumers can route retries, budgets, and policies without depending on any
concrete provider vocabulary.

## Usage receipts

Every successful invocation returns `usage` output (e.g. `tokensOut`,
`durationMs`). This is the metering unit that `@totemsdk/agent-policy`
inference-cost flows consume — approve an `inference` intent and the policy
returns `AgentReceipt.inferenceReceipt` populated from the provider's usage.

## Edge integration

```ts
import { createEdgeIntelligencePort } from '@totemsdk/intelligence';

const port = createEdgeIntelligencePort(provider);
// port matches EdgeIntelligencePort; assign edgeRuntime.ports.intelligence
```

Edge routes two verbs to this port: `intelligence:invoke` (capability-gated:
fails with `CAPABILITY_MISSING` if `intelligence:<domain>` is not in the
runtime's `EdgeCapabilitySet`) and `intelligence:cancel`.

## Training contracts (RFC-077 Slice 0)

`@totemsdk/intelligence/training` defines the provider-neutral records for
verifiable adaptive learning: `TrainingExampleV1`, `TrainingCollectionV1`,
`TrainingRunDescriptorV1`, `EvaluationTaskV1`/`EvaluationReportV1`,
`ModelReleaseDescriptorV1` and the `TrainingPort` / `TrainingExampleSource`
seams. Canonical digests are injected, so the package keeps zero runtime
dependencies.

Slice 0 also ships deterministic fakes (`createFakeTrainer`,
`createFakeEvaluator`, `createInMemoryReleasePointer`) and
`runFakeTrainingSlice` for a no-GPU walking skeleton. They now live behind
`@totemsdk/intelligence/training/fixtures`; the root re-exports are deprecated.
These are test harnesses, not production training or certification. Real QVAC
training remains gated on its own evidence.

## Retrieval contracts (RFC-088)

`@totemsdk/intelligence/rag` is the provider-neutral retrieval layer that
replaces QVAC's removed `rag*` helpers. It defines `RagIndexBackend`,
`RagDocumentStore`, `RagEmbeddingPort` and `RagVectorPort`, a deterministic
`totem:chunking:v1` chunker, and `createRagIndexBackend` — workspace-scoped
ingest/search/delete/reindex/close/delete over a vector index that only stores
vectors. Documents, workspace records, the id→document map and snapshot refs
are Totem-owned. Digests are injected, so the package keeps zero runtime
dependencies.

The QVAC 0.25 adapters are `@totemsdk/qvac/retrieval` (`RagEmbeddingPort` /
`RagVectorPort` over `@totemsdk/qvac/vector`). A durable SQLite
`RagDocumentStore` lives in `@totemsdk/storage/rag`, on the SDK's storage
engine; `createMemoryRagDocumentStore` here is the test reference. The legacy
`@totemsdk/qvac/rag` surface was removed with the 0.25 pin.

## License

Apache-2.0 — Totem SDK Contributors. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).

## Testing

Tests live outside the published package in `tests/unit/intelligence/`. Package `test:*` scripts are repository delegates.
