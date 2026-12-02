# Changelog

## [Unreleased]

### Changed — RC line re-baselined to 3.0.0-rc.1

The `next` line had inflated through `4.x`/`5.x`/`6.x` because every internal
breaking change bumped the major on a package that is still a release candidate
(not qualified for live funds). It is re-baselined to `3.0.0-rc.1` — the next
major after the published stable `2.3.0`. Omnia publishes under the `next`
dist-tag and advances through `3.0.0-rc.N`, dropping the `-rc` only when it is
promoted to a qualified stable.

### Changed

- Channel state commitments (`computeStateCommitment` v1 / `computeStateCommitmentV2`)
  now encode through `canonicalJsonStrict` under the registered
  `totem.omnia.state.v1` / `totem.omnia.state.v2` domains, with an unprefixed
  lowercase `fundingScriptHash`. The Rust/WASM mirror is updated in lockstep and
  v1 parity is pinned.

### Added

- RFC-085 channel program manifests (`ChannelProgramManifestV1`), composition
  validation (`ProgramCompositionV1`), manifests for all 8 built-in programs,
  and the meter→treasury→payment composition planner.
- `verifyHtlcFulfillmentReceipt` is re-exported from the package entry. It was
  implemented and tested but unreachable outside `htlc.ts`, so nothing could
  check the fee-provenance receipt that `buildHtlcFulfillmentReceipt` produces
  for a pool's `recordPoolFee` earn-proof. `build` and `verify` are now a
  symmetric public pair: an embedder (or pool) that receives a receipt can
  re-derive it from the signed predecessor/successor states and require the
  recipient's signature.

### Fixed — audit round 2 (R2)

- Settlement confirmation binds the observed transaction to the signed
  settlement draft (outputs, amounts and token), not just to the update coin it
  spends (R2-SET-4).
- Cooperative close on the relay client no longer marks the channel closed on
  broadcast: `settle()` requires the wallet's broadcast proofs, records a
  pending settlement, and `closeChannel()` closes only against a confirmed,
  output-matched settlement. A unilateral close in progress is never marked
  closed locally (R2-SET-6, R2-SIGN-8). Relay settlement keeps passing canonical
  spendable addresses, never the raw `publicKeyDigest` (R2-SET-5).
- `createRelayOmniaClient` wires the wallet signer, lease provider, chain
  provider and settlement address into the inbound integration, so the wallet
  actually co-signs and enforces the proposal/settlement bindings (R2-SIGN-3).
- `acceptChannel` reads the funding coin's `STATE(103)` domain and `STATE(101)`
  sequence, so a coin from a sibling channel (or a continuation) cannot be
  presented as the funding for a v2 channel (OMN-160 / R2-SIGN-4, R2-CH-4,
  R2-SPL-6).
- The local signing path runs the program validator before reserving a lease, and
  `recordMeterReading` charges at the rate agreed in the channel state instead of
  a caller-supplied price: a `unitPrice` argument that disagrees with `STATE(132)`
  is now refused (R2-SIGN-5).
- Inbound `STATE_UPDATE` and `SETTLEMENT_PROPOSAL` handlers read, verify,
  police and sign inside one per-channel critical section; duplicate deliveries
  are deduped under the same lock and conflicting settlements are refused with a
  CAS sequence reservation (`CasStore.conditionalUpdate` from
  `@totemsdk/storage`) (R2-SIGN-7, R2-CON-6, R2-CON-7).
- Concurrent `CHANNEL_PROPOSAL`s for one channel id are serialized, and the
  idempotent-replay comparison covers the parties' transport identity and
  settlement addresses (R2-CON-10, R2-CH-7).
- A single update can no longer claim a wholesale sequence jump: the advance is
  bounded by `MAX_SEQUENCE_ADVANCE` (64 states per update) on both the signing
  and the co-sign path (R2-CH-3).
- A failure after the funding transaction is published raises
  `ChannelFundingPublishedError` (`retryable: false`) instead of a retryable
  opening failure (R2-CH-5).
- The wallet funding-witness builder re-derives the channel script, the
  transaction shape and the broadcast bytes from the channel terms instead of
  comparing the plan's digest to the plan's own draft (R2-WIT-2).
- Treasury `configure` applies the `rotate_snapshot` guards, so the spend cap
  cannot be raised and the spend counter reset without an outcome proof
  (R2-WIT-3).
- Injected channel programs (counter, meter, HTLC, vault, treasury, membership,
  asset) embed the caller's `contestDelayBlocks` instead of the module default
  (R2-WIT-4).

## [5.0.1] - 2026-11-28

### Fixed

- The acceptor records `peerAcceptedAt` when it co-signs an opening (OMN-099).
  Activation requires peer acceptance as well as funding depth, but only the
  initiator stored it, so every acceptor-side channel stayed
  `funding_pending` with a buried funding coin. Found on the v2 wire with the
  LSP e2e: the initiator reported `active`, the acceptor never did.

## [5.0.0] - 2026-11-27

### Breaking

- The eltoo funding script is now v2 and pins an immutable channel domain
  (`STATE(103)`, derived from the channel id). Funding writes it, both update
  and settlement branches require it unchanged, and splice outputs preserve it.
  Two channels with identical parties and delay no longer share a script or
  address, so a state signed for one cannot execute against its sibling
  (OMN-097, RFC-082). Nodes that only implement the v1 script cannot open or
  repair a v2 channel.
- Funding now requires a co-signed sequence-0 state carrying a verified close
  package, exchanged through `CHANNEL_OPEN_COSIGN` /
  `CHANNEL_OPEN_COSIGN_REPLY` before the funding transaction is broadcast
  (OMN-098, RFC-082). `finalizeChannelOpening` refuses a broadcast without it;
  `allowMissingInitialState` / `allowLocalOnlyOpen` are explicit local-dev
  escapes only.

### Added

- `signInitialChannelState`, `deriveChannelDomain`, `STATE_DOMAIN_PORT`,
  `SignerRefusalError`, `SignerOutcomeUnknownError` and
  `markSigningAttemptAmbiguous`.
- `confirmationDepth` is re-exported from `@totemsdk/core` as the single
  confirmation definition (OMN-124).
- Epoch reservations (`EpochClaim`, `unfinishedClaims`) make VTXO admission
  crash-safe and reject conflicting spends before a signature exists (OMN-106).
- Authenticated epoch-history replay rejects a forged signature, two roots for
  one epoch and double-consumed inputs (OMN-107).
- Transfer/split/merge outputs are uniqueness-checked; conservation rejects
  duplicate, overlapping and negative records (OMN-117/118).

### Fixed

- Audit-3 findings OMN-099 through OMN-127: activation requires acknowledgement
  and depth, update coins bind sequence/commitment/amount/lineage, unilateral
  settlement is staged, distributed payments and swaps are journaled, watcher
  actions take the channel lock, routing rejects malformed envelopes and
  non-active channels, signing derives its amount and refuses missing policy
  amounts, Axia indices are strictly validated, fee earn-proofs are consumed
  once, TxPoW parse failures are invalid, and virtual-channel parties must
  differ.

## [4.0.1] - 2026-11-26

### Fixed

- Signing admission now fails closed when the journal cannot be read (OMN-108).
  An unreadable journal is not evidence that nothing was signed, so
  `beginSigningAttempt` refuses instead of treating the sequence as unused.
  Admission is also serialized per channel inside the process; a durable
  journal must provide the same guarantee across processes.
- `signingJournalIsInMemory()` is exported so a host can detect the built-in
  test journal and refuse to treat it as a durable signing watermark.

## [2.3.1] - 2026-10-22

### Fixed

- Release the channel update watermark when signing fails, so a retry at the same
  sequence is not poisoned by a stale payload.
- Dispatch the first `STATE_UPDATE` / `SETTLEMENT_PROPOSAL` on a newly-bound peer
  directly, closing the listener/per-peer-handler race.
- Apply the guarded signing path to HTLC add/fulfill/timeout.
