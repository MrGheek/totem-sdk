# Release Process

**Status:** Pre-release policy

**Related:** [RFC-063](rfc/RFC-063-PRODUCTION-READINESS-AND-MATURITY-PROMOTION.md), [maturity.md](maturity.md), [DIST-TAG-MIGRATION.md](DIST-TAG-MIGRATION.md)

This document defines how a package moves from the repository to npm without
overstating its maturity. It applies to every publishable `@totemsdk/*` package.

---

## 1. Release model

There is no fixed calendar during the pre-release period. A release happens when
a package has a coherent change set and its evidence gates are satisfied. Tier 0
packages may follow a predictable cadence once the first stable release is
established.

| Change | Version |
|---|---|
| Compatible fix | patch |
| Compatible feature | minor |
| Breaking API or state/wire change | major |
| Release candidate | can use the same semver with an `rc` label only when the package is intentionally prerelease |
| License, metadata, docs only | patch |

The source of truth is the package's `package.json` version. Do not create a
release tag that disagrees with it.

### 1.1 Prerelease / RC packages

A package that is not yet qualified for live funds does **not** escalate its
major on every internal breaking change. It publishes its upcoming work as a
**prerelease of the next stable line**:

- **`0.x` packages:** a breaking change is a **minor** bump (`0.y → 0.(y+1)`).
- **A package whose published stable (`latest`) is `X.Y.Z`:** publish the next
  major as `(X+1).0.0-rc.N` on the `next` dist-tag, and promote by dropping the
  `-rc` (`(X+1).0.0`) once the RFC-063 / RFC-080 gates pass.
- **The `next`/`rc` dist-tag — not the version number — signals "not stable."**
  Do not use the major number to advertise maturity the package does not have.

Example: `@totemsdk/omnia` stable `2.3.0` → RC line `3.0.0-rc.1`, promoted to
`3.0.0` when qualified. (Its earlier `4.x`/`5.x`/`6.x` `next` line was an
escalation artefact of applying stable SemVer rules to an RC package.)

---

## 2. Promotion and maturity

A package's release claims follow [maturity.md](maturity.md):

- **Tier 0 / v1:** first-line production support.
- **Tier 1:** production candidate; no production claim.
- **Tier 2:** required support dependency; not a headline production package.
- **Outside:** not part of the first-line production surface.

Tier 1 → Tier 0 requires the RFC-063 §3.2 gates and dependency closure. A version
bump does not promote a package by itself.

---

## 3. Release checklist

1. Confirm the package version in `package.json`.
2. Confirm `LICENSE`, `NOTICE` and `files` include both.
3. Add a `CHANGELOG.md` entry under `[Unreleased]`.
4. Run the package tests and build:
   ```bash
   pnpm --filter <package> test
   pnpm --filter <package> build
   ```
5. Run the workspace gates that apply:
   ```bash
   node scripts/validate-pkg-meta.mjs
   node scripts/verify-sdk-manifest.mjs
   node scripts/verify-public-claims.mjs
   node scripts/check-family-install.mjs
   node scripts/verify-published-ranges.mjs
   node scripts/report-dist-tags.mjs --check
   ```
6. Create a GitHub Release with the tag convention:
   ```text
   totemsdk/<package>-v<semver>
   ```
7. The publish workflow resolves the matrix, tags the package from the maturity
   config, publishes with provenance, and verifies the final dist-tags.
8. Confirm the package tarball contains `LICENSE`, `NOTICE` and the expected
   exports.
9. Update `CHANGELOG.md` `[Unreleased]` to the released version if the project is
   maintaining dated sections.

### 3.1 Multi-package release trains

A train releases several interdependent packages. Run it level by level, not as
one bulk `create-releases --create` pass: a dependent package whose workspace
dependency is not yet on npm fails the **Consumer smoke install** step even
when its own code is correct.

- Release and approve one topological dependency level at a time; wait for every
  package in the level to be visible on npm before creating the next level.
- Approve independent packages in the same level concurrently instead of
  waiting for one publish to finish before starting the next.
- Cache `gh run list --workflow publish-totemsdk.yml --limit N` once per level
  rather than once per package.
- Poll every 3–5 seconds and use `npm view <pkg>@<version> version` as the
  success signal; do not wait for post-publish workflow cleanup.
- Optionally make `smoke-release-install.mjs` resolve same-train siblings from
  the packed tarball/workspace, or run the registry smoke install only for the
  top of each level, to allow fully parallel publishing.

A publish step that failed after `resolve` is safe to retry with
`gh run rerun <run-id>`; the publish step is idempotent. Never move or delete a
release tag to recover a failed publish.

See [AGENTS.md](../AGENTS.md#running-a-multi-package-release-train) for the
agent-facing checklist.

---

## 4. Dist-tags

The publish workflow sets the tag from the maturity level:

| Level | Tag |
|---|---|
| v1 | `latest` |
| rc | `next` |
| beta | `beta` |
| alpha | `alpha` |

npm requires a `latest` tag. When a package has no stable v1, `latest` may point
at the newest prerelease as npm's required default; it is not a production claim.
Explicit channels are the supported way to consume Tier 1 packages.

See [DIST-TAG-MIGRATION.md](DIST-TAG-MIGRATION.md) for the full policy and audit.

---

## 5. Release notes

Release notes must state:

- what changed;
- which package(s) and versions;
- the maturity level and whether the release changes a support claim;
- migration or compatibility impact;
- known limitations or blocked gates;
- license changes, if any.

Do not describe a Tier 1 release as production-supported.

---

## 6. Rollback

- A bad npm version can be deprecated; do not unpublish a version that consumers
  may have locked.
- A dist-tag can be repointed at the previous known-good version.
- A GitHub Release can be marked as prerelease or superseded, but the tag remains
  part of the release history.
- Record the rollback reason and affected versions in the release notes and
  `CHANGELOG.md`.

---

## 7. Ownership

`CODEOWNERS` declares the default owner. `SUPPORT.md` defines the support scope
and response targets. Security reports follow `SECURITY.md`.
