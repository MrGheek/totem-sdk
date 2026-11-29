# @totemsdk/qvac

QVAC intelligence adapter — wraps `@qvac/sdk` into
[`@totemsdk/intelligence`](../intelligence)'s provider-neutral contracts.

**Design:** the AI proposes, Totem authorizes. This adapter is a compute
surface only — it cannot sign and never holds keys.

## Install

```sh
pnpm add @totemsdk/qvac @qvac/sdk
```

`@qvac/sdk` is consumed at runtime only: the adapter has **no manifest peer on
the heavy native SDK**. Its type surface is vendored from the real
`@qvac/sdk@0.25.0` declarations and made ambient at build time, so the package
typechecks against genuine upstream signatures (real `CompletionParams`,
stream/run/session shapes, adapter param types) without dragging the QVAC
native binaries into the install. A CI drift audit
(`validate:qvac-drift`) reinstalls the real SDK and verifies the wrapped op
surface still exists upstream; when the SDK is absent, the provider builds and
advertises domains structurally and resolves lazily.

## Quick start

```ts
import * as qvac from '@qvac/sdk';
import { createQvacIntelligenceProvider } from '@totemsdk/qvac';

const provider = createQvacIntelligenceProvider({ sdk: qvac });

const result = await provider.invoke({
  domain: 'llm',
  op: 'completion',
  params: { modelId: 'qvac-llm', history: [{ role: 'user', content: 'Summarize this invoice' }] },
});
```

## Edge port

```ts
import { createQvacEdgeIntelligencePort } from '@totemsdk/qvac/edge';
import { edgeRuntime } from '@totemsdk/edge';

const port = createQvacEdgeIntelligencePort({ sdk: qvac });
edgeRuntime.ports.intelligence = port as never;
```

`@totemsdk/qvac/edge` returns a structural object matching
`EdgeIntelligencePort` without importing `@totemsdk/edge`, so `@totemsdk/edge`
stays QVAC-free.

## Capability discovery

While the SDK is unresolved the provider advertises the full canonical domain
set. Once an SDK is injected, loaded via `sdkLoader`, or lazily required,
`provider.capabilities` reflects which domains actually have at least one
callable operation on the SDK — a runtime without the embedding plugin stops
advertising `intelligence:embed`.

```ts
const provider = createQvacIntelligenceProvider({ sdk: qvac });
provider.capabilities; // e.g. ['intelligence:llm', 'intelligence:embed', …]
provider.discoverCapabilities(); // same, explicit re-derivation
```

## Domain adapters

Each canonical domain ships as a typed convenience adapter bound to a concrete
provider. They are thin: dispatch, usage extraction, cancellation, and error
mapping all stay in the shared provider.

```ts
import { createQvacIntelligenceProvider, llmAdapter, embedAdapter } from '@totemsdk/qvac';

const provider = createQvacIntelligenceProvider({ sdk: qvac });

const completion = llmAdapter(provider).completion;
const result = await completion({ modelId: 'qvac-llm', history: [{ role: 'user', content: 'Summarize this invoice' }] });

const { embed } = embedAdapter(provider);
const vector = await embed({ modelId: 'qvac-embed', text: 'invoice 42' });
```

Retrieval is no longer a QVAC domain. See `@totemsdk/intelligence/rag` plus
`@totemsdk/qvac/retrieval` for the 0.25 embedding/vector ports.

## Security & trust

This adapter is a **compute surface, never a signing surface**:

- inference executes in-process against `@qvac/sdk`; no key material is injected
  or derivable
- every invocation is tied to a `proposalId` / `runId` so `@totemsdk/agent-policy`
  and `@totemsdk/authority` gate and meter inference like any other proposal
- `intelligence:<domain>` capability strings let `@totemsdk/edge` deny domains
  at dispatch (`CAPABILITY_MISSING`) before the port runs

### Verification levels

Two labels, deliberately distinct:

| Label | Meaning | Entry point |
|---|---|---|
| `adapter-verified` | Crash/disk/restart scenarios were exercised against the **injected runtime**. It records what that runtime does; it is not an SDK durability guarantee. | `verifyQvacRuntimeBehavior()` |
| `native-qualified` | The runtime **self-identifies as native** (`identity.kind === 'native'`) and every required capability probe (completion, streaming, cancellation, RAG) ran successfully against it. | `qualifyQvacNativeRuntime()` / `assertNativeQualified()` |

An injected or mock runtime can never be reported `native-qualified`. Run the
qualification gate on a host that has the real SDK:

```sh
QVAC_NATIVE_MODULE=/path/to/runtime.mjs pnpm qualify:qvac:native
```

The module must export `{ identity, sdk }`; see
`scripts/qualify-qvac-native.mjs` for the contract. The command fails closed
(exit 1) when no native runtime is supplied or a probe fails.

### Upstream drift

`pnpm validate:qvac-drift` is fail-closed by default: it refuses to run when it
cannot resolve upstream, then audits the pinned snapshot (`api-snapshot.ts`)
against the real package. The snapshot is pinned to **`@qvac/sdk@0.25.0`**
(track `0.25`) and audits the 45-op curated catalog; the nine `rag*` helpers
removed upstream are not part of it. Pass `--strict-drift` to fail on any
version difference, and `--best-effort` to downgrade network failures for
discovery runs. The CI workflow runs the gate with `--strict`.

## Shapes & upstream parity

The provider dispatches each op according to the real SDK's invocation shape
(`QVAC_OP_SHAPES`): most ops take a params record, but `vlaPreprocessImage`
and `vlaPadState` are positional and `subscribeServerLogs` is a callback that
resolves to `{ unsubscribe }`. Adapter signatures mirror the real
`@qvac/sdk` declarations, including streamable run/session surfaces
(`completion` → token/progress/done, `textToSpeech` → audio samples +
done, `transcribeStream` → segments, `loggingStream` → server log deltas,
etc.), which `invokeStream` maps onto `IntelligenceStreamChunk`s.

Cancellation reaches upstream too: `provider.cancel(requestId)` targets the
local run and, when the SDK decorated the pending promise with a
`requestId`, best-effort forwards `sdk.cancel({ requestId })`.

For direct, type-exact access to the injected SDK, `@totemsdk/qvac/raw`
exposes `createQvacRawClient({ sdk })` (pass-through) and the raw surface
types.

## Training (RFC-077)

`@totemsdk/qvac/training` implements the provider-neutral `TrainingPort` from
`@totemsdk/intelligence/training`. It deliberately does **not** use the
inference request lifecycle: a `FinetuneHandle` outlives the initial call, so
the port keeps the job record, forwards `cancel` to the upstream `requestId`,
streams progress, and requires a digest-bearing adapter before reporting
`confirmed`.

```ts
import { createQvacTrainingPort } from '@totemsdk/qvac/training';
import * as qvac from '@qvac/sdk';

const training = createQvacTrainingPort({
  sdk: qvac,
  // A real integration must translate the neutral request into QVAC params.
  mapRequest: (request) => ({
    modelId: request.baseModel.digest,
    dataset: request.collectionId,
    ...request.hyperparameters,
  }),
});
```

`capabilities()` reports only what the adapter can back; checkpoint resume is
`false` until verified on a real worker. Training is **not** agent-reachable
through this module — it is a host-only adapter used by `@totemsdk/act-training`.

## Vector index (RFC-089 V1)

`@totemsdk/qvac/vector` wraps the 0.25 `createVectorIndex` / `loadVectorIndex`
handle API behind a host-only registry. It validates u64 ids, batch
duplicates and vector dimensions before the SDK sees them, tracks handles for
`add` / `search` / `remove` / `write` / `dispose`, and forwards
`cancel({ requestId })`.

```ts
import { createQvacVectorClient } from '@totemsdk/qvac/vector';

const vectors = createQvacVectorClient({ sdk: qvac });
const index = await vectors.create({ dim: 1024, storage: 'turbovec-q4' });
await vectors.add(index.indexId, { ids: ['1'], vectors: [[/* … */]] });
await vectors.write(index.indexId, { path: 'indexes/ws-1.qvi' });
```

This is a **storage engine**, not a retrieval domain: documents, workspace
metadata and rights stay in Totem. The `rag*` migration, workspace isolation
and snapshot recovery are specified in
[RFC-089](../../docs/rfc/RFC-089-QVAC-VECTOR-INDEX-MIGRATION.md).

## Subpaths

| Subpath | Purpose |
|---------|---------|
| `.` | `createQvacIntelligenceProvider` + provider types + domain adapters |
| `/training` | `createQvacTrainingPort` — RFC-077 concrete `TrainingPort` (owns the long-running `FinetuneHandle`) |
| `/vector` | `createQvacVectorClient` — RFC-089 0.25 vector-index handle registry + validation |
| `/retrieval` | `createQvacRagEmbeddingPort` / `createQvacRagVectorPort` — 0.25 ports for `@totemsdk/intelligence/rag` |
| `/edge` | `createQvacEdgeIntelligencePort` (port shape) |
| `/raw` | raw QVAC SDK surface — `createQvacRawClient` pass-through + types |
| `/llm`, `/embed`, `/asr`, `/translate`, `/tts`, `/diffusion`, `/ocr`, `/classify`, `/audiogen`, `/video`, `/vla`, `/world`, `/models`, `/system`, `/plugins` | Typed per-domain adapter modules |

> **Retrieval:** the `/rag` domain was removed with QVAC 0.25's `rag*` helpers.
> Documents, chunking, workspaces and snapshots live in
> [`@totemsdk/intelligence/rag`](../intelligence/README.md); this package
> provides only the embedding/vector ports in `/retrieval`. See
> [RFC-089](../../docs/rfc/RFC-089-QVAC-VECTOR-INDEX-MIGRATION.md).

## License

Apache-2.0 — Totem SDK Contributors. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

## Testing

Tests live outside the published package in `tests/unit/qvac/`. Package `test` delegates to the central runner.
