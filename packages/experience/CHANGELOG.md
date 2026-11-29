# Changelog

## [0.3.0] — 2026-11-29

### Added

- `createMemoryJournal()` convenience — an in-memory `Journal` over `@totemsdk/storage` `MemoryStore` (tests/examples; production callers must supply a durable adapter).
- Re-export `Journal`, `JournalEntry`, `JournalOptions`, `JOURNAL_RECORD_VERSION` from `@totemsdk/storage`, so consumers have a single import surface.

## [0.2.0] — 2026-11-29

### Added

- `ActorDisclosure` (`disclosed` | `pseudonymous` | `none`) on `ExperienceEpisode`; `sealEpisode` derives it from the records or accepts it explicitly. Builders may compose activity **without any Entity linkage** for privacy.
- `deriveActorDisclosure(entries)`.

### Changed

- `computeEpisodeId` and the Episode id commitment include `actorDisclosure`.
- Verification rejects `actorDisclosure: 'none'` when a record still carries an `actorRef` (`ACTOR_DISCLOSURE_CONTRADICTION`).

## [0.1.0] — 2026-11-29

### Added

- Phase 1 thin Experience Spine (RFC-047), authorised per Amendment C.
- Typed activity (`observation`, `authorization-reference`, `action-state-transition`, …), control origin, clock domains and bounded journal interval composition.
- `sealEpisode` / `verifyEpisode` / `verifyEpisodeEntries` — independently verifiable Episode commitments over the `@totemsdk/storage` Journal.
- Reuses `@totemsdk/core` canonical hashing. No recorder, graph, artifact store, authority or decision receipts.
