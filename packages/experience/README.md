# @totemsdk/experience

Experience Spine (Phase 1, thin) — typed activity, physical time alignment, control origin, and an **independently verifiable Episode commitment** over a bounded `@totemsdk/storage` Journal interval.

## Scope (normative, per RFC-047)

This package owns **only** the domain semantics that the existing packages do not:

- typed activity (`observation`, `human-control-input`, `inference-reference`, `decision-reference`, `authorization-reference`, `action-state-transition`, `verification-reference`, `intervention`, `recording-gap`, `model-action`, `action-chunk`);
- physical time alignment (clock domains, uncertainty);
- control origin (human-demonstration / teleoperation / autonomous / scripted / simulation / mixed / unknown) and environment (real / simulated / hybrid / unknown);
- Session/Episode composition and interval sealing/verification.

It does **not** implement a recorder, graph, blob store, authority, decision receipt, or training/evaluation engine. Ordering is delegated to `@totemsdk/storage/journal`; relationships to `@totemsdk/proofgraph`; evidence bytes to ArtifactStore.

Episode verification is ProofGraph-free.

## API

```ts
import { createJournal, MemoryStore } from '@totemsdk/storage';
import { sealEpisode, verifyEpisode } from '@totemsdk/experience';
import type { ExperienceActivity } from '@totemsdk/experience';

const journal = createJournal<ExperienceActivity>(new MemoryStore(), {
  namespace: 'totem_journal:session-1:',
  requireAckMode: 'volatile',
});

await journal.append({
  kind: 'observation',
  clock: { clockDomainId: 'clock.wall', at: Date.now() },
  controlOrigin: 'human-demonstration',
  environment: 'real',
});

const episode = await sealEpisode(journal, {
  journalId: 'session-1',
  sessionId: 'session-1',
  fromSeq: 1,
  toSeq: 1,
  controlOrigin: 'human-demonstration',
  environment: 'real',
  clockDomains: [{ id: 'clock.wall', kind: 'wall', uncertaintyMs: 50 }],
});

const result = await verifyEpisode(journal, 'session-1', episode);
// { valid: true, reasons: [] }
```

## Privacy: actor disclosure

An Episode need not reference an Entity. `sealEpisode` takes an optional `actorDisclosure`:

- `disclosed` — activity records carry an `actorRef` (an EntityRef-shaped value).
- `pseudonymous` — records carry an opaque per-context pseudonym, not an entity id.
- `none` — no actor linkage at all; the Episode composes activity without Entity.

If omitted, it is derived from the records (any `actorRef` ⇒ `disclosed`). The mode is bound into the Episode id, and verification rejects `none` when a record still carries an `actorRef`. Absence of an actor is `none`/unknown, never invalid (RFC-056 §2.1).

## Phase-1 caveat

The Episode commitment is defined over the **as-stored** journal representation. The Journal may forward-migrate an entry on read; a verifier must use a journal configured to preserve the committed form (or a future raw-entry read). This is recorded for the conformance track.

## Status

Phase 1 authorised by the owner (RFC-047 Amendment C). No consensus, authority or custody behaviour.
