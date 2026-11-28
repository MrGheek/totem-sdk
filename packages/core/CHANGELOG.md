# Changelog

## [Unreleased]

### Added

- `canonicalJsonStrict` (RFC 8785 JCS subset — rejects undefined/bigint/non-finite/cycles) and `hashCanonicalStrict` with cross-language golden vectors.
- `hashCanonical` now uses the pure-JS Noble SHA3-256 kernel (WASM-free canonicalization; output unchanged).
