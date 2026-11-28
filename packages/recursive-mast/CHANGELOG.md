# Changelog

## [Unreleased]

### Changed

- Commitment hashes (`canonicalHash`, `computeBundleHash`, `computeScriptHash`, `computePolicyPackageHash`, `computeKeyFingerprint`, `computeBranchInventoryHash`) return `Uint8Array`.
- `canonicalHash` encodes via `canonicalJsonStrict` under registered `totem.policy.*` domains; the duplicate `mast-compiler` is removed (imports `@totemsdk/kissvm`).
