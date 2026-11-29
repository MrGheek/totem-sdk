# RFC-077 — Verifiable Adaptive Intelligence Lifecycle

**Status:** Updated architecture and implementation qualification draft — existing contracts and governed Act are implemented; QVAC LoRA training, independent evaluation and release qualification remain open
**Created:** 2026-11-05
**Revised:** 2026-11-29 — production QVAC LoRA integration and Tether technical diligence
**Scope:** Contracts and compositional integration across `@totemsdk/intelligence`, `@totemsdk/edge`, `@totemsdk/agent-policy`, `@totemsdk/act-core`, `@totemsdk/qvac`, Storage, ProofGraph, and optional Experience
**Prerequisite:** [RFC-022 Amendment A — Governed Async Settlement and Actual-Usage Accounting](RFC-022-AMENDMENT-A-GOVERNED-ASYNC-SETTLEMENT-AND-ACTUAL-USAGE.md) (see §3). Implementation now appears in SDK source, but training release is blocked until its complete existing-action regressions and actual-consumption ledgers are qualified and the required package releases are confirmed.
**Related:** RFC-006 (landed QVAC integration), RFC-007 (Storage), RFC-010/011/019/022/023 (governed action, durable operations and effects), RFC-047 (Experience, Phase-0-only), RFC-057 (Replication), RFC-076 (SunSpec evidence and bounded resources).

> **Verified baseline (29 November 2026):** Totem-Edge/totem-sdk default branch inspected at approximately `17937e7c4b7f209322360a9bbc7e71adb9cd7a08`. `SDK_MANIFEST.json` declares 77 packages. Implemented work includes `@totemsdk/intelligence/training` record types/canonical commitments, `@totemsdk/act-training`, `AgentEdgeRuntime` actual-consumption handling, and a concrete `@totemsdk/qvac/training` adapter behind the neutral port (contract-tested against an injected runtime); published-package claims in prior RFC status notes require an independent registry and qualification check. The adapter is **not** a qualified native QVAC `TrainingPort`: no real-device LoRA cycle, no independent evaluation and no independently attested deployment release have been performed. The QVAC type snapshot and training surface are now pinned to `@qvac/sdk@0.24.2` (the documented v0.24 line); upstream 0.25.0 is published but removes the `rag*` surface that `@totemsdk/intelligence` still exposes, so that migration is tracked separately. RFC-047 remains Phase-0-only and no Experience package is assumed. Regression-only fixtures now live behind `@totemsdk/intelligence/training/fixtures`; the legacy root re-exports are deprecated. **Implementation existence is not qualification, and upstream capability documentation is not proof of Totem interoperability.**

**Purpose:** Make the existing Totem SDK demonstrably valuable as a governed, verifiable edge learning and model-release layer around real QVAC Fabric LoRA training. This RFC is for engineering qualification that can be shown to Tether during strategic investment discussions; it is not an investment offer or evidence that any investor has endorsed Totem. **No simulated learning is an RFC delivery milestone.**

## 1. Decision

Totem SHALL support locally trained, verifiably attributable candidate model updates using six independent top-level records: **Experience Episode, Training Collection, Training Run, Evaluation Report, Model Release, and Memory Revision**. A **TrainingExample** is an additional first-class immutable *atom* referenced by Training Collections, not a substitute for any of the six records.

Two architecture decisions are final for this RFC:

1. **Training is a governed Act, not an agent-accessible raw intelligence invocation.** An agent initiates training via a registered `EdgeActionDefinition` whose prepared descriptor and resource effects are reviewed by `GrantBoundAutonomyPolicy`. The training adapter uses an `@totemsdk/intelligence`-owned, provider-neutral `TrainingPort`; QVAC is one implementation behind that port.
2. **Training Collection and TrainingExample are independent of Experience.** A `TrainingExampleSource` can read real rights-cleared evidence from Storage Journal + `ArtifactStore`, or a future RFC-047 Experience implementation. RFC-047 Phase 0 retains its explicit possibility of concluding that no production Experience package is justified.

A model is **not** approved merely because training completed, a file hash matched, or the trainer self-reported an improvement. Certification requires independent evaluation and a separately attributable authorization decision.

## 2. Goals, non-goals and threat model

### Goals

- **End-to-end traceability:** source evidence -> exact examples -> frozen collection -> training run -> candidate artifact -> independently attributable evaluation -> authorized release -> exact inference/action provenance.
- Provider-neutral API and source-neutral datasets; no QVAC or Experience dependency in core data contracts.
- Bounded, fail-closed, durable training with at-most-once dispatch semantics, explicit uncertainty, rights checks and deterministic revocation/rollback.
- A **real QVAC Fabric LoRA training run on an actual edge device**, yielding independently measured before/after behaviour and an attributable, deployable `.gguf` adapter; no simulated training/evaluation qualifies as a delivery gate.
- Evidence of the added value of Totem around QVAC: scoped governed training, dataset integrity and rights, durable resource accounting, independently signed evaluation, signed release, rollback and optional verifiable peer distribution.
- Separate inference diagnostics (self-reported) from evaluation evidence (externally attributable and controlled).

### Non-goals

Presenting test harness outputs or unevaluated candidate weights as deployable adaptive intelligence; assuming LoRA fine-tuning of VLA, speech or image-generation models from documentation limited to LLMs; automatic unrestricted sharing of private training examples.

Machine unlearning; differential privacy; federated aggregation; secure multi-party training; universal model training support; general-purpose agent memory; a new generic ledger, crypto stack or graph database; a new Manifest wire discriminant; automatic assertion that any update improves safety; proof of the absence of undeclared/off-platform training; cryptographic proof of physical ground truth.

### Required threat model

Adversaries and failure sources: malicious or compromised data suppliers; source/label poisoning; backdoored adapter binaries; training-configuration substitution; dataset split leakage and evaluation gaming; benchmark reuse; compromised trainer or evaluator; forged provenance; content-access violations; hardware/worker crashes; lost cancellation ACKs; duplicate dispatch; stale/forged approval or revoked model releases; supply-chain attacks on base model, tokenizer, code, container, or runtime. Every stage SHALL specify its trusted principals, untrusted input fields, cryptographic commitments, failure outcomes and observable control points.

## 2A. Tether/QVAC strategic objective and precise boundary

The Tether-facing engineering proposition is: **QVAC Fabric trains LoRA locally; Totem makes the resulting learning governed, attributable, independently evaluated, deployable and optionally verifiably portable between edge devices.** Neither project should be presented as inventing the other's functionality. QVAC owns optimized native model execution and fine-tuning; Totem contributes source rights, evidence commitments, actions/authority, compute budgets, signed evaluation, release manifests, revocation and peer verification.

A qualified result requires:

1. A real supported GGUF model and QVAC worker run on identified hardware with network conditions logged.
2. Real source examples whose permissible training use is demonstrated, a frozen split and protected test holdout.
3. Native QVAC LoRA training, physical accelerator/CPU/time measurements, logged progress and an exported `.gguf` adapter.
4. Base-vs-LoRA inference with identical prompts, settings and held-out evaluation, including safety/regression measures and explicit comparison with a retrieval-only alternative.
5. A separate evaluator and signed release authorization; tested rollback and exact inference-time model provenance.
6. Optional, separately qualified peer retrieval of authorized adapter bytes using existing Holepunch/replication and fail-closed verification on the receiving device.

Avoid conflating **LoRA** (low-rank model adaptation) with **LoRa/LoRaWAN** (long-range radio). The SDK includes `edge-lorawan`, but it is not part of the QVAC model-training technique.

### 2A.1 Verified repo inventory and present gaps

| Area | Exists in SDK source | Required to qualify Tether-facing claim |
|---|---|---|
| Provider-neutral records | `intelligence/src/training/types.ts`, `canonical.ts` and `./training` exports | Real source artifacts, executed lineage and independent third-party verification |
| Governed training Act | `act-training/src/adapter.ts`, host-owned `TrainingPlan`, `intelligence:llm:finetune` | Live `TrainingPort` plugged into agent run and proof of signed authorization plus durable job settlement |
| Async accounting | `edge/src/agent-runtime.ts`, `agent-policy/src/run-state-store.ts` include actual-settlement branches | Existing Act regression matrix and real run consumption/recovery evidence |
| QVAC inference adapter | `qvac/provider.ts`, `/llm`, `/edge`, `/raw`, drift guard | Upgrade/qualify v0.24 native type surface, dedicate training lifecycle and LoRA inference loading |
| Model byte integrity | `qvac/artifacts.ts` and `replication-holepunch/qvac-artifacts.ts` verify downloaded model bytes | Verify local trained adapter output, distribute authorized adapter and enforce release-manifest checks |
| Peer transport | Existing pear/Hyperswarm, Holepunch replication and artifact store interfaces | End-to-end verified model-adapter transfer on two physical devices |
| Experience | RFC-047 Phase 0 only | Not required: Storage Journal/ArtifactStore source evidence already supports training collection composition |

**Public-package hygiene:** `packages/intelligence/src/training/index.ts` previously re-exported `createSyntheticExampleSource`, `createFakeTrainer`, `createFakeEvaluator` and `runFakeTrainingSlice` from `fakes.ts`. These SHALL NOT be presented as the production training API or as qualification evidence. They now live behind `@totemsdk/intelligence/training/fixtures`, with the legacy root re-exports marked `@deprecated` for a semver-compatible migration; `@totemsdk/intelligence/training` stays focused on stable production contracts, canonical commitments and verified adapters. **No mock trainer or evaluator should ship as the named reference implementation of RFC-077.**

**Specific integration hazard:** `qvac/src/api-snapshot.ts` classifies `finetune` as non-streaming while upstream returns a `FinetuneHandle` with `progressStream`, `result` and `requestId`; the generic provider's request lifecycle clears active tracking at initial return. The QVAC `TrainingPort` must own the long-running handle beyond the call and bridge cancellation/reconciliation independently.

Sources: Totem repository at <https://github.com/Totem-Edge/totem-sdk>; Tether QVAC documentation <https://docs.qvac.tether.io/sdk/ai-capabilities/fine-tuning/> (checked 2026-11-29).

## 3. Blocking prerequisite — General asynchronous Act correctness and actual-use settlement

**Normative owner:** [RFC-022 Amendment A](RFC-022-AMENDMENT-A-GOVERNED-ASYNC-SETTLEMENT-AND-ACTUAL-USAGE.md), a separate formal change record linked to RFC-010/011/022. This subsection states the dependency RFC-077 relies on; it does not define a second accounting or operation lifecycle.

### 3.1 Confirmed defect and scope

The original defect was that `AgentEdgeRuntime.executeAction` used `result.ok` to commit/abort despite act-core reporting `accepted` and `OPERATION_PENDING`. By 29 November the Edge runtime source contains dispatch-aware handling, `settleActual` calls and held reservations. This is a **code-level implementation finding, not independent qualification**. The RFC-022 Amendment A test matrix—including existing MAVLink/OCPP actions, SQLite and in-memory accounting, post-expiry recovery, and published-version compatibility—remains a mandatory go/no-go gate for agent-reachable training.

The historical API deficiency was that `ReservationSettlementOutcome` was only `'completed' | 'definitely-not-executed'` and grant usage did not apply actual verified consumption. Current `run-state-store.ts` now exposes an actual-settlement path that must pass ledger qualification. An operation that starts, consumes 40% of its authorization and fails must neither be falsely refunded as unexecuted nor charged 100% without an explicit conservative-accounting policy.

### 3.2 Mandatory execution result and settlement contract

The corrected governed `EdgeActionDefinition.execute` result SHALL express three separate facts:

1. `dispatchState: 'not-dispatched' | 'dispatched' | 'unknown'`;
2. `terminalOutcome: 'confirmed' | 'failed' | 'cancelled' | 'aborted' | 'unknown'` or nonterminal phase `accepted | running | cancelling | reconciling`;
3. optional trusted actual-consumption evidence for spend/fees, compute, duration and per-mandate usage, with measurement quality and immutable evidence references.

The corresponding `EdgeActionResult` exposes the operation and reservation identifiers, dispatch/terminal/phase disposition and an actual-accounting receipt or digest. `ok` alone MUST NOT drive settlement. Returned failures and throws pass through a qualified classifier. Existing synchronous actions without async metadata retain their historical behavior when truly non-ambiguous. Existing async behaviors are deliberately corrected.

| Dispatch / phase | Required ledger action |
|---|---|
| Proven not dispatched, failed/aborted or cancelled before dispatch | Release full reservation; record evidence of non-dispatch |
| Dispatched, accepted/running/cancelling | Hold reservation; no final charge or refund |
| Dispatched, confirmed | Settle verified actual; otherwise use only an explicitly approved conservative full-reserved charge |
| Dispatched, failed or cancelled after execution | Settle verified actual, release unused reserved amount and record the failure/cancellation |
| Dispatch unknown or terminal evidence incomplete | Hold for reconciliation; never presume non-execution |
| Duplicate `OPERATION_PENDING` | Retain original reservation and operation ID; do not reserve or execute again |

**Mandatory ledger vector:** reserve 1,000 accelerator seconds; independently verified terminal failed job consumed 400. Final ledger is `committed=400`, `held=0`, `released=600`, `available=600`, with executed-attempt count one and a terminal failed receipt. If actual use is not verifiable, the missing measurement is **not zero**; retain a hold or apply a preauthorized conservative full-bound policy. All mandate-usage rows and run totals must agree. Replaying the identical settlement must not change any total.

The implemented authority layer SHALL preserve and qualify its canonical `settleActual` / `settleReservation` operation with durable actual-consumption receipt, atomic run + per-mandate usage updates, idempotent settlement ID and conflict detection. The older two-outcome `commit`/`reconcileReservation` model is insufficient by itself. Receipt-only re-snapshotting is not enough.

### 3.3 Long-lived leases and recovery

The documented default reservation TTL is 60 seconds; effective configuration and renew/expiry behaviour require qualification. Training needs a policy-limited renew-before deadline, trusted lease owner/fencing and finite absolute maximum. A heartbeat proves coordinator liveness, not execution outcome. An expired unsettled reservation becomes `unknown` with budget held; do not call `commit()` after expiry. Upon authenticated terminal evidence use the reconciliation/actual-settlement path, even if the reservation is past TTL. If the outcome remains uncertain beyond the bounded reconciliation window, hold it for explicit operator reconciliation; never automatically release or redispatch.

Cancellation follows `accepted -> running -> cancelling -> cancelled | confirmed | failed | unknown`. A cancellation request is nonterminal. The evidence hierarchy must not equate absent logs, a stopped process or a missing checkpoint with definite non-execution. `unknown` operational status must remain reconcilable even if an existing store represents `unknown` as a terminal status.

### 3.4 Prepared-command binding and dependencies

The canonical authorized action MUST bind the immutable prepared training descriptor digest, resource envelope, run/step identity and reservation, with a versioned digest that does not silently alter existing signed semantics. The existing reservation `actionDigest` currently stores a nonce; that is not proof that the prepared command was committed. Correlate operation and reservation durably before external dispatch, without assuming independent stores share atomic transactions.

**No training job is agent-reachable until Amendment A passes its regression matrix.** That matrix includes legacy sync compatibility; `ok:true` + accepted hold; `OPERATION_PENDING` hold; known-executed failed and cancelled partial settlement; lease expiry and later reconciliation; crash/restart; duplicate replay; and all existing act-mavlink mission and act-ocpp session actions. Tests must assert committed, held, released and per-mandate amounts, not only return codes.

## 4. Package boundaries and dependency rules

| Owner | Contract / responsibility |
|---|---|
| `@totemsdk/intelligence/training` (implemented contracts) | `TrainingExample`, `TrainingCollection`, `TrainingRunDescriptor`, `TrainingPort`, `EvaluationTask`, `EvaluationReport`, `ModelReleaseDescriptor` and neutral refs; may depend on `@totemsdk/storage` for `ArtifactRef`, never on agent-policy, edge, act-core, QVAC or Experience |
| `@totemsdk/agent-policy` | Typed `ComputeEffects` in `StepEffects`, `RunLimits.compute`, enforceable ceilings and usage reservation/reconciliation; it already depends on intelligence, so reverse dependency is prohibited |
| `@totemsdk/edge` | Governed action dispatch, operation-specific capabilities, truthful async outcome and durable reservation context; separate hardening for simple `createEdgeRuntime` |
| `@totemsdk/act-core` | Reuse `DeviceOperationStore`, `FailureMode`, `OperationLifecycle`, `AsyncOperationSupport` as far as compatible; extract a neutral core only if demonstrated necessary, preserving device adapters |
| `@totemsdk/act-training` (implemented governed adapter) | Prepare/validate training act; derive effects; bind to provider-neutral `TrainingPort`; bridge durable operation and reservation lifecycle; **no QVAC dependency** |
| `@totemsdk/qvac` | Concrete `TrainingPort` adapter; native fine-tuning, request IDs, progress, cancellation, artifact export; no independent authority or source history |
| `@totemsdk/storage` / `proofgraph` | Journal, CAS, immutable content-addressed bytes, existing relationship vocabulary; no replacement engines |
| `@totemsdk/identity` / `proof` / `wots-lease` | Issuer/evaluator identity, attestations and signing-key budget |
| `@totemsdk/manifest` | No fifth Manifest type in this RFC. Existing `EdgeServiceManifest` MAY advertise a release descriptor reference; it is not the release itself |
| `@totemsdk/replication` / `replication-holepunch` | Optional authorized artifact transport. Replication `DatasetDescriptor` is a replication envelope, not a training dataset manifest |
| RFC-047 Experience implementation, if ever approved | Optional `TrainingExampleSource`, with no reverse dependency |
| Future memory subsystem | Separate, revisioned mutable beliefs; references exact model/episode inputs without editing immutable Episode records |

`TrainingPort` and `TrainingExampleSource` MUST be structural, provider-neutral ports. Training evidence and evaluation independence must work with the live QVAC training adapter and real held-out inference, regardless of its provider-neutral API.

### 4.1 Capabilities and both Edge policy paths

Agent-facing `train:start` (exact action naming fixed in implementation) is a registered governed action requiring `intelligence:llm:finetune`, **not** `intelligence:llm`. `hasIntelligenceOperationCapability(set, domain, op)` MUST check the required operation explicitly: the domain-level capability SHALL NOT imply permission to train. `EDGE_INTELLIGENCE_CAPABILITIES` continues to enumerate domain capabilities; operation capabilities are a distinct supported catalog. Inference permissions must not expand by wildcard parsing.

Two entry points, two required protections:

1. **`AgentEdgeRuntime`:** use `EdgeActionDefinition` + `GrantBoundAutonomyPolicy.authorizeAndReserve`, immutable prepared-command binding and computed effects.
2. **Simple `createEdgeRuntime` / `intelligence:invoke`:** keep provider-compatible dispatch but validate `(domain, op)` and check an operation-scoped capability. `EdgePolicyPort.check` presently receives `{ action, subject, context, proposal? }`, not `payload.domain/op`. Extend it with a runtime-derived sanitized operation descriptor when necessary; caller-supplied context never constitutes authority. Alternatively, reject all mutating/training operations from this simpler path unless a trusted host explicitly enables a governed bridge. Tests SHALL prove there is no bypass.

Direct QVAC/provider interfaces are privileged host APIs, not agent-facing grants. Internal APIs are not security boundaries by themselves; the host MUST keep provider access out of untrusted agents' reach.

## 5. First-class TrainingExample contract

The following is illustrative: fields, casing, codecs and hash vectors become normative at **G0**, prior to implementation.

```ts
interface TrainingExampleV1 {
  schema: 'totem:training:example/v1';
  exampleId: string;                  // domain-separated digest of canonical body sans ID
  task: { taskId: string; schemaRef: ArtifactRef; schemaVersion: string };
  sourceRefs: readonly string[];      // immutable episode/journal/source commitments
  inputs: readonly {
    modality: string;                 // e.g. text/rgb/depth/imu/telemetry
    artifactRef: ArtifactRef;
    mediaType: string;
    encoding: string;
    shape?: readonly string[];        // exact dimension strings
    units?: string;
    clock?: { clockId: string; fromTicks: string; toTicks: string; uncertaintyNs?: string };
    calibrationRef?: ArtifactRef;
  }[];
  target: { kind: 'text' | 'class' | 'action' | 'trajectory'; artifactRef: ArtifactRef };
  label: {
    sourceRef: string;
    epistemicStatus: 'observed' | 'inferred' | 'verified' | 'disputed';
    confidence?: string;              // canonical decimal; NOT an implied probability
  };
  outcome: 'success' | 'failure' | 'unknown' | 'unsafe';
  outcomeEvidenceRefs: readonly string[];
  supportingEvidenceRefs: readonly string[];
  counterEvidenceRefs: readonly string[];
  labelDisagreement?: {
    conflictingLabelRefs: readonly string[];
    resolutionRef?: string;
  };
  transformDigest: string;            // exact preprocessing implementation/config
  rightsRef: ArtifactRef;
  redaction: { status: 'none' | 'redacted' | 'restricted' | 'unknown'; policyRef?: ArtifactRef };
  attestationRefs?: readonly string[];
  qualityFlags: readonly string[];
  split: 'train' | 'validation' | 'test' | 'excluded';
}
```

Example IDs bind the split; reassigning an example creates a new immutable example record and must still pass cross-collection leakage checks on underlying source/artifact fingerprints. Every referenced artifact SHALL be digest verified. `unknown`, `disputed`, incomplete or `unsafe` examples SHALL not silently be labelled success. Unknown required fields or unrecognized semantic enum values FAIL CLOSED at this schema version; explicitly versioned namespaced extensions can be added by a successor schema. Canonical encoding uses Totem's established codec/canonical hash with a distinct `totem:training:example/v1` domain separator; unknown-field handling and test vectors are part of G0.

### 5.1 Outcome disagreement vector

Evidence-disagreement case: motor controller reports pickup success; independent camera evidence shows object dropped. Preserve both claims and evidence, mark `labelDisagreement`, and fail quality eligibility (or mark `disputed`/`excluded`) until an attributable resolution occurs. **A device's own success receipt is not automatically a verified ground-truth label.**

## 6. Immutable Training Collection and split protocol

The collection body SHALL include:

- `collectionId`, schema/canonicalization version, ordered example refs or deterministic Merkle root (define sorting, duplicates and proofs), and source-snapshot journal windows/commitments;
- selection-rule parameters and selection code digest; selection time and composer identity/attestation;
- train/validation/test/excluded membership commitments and immutable exclusion reasons;
- split policy: group-by-site/device/session, non-overlapping temporal windows, near-duplicate policy/thresholds, label/source contamination checks, and benchmark reuse/freshness policy;
- rights and consent/use-grant references, permitted purpose, retention policy, restricted-disclosure policy and provenance;
- quality/coverage report commitment: class and label distributions, modalities and coverage, missing/contradictory labels, duplicates, near-duplicates, exclusions, and source diversity;
- independent test-holdout precommit reference, with the exact precommit timestamp/event and policy/threshold digests.

### 6.1 Required ordering and entitlement

The **evaluation holder** SHALL commit the held-out selection, evaluation task/harness and pass thresholds **before** the trainer selects the training examples or begins its training run. This may be a separate sealed holdout commitment linked later into the complete collection. A committed public root must not disclose restricted test bytes.

The trainer obtains only allowed `train` and explicitly allowed `validation` refs, through a workspace/content gate scoped to those partitions. Held-out bytes are in an isolated `ArtifactStore` namespace controlled by evaluator-held credentials and, where appropriate, encrypted. Separation is enforced below any provider call, not solely by advisory conventions. No trainer-controlled path may export raw held-out examples. Evaluator raw outputs also require restricted access/redaction since outputs can leak test content or PII.

Time-series groups cannot be randomly split by adjacent samples. Site/device-level holdouts are required when generalization to unseen sites/devices is the evaluation claim. Hash duplicate and similarity checks are required across train, validation and test. Reusing a certification benchmark across multiple releases requires an explicit rotation/freshness policy, with exposure tracked and reported. Lack of coverage or leakage checks prevents independent certification.

The collection commitment attests to **declared membership**, not the absence of additional undisclosed model training.

## 7. Training Run and provider-neutral TrainingPort

### 7.1 Training run records

- **Immutable descriptor** created before dispatch: `runId`, base-model ID and digest, frozen collection digest, training partition refs, task contract, code/container digest, environment and dependency lock digests, provider ID and version, hyperparameters, determinism/seeds, accepted resource envelope, output policy, retention policy, rights checks, and prepared-command digest.
- **Append-only job status:** `prepared`, `reserved`, `dispatched`, `accepted`, `running`, `cancelling`, `reconciling`, `confirmed`, `failed`, `cancelled`, `unknown`; include event sequence, timestamps, authenticated source and reconciled worker/request identifier. `unknown` is a truthful unresolved *reporting* disposition but does **not** free a reservation, block later reconciliation, or authorize automatic retry. The existing `isTerminalOperationStatus()` handling of `unknown` must be reviewed and corrected if it prevents required reconciliation.
- **Immutable terminal record** separately commits output adapter digest/ref (if produced), actual metered resource use (or declared measurement gaps), diagnostics, failure/cancel evidence and references the immutable descriptor. Failed/cancelled/unknown are first-class outcomes; a run may produce no model artifact.

The run's output digest cannot be part of the original immutable prepared descriptor because it does not yet exist. Training diagnostics (loss curves, self-reported metrics) must not be represented as independent evaluation.

### 7.2 Port boundary

```ts
interface TrainingPort {
  readonly providerId: string;
  capabilities(): Promise<TrainingCapabilityReport>;
  prepare(request: TrainingRequest): Promise<PreparedTrainingJob>;
  start(prepared: PreparedTrainingJob, idempotencyKey: string): Promise<TrainingStartOutcome>;
  inspect(jobRef: string): Promise<TrainingObservation>;
  cancel(jobRef: string): Promise<TrainingCancelAcknowledgement>;
  progress?(jobRef: string): AsyncIterable<TrainingProgressEvent>;
  // No generic resume(): checkpoint recovery must be explicitly supported and versioned.
}

interface TrainingExampleSource {
  snapshot(query: SourceSelection): Promise<SourceSnapshotRef>;
  resolve(ref: SourceExampleRef): Promise<SourceExampleWithEvidence>;
}
```

These illustrative interfaces do not imply that a provider supports all methods: `inspect`, progress, cancellation and recovery capabilities SHALL be discovered truthfully; required missing features may block unattended jobs. A start result `accepted` means the provider accepted work, **not** completed training. Provider handles and request IDs must outlive initial `invoke` return until terminal reconciliation.

#### 7.2.1 Provider neutrality

`TrainingPort` is generic and provider-neutral by design: it is defined in `@totemsdk/intelligence/training`, not in QVAC, and `@totemsdk/act-training` depends only on the port. QVAC is the **first** real implementation, not an architectural dependency:

```
Agent / Application
        ↓
@totemsdk/act-training
  (governed authorization,
   compute budgets, settlement)
        ↓
Generic TrainingPort
        ↓
 ┌────────────┬──────────────┬─────────────┐
 │ QVAC       │ Axolotl      │ Other       │
 │ Training   │ Training     │ Training    │
 │ Adapter    │ Adapter      │ Backend     │
 └────────────┴──────────────┴─────────────┘
```

`TrainingCapabilityReport` SHALL describe the backend's **actual** capabilities—supported model formats and quantizations, LoRA/QLoRA support, accelerator requirements and classes, checkpoint save/resume evidence level, cancellation mode, progress mode and output artifact formats—not merely a generic list of operation names. Missing or unknown capabilities are reported as such, never inferred from upstream documentation.

### 7.3 QVAC production integration — mandatory

A concrete `createQvacTrainingPort` implementation (name provisional) SHALL ship in `@totemsdk/qvac/training`, depending on the provider-neutral `@totemsdk/intelligence/training` contract. `@totemsdk/act-training` SHALL NOT import QVAC. The provider SHALL use the real QVAC Fabric `loadModel -> finetune -> exported .gguf LoRA adapter -> completion({ modelConfig: { lora: ... } })` lifecycle and, at shutdown, `unloadModel`. A report that stops after `finetune().result` without loading and using the adapter does **not** qualify.

The existing `@totemsdk/qvac/llm` wrapper uses `finetune: QvacOp<Record<string, unknown>, FinetuneHandle>` and `qvac/src/api-snapshot.ts` marks it non-streaming. The generic provider clears `activeRequests` and upstream-request tracking when the initial invocation returns. A returned `FinetuneHandle` can still represent an ongoing job. Therefore a dedicated training adapter SHALL own a durable job record, preserve the upstream `requestId`, stream training progress, await/observe `handle.result`, direct cancellation to the correct upstream job and reconcile the terminal outcome. **Do not reuse the generic inference request lifecycle as a long-running training lifecycle.** Test provider cancellation after the initial handle has been returned.

**Version drift:** Vendored signatures, `QVAC_API_SNAPSHOT` and the drift audit are now reconciled to `@qvac/sdk@0.24.2` — including the real `FinetuneRunParams` / `FinetuneResult` shapes, overloaded `finetune` (run returns a handle; pause/cancel/getState return a promise) and the streaming `progressStream`. The snapshot records a supported `0.24` track; upstream 0.25.0 removes the `rag*` ops still used by `@totemsdk/intelligence`, so that is a separately planned migration, not a silent bump. A real run still requires pinning the wheel/npm version, worker binary digest, runtime backend and host platform. Keep the legacy shim only insofar as compatibility tests justify it. **A v0.24 feature does not exist in Totem until the adapter invokes and verifies it.**

**LoRA model constraints:** Fine-tuning in current QVAC docs is for supported llama.cpp-compatible GGUF language models with architecture and `general.file_type` constraints. The initial known documented combination is `QWEN3_600M_INST_Q4` using `Q4_0`. Compatible quantizations cited by v0.24 include F32/F16/Q4_0/Q8_0/TQ1_0/TQ2_0; most Q4_K_M, Q6_K and UD registry defaults do not qualify merely because inference works. Record the GGUF metadata check and the actual model digest before training.

**Data formatting:** Use actual rights-cleared `train.jsonl` instruction examples (messages roles) for SFT with `assistantLossOnly: true`, or actual text for causal training. A deterministic converter must record the byte-exact exported file hash and transformation code digest against the frozen Training Collection. Do not confuse QVAC's in-training validation file with Totem's independently sealed certification holdout. Explicitly set/check `options.contextLength`; QVAC docs say overlength SFT rows are skipped, so the exporter must reject unexpectedly truncated/omitted data and report eligibility counts before dispatch.

**Training settings:** A real benchmark SHALL record LoRA target modules, rank/alpha where supported, learning rate, epochs, context length, batching, quantization, device backend, seeds, checkpoint interval, output directory, model and dataset digests. The output `.gguf` LoRA file SHALL be read, hashed, registered through the existing Storage/`ArtifactStore` integrity bridge, and independently loaded for inference.

**Pause/resume:** Current v0.24 documentation shows `checkpointSaveSteps`, `checkpointSaveDir`, and `finetune({ operation: 'pause' })` / `finetune({ operation: 'resume' })` with the original parameters. This supersedes the earlier unsupported blanket claim that QVAC cannot resume training. Totem SHALL verify checkpoint correctness, adapter-output equivalence tolerance, pause/continue and cancellation on a selected real worker before declaring them supported. Resume following process death, device reboot or lost durable state is **not** established by documented orderly pause/resume alone; uncertain re-dispatch remains forbidden.

**Live outcome:** Training is complete only on a verified terminal QVAC outcome and a digest-verified `.gguf` adapter. Model improvement is not assumed: an independent evaluator must show the selected candidate passes precommitted thresholds compared with the unmodified base and current approved model.

Current upstream reference: <https://docs.qvac.tether.io/sdk/ai-capabilities/fine-tuning/> (v0.24 documentation checked 2026-11-29).

## 8. Compute effects, leases and signing budgets

`StepEffects.compute` and `RunLimits.compute` belong in `agent-policy` (or a genuinely neutral effects-only module), never in `intelligence` importing `agent-policy`. Compute envelopes are **resources**, not financial costs. `StepEffects.spends`/`fees` remain the sole financial effects representation.

```ts
interface ComputeEffect {
  resourceId: string;                // approved named host/resource pool
  maxWallSeconds: string;
  maxCpuSeconds: string;
  maxAcceleratorSeconds?: string;     // GPU/NPU/TPU class, with declared class ID
  acceleratorClass?: string;
  maxMemoryBytes: string;             // peak resident allocation
  maxDiskBytes: string;
  maxNetworkBytes: string;
}

interface ComputeConsumption {
  resourceId: string;
  observedWallSeconds?: string;
  observedCpuSeconds?: string;
  observedAcceleratorSeconds?: string;
  observedPeakMemoryBytes?: string;
  observedDiskBytes?: string;
  observedNetworkBytes?: string;
  measurementStatus: 'measured' | 'estimated' | 'unknown';
  meteringEvidenceRefs: readonly string[];
}
```

Canonical quantities are non-negative base-10 integer strings in the indicated units, with explicit rounding and max-safe-range rules in the G0 vectors. The resource ID and accelerator class prevent a budget for one host or device class being misapplied to another. Time is seconds (not milliseconds) in committed effects; platform timestamps and lease deadlines are integer epoch milliseconds. Host enforcement needs appropriate worker limits/cgroups or OS/hardware measures; reporting a theoretical bound without enforcement is insufficient to claim a hard ceiling. Unavailable metering is recorded as `unknown`, never zero. Do not use a token cost as a substitute for compute limits.

Reserve worst-case authorized concurrent consumption and settle terminal **verified actuals** through RFC-022 Amendment A. The trusted `ComputeConsumption` measurement is an input to the shared `ActualConsumptionV1` accounting contract; it is not a second ledger. If 1,000 accelerator seconds are reserved and a failed job used 400, the shared authority must commit 400, release 600 and record the failure. No budget is released on an unknown job. Run totals and every linked grant-usage row must change together, with an idempotent settlement digest. Do not represent provider-reported progress as independently metered consumption.

**Signing budget:** estimate required attestation/receipt boundaries and reserve WOTS leases through the established key-use system. Do not sign every training step, sensor sample or token. If mandatory evidence signing cannot be completed under authorized signing budget, deny training start or promotion as applicable. A release cannot be approved or promoted without required signed evaluation and approval evidence. A signature verifies attribution/integrity, not model quality.

## 9. Independent Evaluation Task and Report

### 9.1 Evaluation Task

The evaluator SHALL use a sealed, versioned task contract specifying task/input distribution, expected labels, compatibility limits, target metrics and aggregation, sample size and statistical method, confidence/uncertainty, safety and abstention suites, performance/resource budgets, baseline rules, allowable missingness, contamination checks, and pass/fail thresholds. The task and held-out commitment are fixed before training-data selection (see §6.1).

### 9.2 Independence

A release labelled **independently certified** requires a distinct accountable evaluator identity and signing/attestation key, with authorization independent of the training principal, independently controlled test data, and a harness whose digest is not replaceable by the trainer. Mere different process IDs do not establish independence.

`self-evaluated` offline reports MAY exist but MUST NOT be relabelled independently certified. For certified release gates, missing evidence fails closed.

### 9.3 Report

The immutable report SHALL bind evaluator identity and signed attestation/proof reference, exact candidate and current active release digests, naive baseline ID, held-out root, task/harness/environment/version digests, seed policy, precommitted thresholds, sample sizes, raw-output commitments, metrics, confidence intervals, resource measurements, contamination/near-duplicate checks, safety/abstention outcomes and an explicit pass/fail/insufficient-evidence disposition.

Compare **candidate vs active release vs naive baseline on the same held-out set and harness**. Training loss is not evaluation evidence. Raw outputs stay in access-controlled/redacted artifacts, with digest commitments and rights-bound retention. Evaluation attestation and report digest MUST be inputs to the *authorization decision itself*, not attached only after a model release is created.

## 10. Model Release descriptor and verification

### 10.1 Explicit P0 decision: separate signed release descriptor

`@totemsdk/manifest` currently has a closed four-type union (`app`, `capability`, `dapp`, `edge-service`) and wire discriminants `0x01`–`0x04`. This RFC SHALL **not** add a fifth manifest family. Instead the release body is a separate domain-separated, versioned, immutable `ArtifactStore` object, signed/attested by existing Proof/Identity machinery; existing manifests MAY advertise the release digest through a compatible existing field or other existing discoverability channel, but MUST NOT pretend it is a native `SignedManifest` type. Any new discovery field must be separately checked for compatibility.

### 10.2 Required release body

- `schema: 'totem:model:release/v1'`; `releaseId` as digest of canonical body sans ID/signature; issuer identity and signer role;
- exact base-model, adapter, tokenizer and model/inference-config digests; compatible runtime/provider versions and hardware/device classes;
- Training Run terminal record, frozen Training Collection, Evaluation Reports and independent classification; declared capabilities, limitations, safety boundaries, permitted uses and deployment constraints;
- approval decision, mandate and signing/attestation proof references; *approval digest bound to evaluation report digest*;
- `previousReleaseId`, `supersedes`, rollback target, revocation reference/authority and declared revocation status snapshot; release-pointer update policy and audit information;
- schema/canonicalization version, issue time and expiry/refresh policy where applicable, with explicit availability/freshness semantics.

### 10.3 Remote verifier recipe (mandatory conformance)

1. Fetch immutable release descriptor and validate schema, canonical digest and issuer identity.
2. Verify issuer signature/attestation chain, key validity/lease requirements and authorization mandate.
3. Resolve and verify Training Run descriptor and terminal record, Training Collection root, provenance and rights eligibility.
4. Verify evaluator identity, key/status, signed Evaluation Report and harness/held-out commitments; enforce required independence and non-revocation.
5. Fetch and digest-verify base model, adapter, tokenizer and config; check provider, device, memory and runtime compatibility.
6. Resolve current revocations/quarantines, freshness conditions and deployment constraints. Fail closed on unknown required evidence.
7. Apply governed atomic active-release pointer change and retain a verified known-good rollback target; record the exact release used for subsequent inference and actions.

Verification of a content-addressed artifact proves **bytes**, not safe behaviour; a signed report proves attribution, not the evaluator's infallibility.

### 10.4 Revocation and rollback

States SHALL distinguish `candidate`, `shadow`, `canary`, `active`, `quarantined`, `revoked` and `superseded`. Promotion policies predeclare safety regression thresholds, functional deterioration, resource violations, missing evidence, canary rollback conditions and operator revocation. The deployment pointer update is durable, atomic and authority-bound; a failed promotion must not leave the pointer referring to an unverified candidate. Canary failure and revocation restore an approved compatible previous release or place inference in a defined safe/unavailable state, never an arbitrary fallback.

Revocation changes **future eligibility**; it does not retroactively erase historically valid attributed proofs/actions. Historical inference is flagged as originating from a now-revoked release. ProofGraph relationships (`derived_from`, `references`, `supports`, `revision_of`, `supersedes`, `revokes`, `contradicts`, `conflicts_with`) identify dependent collections/runs/releases for quarantine. This is **lineage tracing, not machine unlearning**. Affected artifacts may need withdrawal and retraining.

### 10.5 Inference-time provenance

Every governed model-produced action MUST bind the exact release ID, base/adapter/tokenizer digest (or the signed release's committed versions), relevant inference parameter digest, input evidence actually consumed, and available output/action artifact refs. RFC-047 model-action Episodes MAY reference these fields when Experience exists. Lack of evidence must be recorded as `unknown`/absent, not reconstructed from a mutable current-release pointer.

## 11. Data rights and restricted evidence

Rights are evaluated at source acceptance, collection freeze, trainer access, evaluation access, artifact export and release promotion. Record use purpose, data owner/controller authority, consent/licence or alternative lawful basis where applicable, disclosure constraints, retention/deletion expectations, permitted derivation and geographic/site restrictions where relevant. Redact personal/sensitive information before irreversible sharing wherever required. Neither a hash nor immutable Episode authorizes indefinite retention, training use or replication.

Quarantine must support per-example or per-source invalidation and dependency traversal. Content-addressed bytes can be deleted or withheld while historical digests/tombstones remain, subject to applicable law and policy; do not promise simultaneous indefinite immutable availability and unqualified deletion rights. Confirmed revocation does not remove contributions already encoded into weights. Quarantine downstream model releases, and require appropriate withdrawal/retraining decisions.

## 12. Real QVAC delivery programme and conformance

The implementation programme SHALL reuse the already landed Totem training contracts and governed Act code. **There is no training milestone based on simulated training or evaluation.** Deterministic contract/unit tests remain necessary for integrity but do not satisfy any model-quality, hardware or integration qualification gate.

**Prerequisite A — RFC-022 Amendment A regression qualification:** independently verify source-landed dispatch/actual-settlement behaviour and publish the required dependency-ordered packages (`agent-policy` -> `edge` -> `act-core` -> `act-mavlink`/`act-ocpp`), honoring `check-upstream-published`. Evidence SHALL include all six legacy MAVLink/OCPP asynchronous operations, recovery/expiry, partial consumption, idempotence and synchronized grant/run-state accounting. No agent can launch training until this is qualified.

**M0 — Current SDK evidence freeze:** review actual `@totemsdk/intelligence/training` V1 types and record commitments, `@totemsdk/act-training` plans/adapter, `AgentEdgeRuntime`, agent-policy compute accounting, qvac invocation and artifact bridge, replication-holepunch and the RFC index. Remove regression-only simulation utilities from the public production entry point with compatibility/migration handling. Preserve existing published contracts; document actual packages, versions, export gates, tests, versioned API gaps and regression risk. The manifest currently declares 77 packages.

**M1 — Live upstream QVAC compatibility:** pin a current supported QVAC SDK/worker (verify v0.24 behaviour on chosen host), update typed training API surface and drift gate, select a proven fine-tunable GGUF, and ship `@totemsdk/qvac/training` implementing the existing neutral `TrainingPort`. Require a measured, live `finetune` call, a persistent job handle and a real adapter artifact. *Status: the typed training surface, capability report and drift gate are reconciled to `@qvac/sdk@0.24.2`; the live worker, fine-tunable GGUF selection and real adapter artifact remain open.*

**M2 — Real, consented dataset collection:** source domain-labelled examples from authorized field activity, engineering records or other licensed data; keep any restricted evidence local. Freeze `TrainingExample` and `TrainingCollection` commitments; produce a quality/coverage report, SFT JSONL export with row validity checks and immutable code/data digests. Independent evaluator seals certification holdout before selection.

**M3 — Governed edge LoRA run:** issue scoped `intelligence:llm:finetune` authorization, prepare/commit plan and effects, reserve time/CPU/accelerator/energy where measurable and WOTS signing budget, start real QVAC training on actual device hardware, stream progress and checkpoint/pause if verified, then settle recorded actual consumption. Exercise cancellation/restart failure safely without duplicate jobs.

**M4 — Real independent evaluation:** reload same base model with and without the trained `.gguf` LoRA adapter; run the identical evaluator-controlled held-out set and harness for base, candidate and active release. Report exact-match/task score, confidence, abstention and safety, resource costs and contamination checks. Evaluation report signing and approval are required; training loss alone is not evidence.

**M5 — Real deployment/rollback:** publish a separate signed Model Release descriptor with base+adapter digests and evaluation/approval links; verify it on a second runtime when available; run actual inference with `modelConfig.lora`, bind release provenance in a governed action/report, canary and rollback to verified base or previous release. No success claim if the adapter has never been loaded for inference.

**M6 — Reproducible Tether technical dossier:** deliver recorded commands, source commits, exact npm/worker/model checksums, hardware specification, OS and GPU/accelerator backend, datasets with rights-redacted manifests, training curves, measured runtime/memory/energy, evaluation CI and paired base/LoRA outputs, signed proof/authorization and rollback trace, plus a candid remaining-gaps table. Re-run on a second physical target if claimed portable.

**M7 — Optional peer delivery through the existing Holepunch/Hyper infrastructure:** share only an authorized adapter descriptor and verified bytes via the already available replication/Holepunch layers; have a receiving node verify content hash, issuer, evaluation attestation, rights, compatibility and revocation before inference. Peer distribution is a separate qualification claim, not proof of distributed training, federated learning or full QVAC swarm interoperability.

RFC-047 Experience remains a non-blocking optional adapter. Future VLA model execution may generate input/action provenance, but the initial LoRA claim is **language-model fine-tuning only** unless upstream explicitly demonstrates and Totem independently qualifies another model family.

### 12.0 Investment diligence demonstration (proposed use case)

Demonstrate an offline field-inspection assistant using genuine, appropriately authorized maintenance/inspection observations and expert-reviewed findings. Existing Totem edge ports capture provenance; Storage preserves source evidence; a QVAC language model generates a structured inspection summary; on-device LoRA improves a defined report/extraction behaviour relative to the identical unmodified base; an independent evaluator measures that difference; Totem's authority decides whether the adapter may be deployed. A second edge peer may receive and verify the released adapter. The application shall remain usefully functional without peer connectivity; any externally fetched data must be separately accounted for.

This case tests **model adaptation, not just retrieval**: include a QVAC RAG-only baseline, an unadapted base baseline and the adapted base+LoRA model on the same evidence/task, so the investor can see which improvement comes from LoRA, which from RAG and which from Totem governance. Keep physical control outputs in suggestion/review mode unless separately qualified through Act.

Only real measurements may be included in pitch materials; no speculative improvement, throughput, power saving, privacy guarantee or device portability should be described as demonstrated.

### 12.1 Mandatory golden and adversarial test vectors

1. Same canonical example -> identical digest; single altered label/evidence/split/rights/transform byte -> digest mismatch; unsupported schema or unknown semantic field rejects.
2. Collection ordering, repeated example IDs, tampered exclusion, changed split and altered composer quality report detected.
3. Held-out seal and thresholds predate training example selection; train principal cannot read held-out bytes; temporal/site/device overlap and near-duplicate/benchmark-canary contamination fail certification.
4. Controller reports success while camera reports failure -> `labelDisagreement`; cannot silently promote as verified success.
5. Completion-only agent grant cannot initiate fine-tuning through **either** `AgentEdgeRuntime` or simple `Edge`; direct provider API is host-only.
6. Prepared Training Run descriptor or compute envelope swapped after authorization -> execution denied.
7. `accepted` does not commit; `OPERATION_PENDING` does not abort; `unknown` holds; confirmed cancellation requires terminal evidence; known-executed failure settles verified actual consumption (1,000/400/600 ledger vector, including mandate rows) rather than full reserved or zero. Post-expiry terminal settlement uses recovery, not `commit()`.
8. Duplicate ID + crash after dispatch: no second training run; missing worker record => `unknown`; lease expiry never releases uncertain work.
9. Multi-hour heartbeats/renewals stop at absolute approved ceiling; overrun terminates or quarantines according to declared enforcement policy; missing metering cannot become zero.
10. Lease exhaustion, mandatory signer unavailability, storage failure and revoked/expired evaluation => fail closed before start/promotion as relevant.
11. Real QVAC-produced LoRA candidate evaluated against active and naive using the same sealed harness; evaluator identity not trainer identity for independent classification; report signature/commitment tampering fails.
12. Model Release signature, code/env/base/adapter/tokenizer/collection/evaluation digest tampering fails; incompatible hardware rejected.
13. Shadow/canary regression forces authorized rollback; prior release remains verifiable; stale or revoked active pointer denied.
14. Quarantine one poisoned example -> identify affected collections/runs/releases; historical actions retain attributed but revoked release identity.
15. RFC-022 Amendment A proves existing `act-mavlink` `flight:startMission`/`hold`/`returnToLaunch`/`land` and `act-ocpp` `charging:startSession`/`stopSession` semantics, SQLite/in-memory ledger balances, crash/restart idempotence and synchronous compatibility. Training must not bypass that release gate.
16. Dependency graph and package export gates pass; no `intelligence -> agent-policy` import, `act-training -> qvac` import, or `experience` package dependency.

### 12.2 Release-blocking assertions

- **No job dispatch without** a valid immutable descriptor, authorized scoped capability, durable operation/reservation identity, sufficient resources, allowed data rights and required evidence/signing capacity.
- **No independent certification without** precommitted held-out isolation, attributable evaluator, signed test report and precommitted acceptance thresholds.
- **No promotion without** a valid, nonrevoked evaluation and an authorized, durable rollback-capable release-pointer operation.
- **No automatic retry** of uncertain executions, and **no claim** that source lineage guarantees absence of poisoning or undisclosed training.

## 13. RFC and repository hygiene

- RFC-077 owns **new** adaptive intelligence lifecycle requirements. Do **not** reopen RFC-006 as if its previously landed phases had not shipped. Add a one-line forward pointer/status note to RFC-006 and a cross-reference in RFC-047 without altering its Phase-0 kill criterion.
- Record general async Act correctness in **RFC-022 Amendment A** as a separate formal behaviour change linked from RFC-010/011/022. It needs its own PR, published dependency-ordered release, ledger regression proof, qualification registry update and consumer migration note **before** RFC-077's governed training actions.
- Regenerate RFC index, metadata, MCP index if packages/exports change, package manifests, documentation and dependency graph checks per existing repository gates.
- Keep the source in plain Markdown, with terminal-friendly tables and code blocks; no Mermaid-generated CSS or vendor marketing as normative protocol language.

## 14. Open implementation questions (not open architectural decisions)

1. Which minimal additive typed property best commits the prepared descriptor into the existing canonical agent action and persisted reservation without breaking historical signatures/digests?
2. Where should the common asynchronous result/reconciliation adapter be refactored so `act-mavlink`, `act-ocpp` and `act-training` share its semantics without regressing industrial operation contracts?
3. Which tested durable settlement-intent and idempotent replay protocol applies if operation and run state stores use different backends? RFC-022 Amendment A already requires atomic run + mandate updates where they share SQLite, and fail-closed recovery otherwise.
4. Which pinned QVAC v0.24-compatible SDK/worker/build and physical target provide verified LoRA progress, inspection, pause/resume, cancellation, crash recovery and adapter reloading?
5. What are the evaluator policy, real-device hardware enforcement mechanisms and evidence-retention rules for the first QVAC LoRA qualification run?

**Decision rule:** qualify the existing governed Act and training contracts, then immediately implement and verify the live QVAC LoRA `TrainingPort` and a real rights-cleared dataset/evaluation on real edge hardware. **No simulated training run or simulated evaluator can satisfy a milestone.** Report all performance and certification claims only after independently reproduced evidence exists.
