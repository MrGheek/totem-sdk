# Changelog

## [Unreleased]

### Added

- RFC-086 capital lineage transition planner (`planCapitalTransition`) with
  nullifier-replay and conservation checks.

### Changed

- Batch + receipt-binding commitments use `canonicalJsonStrict` under registered
  domains; digests are lowercase hex.
