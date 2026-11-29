# Changelog

## [0.1.0] — 2026-11-29

### Added

- Phase 1 thin Experience Spine (RFC-047), authorised per Amendment C.
- Typed activity (`observation`, `authorization-reference`, `action-state-transition`, …), control origin, clock domains and bounded journal interval composition.
- `sealEpisode` / `verifyEpisode` / `verifyEpisodeEntries` — independently verifiable Episode commitments over the `@totemsdk/storage` Journal.
- Reuses `@totemsdk/core` canonical hashing. No recorder, graph, artifact store, authority or decision receipts.
