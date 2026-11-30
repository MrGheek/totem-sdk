# Changelog

## [0.3.1] — 2026-11-30

### Changed

- Documentation only: RFC-088 references renumbered to RFC-089 (the QVAC 0.25
  vector-index migration). No API or runtime change.

## [0.3.0] — 2026-11-29

### Added

- `@totemsdk/qvac/vector` — host-only vector-index client for
  `@qvac/sdk@0.25.x` (handle registry keyed by `indexId`, validated
  add/search/remove/write/dispose wrappers).
- `@totemsdk/qvac/retrieval` — embedding and vector ports for
  `@totemsdk/intelligence/rag`.

### Removed

- The `rag` domain (`@totemsdk/qvac/rag`). Retrieval lives in
  `@totemsdk/intelligence/rag`; QVAC 0.25 removed the nine upstream `rag*`
  functions, so there is no compatibility adapter.

### Changed

- Pin the vendored SDK surface to `@qvac/sdk@0.25`.

Earlier releases predate this changelog; see the git tags
`totemsdk/qvac-v*` and the published npm versions.
