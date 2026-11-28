# Changelog

## [Unreleased]

### Changed

- Native `canonicalJson` preserves `null` (aligned with `canonicalJsonStrict`); `undefined` maps to `null` at the serde FFI boundary.
