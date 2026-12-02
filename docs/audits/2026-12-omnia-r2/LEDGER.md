# Omnia audit round 2 — consolidated ledger

Audit: `2026-12-omnia-r2`. Audited commit: `da23185026f3f17f058b246e71956abcbd838db2` (branch `fix/omnia-audit-4`).
Machine-readable source: [`findings.json`](findings.json). This view was rendered from the same rows at consolidation time and is kept in sync by hand; the JSON is authoritative.

## Counts

| Severity | Findings |
|---|---:|
| critical | 3 |
| high | 29 |
| medium | 50 |
| low | 33 |
| **total** | **115** |

| Status | Findings |
|---|---:|
| `fixed` | 113 |
| `already-fixed` | 2 |
| `open` | 0 |
| `claimed` | 0 |

> **Count reconciliation.** The audit summary quoted 30 high / 52 medium
> (118 total). The 115 ledger rows actually carry 29 high / 50 medium.
> `findings.json` records the row-level severity, so the machine report
> prints 3 / 29 / 50 / 33 = 115. No row was added, removed or re-graded.

Status meanings: `fixed` = code changed in the named commit and a
failing-first regression test exists; `already-fixed` = the mechanism was
already closed when the remediation batch reached it, proven by a test that
goes red when the old behaviour is restored; `open` / `claimed` are unused
in this audit.

Footnotes:
- `R2-SIGN-11`: already fixed — `registry-anchor.ts` used port 145, not the
  shared 140. Commit `c90b11a` carries the port allocation and the proof test.
- `R2-SET-7`: already fixed by the `R2-WIT-2` funding-witness re-derivation.
  Commit `2cb6926` adds the two proof tests.
- `R2-CON-1`: the fix is in the `SPLICE_FINALIZED` acceptor path committed
  with `R2-SPL-2` (`90d8bda`); the commit subject names only SPL-2.
- `R2-CH-6` was fixed host-side inside the `R2-HOST-3..9` batch (`6874284`).
- `R2-CH-4` and `R2-SPL-6` share the `R2-SIGN-4` funding-coin domain fix
  (`baa19f2`).
- `R2-SET-2` was closed by the exit-path lineage commit `c13ec8e` before the
  main R2 train started.

## LSP team (9)

| ID | Severity | Package | Title | Status | Probe | Fix commit |
|---|---|---|---|---|---|---|
| R2-LSP-1 | high | lsp-provider | Failed open releases reservation before funding is known → one quote funds two channels (OMN-185 regression) | fixed | [`lsp-auditor-A-concurrency.cjs`](probes/lsp-auditor-A-concurrency.cjs) | `5fe3882` |
| R2-LSP-2 | high | lsp-provider | quote() checks capacity then reserves in a separate await → concurrent over-admission (OMN-148) | fixed | [`lsp-auditor-A-concurrency.cjs`](probes/lsp-auditor-A-concurrency.cjs) | `5fe3882` |
| R2-LSP-3 | medium | lsp-provider | close() releases capacity on a local status flip with no settlement evidence | fixed | — | `2a17868` |
| R2-LSP-4 | medium | lsp-provider | No release path except provider.close(); peer-initiated close leaks capacity forever | fixed | — | `2a17868` |
| R2-LSP-5 | medium | omnia-lsp | OMN-183 ranking half unfixed: openBps-only ceiling + tiebreak lets openFlat bypass maxOpenFeeBps | fixed | — | `2a17868` |
| R2-LSP-6 | medium | lsp-provider | Unauthenticated quote can squat the entire capacity for a TTL; prune never called | fixed | — | `2a17868` |
| R2-LSP-7 | low | omnia-lsp | OMN-212 reproduction still throws for caller-supplied fractional maxOpenFeeBps | fixed | — | `73a0e9e` |
| R2-LSP-8 | low | lsp-provider | commit?/releaseChannel? optional; legacy durable ledger silently never releases | fixed | — | `73a0e9e` |
| R2-LSP-9 | low | lsp-provider | provider.open() bypasses the OMN-066 consumer binding that openQuote enforces | fixed | — | `73a0e9e` |

## Splice team (9)

| ID | Severity | Package | Title | Status | Probe | Fix commit |
|---|---|---|---|---|---|---|
| R2-SPL-1 | high | splice/host | OMN-131 rollback restores the channel object but leaves the signing watermark sealed → any post-quiesce failure or operator decline bricks off-chain updates | fixed | [`probe-r2-rollback-watermark.cjs`](probes/probe-r2-rollback-watermark.cjs) | `07453e5` |
| R2-SPL-2 | high | splice/relay | Coordination acceptor never observes/stores the successor on SPLICE_FINALIZED (OMN-158 fixed only in host) | fixed | — | `90d8bda` |
| R2-SPL-3 | high | splice/host | Successor keeps the predecessor's latestCoinId/onChainSequence → second splice can never activate (OMN-216 single-use) | fixed | [`r2-exit-block.cjs`](probes/r2-exit-block.cjs) | `07453e5` |
| R2-SPL-4 | medium | splice | OMN-156 withdraw guard is scoped to splice_out → splice_in with withdrawAmount burns the withdrawal and passes acceptor validation | fixed | [`probe-r2-splicein-burn.cjs`](probes/probe-r2-splicein-burn.cjs) | `e72226e` |
| R2-SPL-5 | medium | splice | autoAccept + no-op authorize callback lets a peer take any part of the acceptor balance (OMN-157 bypass) | fixed | — | `e72226e` |
| R2-SPL-6 | medium | omnia | OMN-160 still open: acceptChannel never validates the funding coin's STATE(103) domain | fixed | — | `baa19f2` |
| R2-SPL-7 | medium | splice | OMN-201 mutex keyed per spliceId, not per channel → concurrent proposals can un-quiesce each other | fixed | — | `e72226e` |
| R2-SPL-8 | low | splice | OMN-203 publishability gate accepts one proof pair for a two-input splice | fixed | — | `2cb6926` |
| R2-SPL-9 | low | splice | Post-sign failures (recordAcceptance/send) leak the lease and leave the channel quiesced outside recovery | fixed | [`r2-quiesce-stuck.cjs`](probes/r2-quiesce-stuck.cjs) | `2cb6926` |

## Pool team (10)

| ID | Severity | Package | Title | Status | Probe | Fix commit |
|---|---|---|---|---|---|---|
| R2-POOL-1 | high | pool/bond | OMN-152 does not hold: releaseAllocation keeps `settling` in `remaining` then sums with an active-only helper, so parked capital becomes withdrawable | fixed | — | `d8bc322` |
| R2-POOL-2 | high | pool/bond | OMN-149 replay control keyed on caller-chosen `evidenceRef`; `txpowId` never read → one payment settles two withdrawals | fixed | — | `d8bc322` |
| R2-POOL-3 | high | pool | OMN-192 regression: intent stores the asset *label*, compared against `assetToTokenId(asset)` → label-denominated pools can never pay out | fixed | — | `d8bc322` |
| R2-POOL-4 | high | pool/agent-policy | OMN-150 brand bypassable: `rebalancePoolCapital` takes the verifier from the caller's params, and the agent builds those params | fixed | — | `d8bc322` |
| R2-POOL-5 | high | pool/agent-policy | OMN-151 binding skipped when a step omits `draft`; canonical action then carries `spends: []` and the policy bounds nothing | fixed | — | `925faf1` |
| R2-POOL-6 | medium | pool/bond | OMN-187 fixed NAV only; `computeUnclaimedFees` admits unverified manual adjustments (NAV 0 vs claimable 500000) | fixed | — | `e72226e` |
| R2-POOL-7 | medium | pool | OMN-191 guard used by 4 primitives only; releaseAllocation/quiescePosition/recordPoolFee trust the caller's position | fixed | — | `e72226e` |
| R2-POOL-8 | medium | pool | OMN-213 fixed the store helper; the allocate path still silently skips the snapshot and creates the channel first | fixed | — | `e72226e` |
| R2-POOL-9 | low | bond | `requireIdentity` uses `&&` over mutually exclusive fields → the gate can never fire (policy.ts:35) | fixed | — | `2cb6926` |
| R2-POOL-10 | low | pool/bond | Pool transitions always sign `previousRoot: genesis`, so the anchor chain cannot be applied | fixed | — | `2cb6926` |

## Router/relay team (9)

| ID | Severity | Package | Title | Status | Probe | Fix commit |
|---|---|---|---|---|---|---|
| R2-RTR-1 | high | router+relay | The planner's gap (max(contest)+margin = 257) and the forwarder's rule (contest(in)+contest(out)+margin = 513) disagree, so every plan-conforming multi-hop payment is rejected at the first hop | fixed | [`r2-poc-expiry-mismatch.cjs`](probes/r2-poc-expiry-mismatch.cjs) | `6e1d4ac` |
| R2-RTR-2 | high | relay+omnia | OMN-195 compares `peer.pubkey` to `publicKeyDigest`: always false on the native swarm (transport key) and spoofable on the hosted relay (`env.from`) | fixed | — | `6e1d4ac` |
| R2-RTR-3 | high | router | OMN-199 ledger keyed channelId:htlcId and only consulted when the route already carries htlcId → a re-route after a crash re-settles the same hashlock | fixed | [`r2-replay.cjs`](probes/r2-replay.cjs) | `3a31852` |
| R2-RTR-4 | medium | relay | A transient addHTLC failure leaves a permanent journal intent for the hashlock → the forward can never be retried | fixed | — | `c46a44b` |
| R2-RTR-5 | medium | relay+host | The no-timeout fallback equals the incoming timeout, so it can only throw; the host's distributed branch never stamps onward timeouts | fixed | — | `c46a44b` |
| R2-RTR-6 | medium | relay+splice | Relay splice composition cannot satisfy requireBroadcast: with a broadcaster every SPLICE_ACCEPT throws (no proofProvider), without one it advances an unpublished splice | fixed | — | `c46a44b` |
| R2-RTR-7 | low | relay | OMN-196 applies `setUses(flat)` before `sign()` bounds-checks the leaf → a bad lease exhausts the tree and bricks signing | fixed | — | `35da87e` |
| R2-RTR-8 | low | router | OMN-155 prefers +1 output atom over any fee and mixes tokenIn/tokenOut in the fee tiebreak | fixed | — | `35da87e` |
| R2-RTR-9 | low | relay | Cross-asset forwarding unreachable: verifySwapQuote is required by the forwarder but not exposed by createWalletForwarding | fixed | — | `35da87e` |

## Host team (12)

| ID | Severity | Package | Title | Status | Probe | Fix commit |
|---|---|---|---|---|---|---|
| R2-HOST-1 | high | host | Settlement confirmed from ANY unspent coin at the payout address (adapter has no getTransaction); an unmined settlement reports confirmed at depth 500 | fixed | [`probe-r2-settlement-outputs.cjs`](probes/probe-r2-settlement-outputs.cjs) | `05b8b78` |
| R2-HOST-2 | high | host | FACTORY_CLOSE_FINALIZED omits settlementTxHex; the acceptor demands it, so every cooperative factory close is rejected | fixed | — | `69032cd` |
| R2-HOST-3 | medium | host | Pending settlement/factory closes live only in memory → a restart strands every closing_mutual channel | fixed | — | `6874284` |
| R2-HOST-4 | medium | host | submit* bypass the per-channel lock (no channelId param) → submitSettle reverts concurrent pay state | fixed | — | `6874284` |
| R2-HOST-5 | medium | host | submitPay persists before delivery and records a send failure as `failed`, so the OMN-145 retry then marks the entry stale | fixed | — | `6874284` |
| R2-HOST-6 | medium | host | Acceptor closes a factory on `coin.spent` only, bypassing the OMN-172 depth rule | fixed | — | `6874284` |
| R2-HOST-7 | medium | host | submitSplice ignores consumedSigningLeaves and defaults the leaf to 0:0:0 | fixed | — | `6874284` |
| R2-HOST-8 | medium | host | Any chrome-extension:// origin passes the pairing allow-list; /detect hands it a code | fixed | — | `6874284` |
| R2-HOST-9 | medium | host | omnia/closeChannel marks closed with no chain evidence; the watcher then stops scanning it | fixed | — | `6874284` |
| R2-HOST-10 | low | host | submitSplice has no OMN-145 staleness check | fixed | — | `4d2bb73` |
| R2-HOST-11 | low | host | Splice replay shortcut answers before the channel/counterparty check | fixed | — | `4d2bb73` |
| R2-HOST-12 | low | host | GoRoutingProvider calls have no timeout; a hung router freezes rebuilds silently | fixed | — | `4d2bb73` |

## Factory team (11)

| ID | Severity | Package | Title | Status | Probe | Fix commit |
|---|---|---|---|---|---|---|
| R2-FAC-1 | critical | factory | Peer chooses every party's payout address: `factoryPayoutAddress` returns the supplied address verbatim, the covenant pins `VERIFYOUT(k payouts[k])`, and `acceptFactory` only checks pkd membership → the acceptor cannot exit to its own address and its share is payable to the proposer | fixed | — | `6b62d76` |
| R2-FAC-2 | high | factory | Funding evidence not bound to the factory's funding tx, and the factory address has no factory-unique domain → two factories with the same participants accept the same coin | fixed | [`poc-factory-commitment.cjs`](probes/poc-factory-commitment.cjs) | `a32641e` |
| R2-FAC-3 | high | factory | `acceptFactory`/`applyFactorySignature` activate via `commitOpening` with no funding evidence at all (only conservation) | fixed | — | `a32641e` |
| R2-FAC-4 | high | factory | OMN-142 same-sequence guard is dead code: `createDurableFactoryStore` is constructed nowhere in the host; `factoryId` collisions are not checked | fixed | — | `a32641e` |
| R2-FAC-5 | medium | factory | OMN-141 incomplete: funding seed still writes scaled units into ports the covenant compares against raw atoms → coloured factories cannot exit | fixed | [`r2-scale.cjs`](probes/r2-scale.cjs) | `2c925c8` |
| R2-FAC-6 | medium | factory | Coloured checkpoint rejected by the new OMN-207 validator (ports raw, balanceRoot scaled) | fixed | — | `2c925c8` |
| R2-FAC-7 | medium | factory | New funding gate counts the creation block as a confirmation (`tip - created + 1`) vs canonical `tip - created` | fixed | — | `2c925c8` |
| R2-FAC-8 | medium | factory | `assertFactoryFinalizedWithChain` still accepts `allowInMemory`, which switches the gate off when the coin is missing | fixed | — | `2c925c8` |
| R2-FAC-9 | medium | factory/host | No host-created factory can open a VC: checkpoint mode forbids it, non-checkpoint mode cannot be built | fixed | — | `2c925c8` |
| R2-FAC-10 | low | factory | `factoryDistributionOutputs` returns scaled amounts labelled atoms | fixed | — | `35da87e` |
| R2-FAC-11 | low | factory | Replayed VC_PROPOSAL reserves a fresh leaf, overwrites the pending acceptance and leaks the earlier reservation | fixed | — | `35da87e` |

## Signing/programs team (12)

| ID | Severity | Package | Title | Status | Probe | Fix commit |
|---|---|---|---|---|---|---|
| R2-SIGN-1 | high | omnia | OMN-162 is NOT applied to the main CHANNEL_PROPOSAL path: integration.ts:493 omits `requireProposerSignature` (only CHANNEL_OPEN_COSIGN:388 sets it) → unsigned proposals accepted | fixed | [`r2-probe1.cjs`](probes/r2-probe1.cjs) | `b98d632` |
| R2-SIGN-2 | high | omnia | relay-client pay() rollback rewinds the channel object but leaves the signing watermark sealed → one ACK timeout blocks every later payment at that sequence | fixed | [`r2-probe2.cjs`](probes/r2-probe2.cjs) | `87c0522` |
| R2-SIGN-3 | medium | omnia | createRelayOmniaClient builds the inbound integration with `{}` → the wallet never co-signs and enforces no binding | fixed | — | `baa19f2` |
| R2-SIGN-4 | medium | omnia | OMN-160 still not enforced: acceptChannel never reads the funding coin's STATE(103) | fixed | — | `baa19f2` |
| R2-SIGN-5 | medium | omnia/host | Local signing path never runs the program validator; recordMeterReading charges at a caller-supplied price | fixed | — | `baa19f2` |
| R2-SIGN-6 | medium | omnia/pool | OMN-135 registry root is opt-in and has no producer | fixed | — | `4eabf9c` |
| R2-SIGN-7 | medium | omnia | Concurrent STATE_UPDATE handlers verify/sign against a pre-serialization snapshot | fixed | — | `baa19f2` |
| R2-SIGN-8 | medium | omnia | relay-client cannot close a live channel: settle() always throws, closeChannel strands a unilateral close | fixed | — | `baa19f2` |
| R2-SIGN-9 | low | omnia | OMN-159 retry key still omits direction/htlcAddress/parties → a different state can hit the reply cache | fixed | [`r2-probe3.cjs`](probes/r2-probe3.cjs) | `2cb6926` |
| R2-SIGN-10 | low | omnia | Composition plan transition cannot be bound into the signed state (no action); replay guard unsigned | fixed | — | `2cb6926` |
| R2-SIGN-11 | low | omnia | Port 140 shared by registry root and HTLC hashlock; no manifest reserves it | already-fixed | — | `c90b11a` |
| R2-SIGN-12 | low | omnia | OMN-163 first half: scriptTemplateHash still unbound to any program | fixed | — | `2cb6926` |

## Channel/HTLC team (10)

| ID | Severity | Package | Title | Status | Probe | Fix commit |
|---|---|---|---|---|---|---|
| R2-CH-1 | critical | omnia/host | pending→fulfilled/timed_out never compares the HTLC terms: `validateHtlcSet` guards pending→pending and prior-terminal only, credits against `h.amount`, and terminal records are excluded from the commitment → the payer shrinks a locked payment at fulfilment and the recipient co-signs it | fixed | — | `a71af03` |
| R2-CH-2 | high | omnia/host | HTLC settlements cannot be co-signed over the transport: sendHtlcState omits the preimage, the integration reads `preimage` from the message and `chainHeight` from static config, and the host commits before any ACK → every fulfil/timeout is an ERROR on the peer while the initiator reports success | fixed | — | `69032cd` |
| R2-CH-3 | medium | omnia | A peer-chosen sequence jump (co-sign only requires `>`) consumes the whole WOTS budget and disables the channel | fixed | — | `baa19f2` |
| R2-CH-4 | medium | omnia | OMN-160 still absent: acceptChannel never reads the funding coin's STATE(103)/STATE(101) | fixed | — | `baa19f2` |
| R2-CH-5 | medium | omnia/host | Post-broadcast failure in finalizeChannelOpening is classified `failed` (retryable) → a retry funds a second channel and orphans the first | fixed | — | `baa19f2` |
| R2-CH-6 | medium | host | Prepared submitPay commits a one-party state, never merges the ACK and never records `latestState` | fixed | — | `6874284` |
| R2-CH-7 | medium | omnia | OMN-162 not enforced on CHANNEL_PROPOSAL (second independent confirmation) + `transportPubkey` omitted from the replay term comparison | fixed | — | `baa19f2` |
| R2-CH-8 | low | omnia | OMN-205 watermark release is caller-side; the co-sign path still leaks on a journal fault | fixed | — | `2cb6926` |
| R2-CH-9 | low | omnia | Duplicate partyId accepted; validators compare digests, not ids | fixed | — | `2cb6926` |
| R2-CH-10 | low | omnia | OMN-165 legacy v1 opt-in unreachable from the integration | fixed | [`poc-v1-downgrade.cjs`](probes/poc-v1-downgrade.cjs) | `2cb6926` |

## Concurrency/durability team (12)

| ID | Severity | Package | Title | Status | Probe | Fix commit |
|---|---|---|---|---|---|---|
| R2-CON-1 | critical | host/splice | SPLICE_FINALIZED acceptor stores the peer's channel object: the rebuild branch is gated on `payload.channelId`, which the only sender never sets, so parties/fundingScript/fundingAddress/latestCoinId are all peer-chosen (defeats OMN-158) | fixed | [`probe-r2-splice-finalized.cjs`](probes/probe-r2-splice-finalized.cjs) | `90d8bda` |
| R2-CON-2 | high | host | pay() rollback restores the channel but not the watermark/journal/leaves → a refused or timed-out co-sign wedges the channel permanently | fixed | [`r2-rollback.cjs`](probes/r2-rollback.cjs) | `69032cd` |
| R2-CON-3 | high | host/omnia | Inbound STATE_UPDATE / SETTLEMENT_PROPOSAL bypass withChannelLock and act on a pre-await snapshot → two co-signed states at one sequence (eltoo double-spend) | fixed | [`r2-toctou.cjs`](probes/r2-toctou.cjs) | `9f99053` |
| R2-CON-4 | high | host | submitSplice defaults the splice leaf to 0:0:0 and never separates it from the quiesce leaves | fixed | — | `69032cd` |
| R2-CON-5 | high | host/factory | Factory records written under three lock keys with no CAS → two concurrent VC finals both claim sequence+1 | fixed | — | `69032cd` |
| R2-CON-6 | medium | omnia | Settlement co-sign replay is check-then-act; two conflicting settlements can be co-signed at one sequence | fixed | [`r2-toctou2.cjs`](probes/r2-toctou2.cjs) | `baa19f2` |
| R2-CON-7 | medium | omnia | Duplicate STATE_UPDATE delivery still burns a second pair of leaves (dedupe outside the critical section) | fixed | — | `baa19f2` |
| R2-CON-8 | medium | host/splice | OMN-076 successor journal not wired at the only production call site; recovery clears without writing a successor | fixed | — | `4eabf9c` |
| R2-CON-9 | medium | factory/splice/host | Durable factory/splice stores exported but never constructed | fixed | — | `4eabf9c` |
| R2-CON-10 | medium | omnia | Concurrent CHANNEL_PROPOSALs for one id both pass the existing-channel check | fixed | — | `baa19f2` |
| R2-CON-11 | medium | host | consumedSigningLeaves registry never wired → cross-submission leaf reuse undetected | fixed | [`poc-leaf-reuse.cjs`](probes/poc-leaf-reuse.cjs) | `4eabf9c` |
| R2-CON-12 | low | router | Router journals a settled segment after the durable fulfilled-channel write | fixed | — | `35da87e` |

## LSP duplicate pass — corroboration + 3 new (3)

| ID | Severity | Package | Title | Status | Probe | Fix commit |
|---|---|---|---|---|---|---|
| R2-LSP-10 | medium | lsp-provider | OMN-148 only half fixed: `availableProviderFunds` is still a per-request ceiling, never aggregated against outstanding | fixed | [`lsp-auditor-A-probe-all.cjs`](probes/lsp-auditor-A-probe-all.cjs) | `2a17868` |
| R2-LSP-11 | low | omnia-lsp | OMN-182 fix-induced regression: an advertised `"0"` capacity is treated as malformed and the provider is dropped for the direction that could serve | fixed | — | `73a0e9e` |
| R2-LSP-12 | low | omnia-lsp | The lease fee sits outside every rate ceiling (`maxOpenFeeBps` compares `openFeeUnits` only) | fixed | — | `73a0e9e` |

## Settlement/custody team (9)

| ID | Severity | Package | Title | Status | Probe | Fix commit |
|---|---|---|---|---|---|---|
| R2-SET-1 | high | omnia | OMN-028 replay cache covers only the `signRequest` branch; the fallback calls proposeSettlement with the raw peer payload → one WOTS leaf burned per message, ~4096 disables the host tree | fixed | — | `b98d632` |
| R2-SET-2 | high | omnia | OMN-166 lineage requires `output.coinId`, which node bodies omit → recordUnilateralUpdateCoin throws on a real node (and fails open when outputs are empty) | fixed | [`r2-lineage.cjs`](probes/r2-lineage.cjs) | `c13ec8e` |
| R2-SET-3 | high | core/omnia | `confirmationDepth(0, tip)` returns `tip` → an unmined tx at block 0 counts as fully confirmed | fixed | — | `c292ecb` |
| R2-SET-4 | medium | omnia | Settlement confirmation never binds the tx body to the signed settlement (inputs only; outputs/hex never compared) | fixed | — | `baa19f2` |
| R2-SET-5 | medium | omnia | OMN-129 fix-induced regression: relay settle passes `publicKeyDigest` as the settlement address, which the new guard rejects → cooperative close unusable | fixed | — | `baa19f2` |
| R2-SET-6 | medium | omnia | relay-client settle still marks closed on broadcast (OMN-172 fixed only in the host) | fixed | — | `baa19f2` |
| R2-SET-7 | low | omnia | OMN-167 digest check is circular (draft vs digest of the same draft) and skipped when no draft | already-fixed | — | `2cb6926` |
| R2-SET-8 | low | omnia | Peer-driven settlement co-signing bypasses the SignerPort policy/custody gate | fixed | — | `2cb6926` |
| R2-SET-9 | low | omnia | A proposal omitting the acceptor's settlement address silently discards the configured one | fixed | — | `2cb6926` |

## Witness/scripts team (9)

| ID | Severity | Package | Title | Status | Probe | Fix commit |
|---|---|---|---|---|---|---|
| R2-WIT-1 | high | omnia/host | OMN-164 regression: the co-signer requires every prior HTLC record in the state, but buildStateUpdate writes only `status === 'pending'` → every state after an HTLC settles is rejected ("terminal HTLC … was removed from history"); the host hides it by patching `pendingHTLCs` into the payload after signing | fixed | — | `6dbfd28` |
| R2-WIT-2 | medium | omnia | OMN-167 incomplete: the witness builder compares the digest to the same caller-supplied draft (circular) and skips the check entirely when `fundingDraft` is absent → a dApp-supplied plan can spend the wallet's coin to an arbitrary address | fixed | — | `baa19f2` |
| R2-WIT-3 | medium | omnia | Treasury `configure` derives the same ports as `rotate_snapshot` with none of its guards → the spend cap can be reset/raised with no outcome proof (bounded only by the on-chain `SPENT LTE CAP`) | fixed | — | `baa19f2` |
| R2-WIT-4 | medium | omnia | `contestDelayBlocks` is discarded by every injected program (`buildEltooScript(parties, undefined, …)`) while the channel records the caller's value → the recorded contest window is not the script's; unilateral close is blocked for the difference | fixed | — | `baa19f2` |
| R2-WIT-5 | low | omnia | `MembershipProgram` dividends move no value (mint/pay only touch the declared pool port) | fixed | — | `2cb6926` |
| R2-WIT-6 | low | omnia | `stateVariablesEqual` ignores MiniNumber scale (latent; backstopped today) | fixed | — | `2cb6926` |
| R2-WIT-7 | low | omnia | `closePackageSignatureBytes` default order is object insertion order — the thing its own doc forbids | fixed | — | `2cb6926` |
| R2-WIT-8 | low | omnia | `validateChannelStateWithKissvm` defaults party addresses to `publicKeyDigest` (the OMN-130 burn-identity class) | fixed | — | `2cb6926` |
| R2-WIT-9 | low | omnia | `toEnhancedBuildParams` puts the funding script in `coinProofHex` and hardcodes `RETURN_TRUE` | fixed | — | `2cb6926` |

## Cross-team notes (from the original ledger)

- `R2-SPL-1` and `R2-SPL-7` interact: the watermark brick is the damage, the
  per-spliceId lock is the reachability amplifier. Fix together.
- `R2-SPL-3` also touches `settlement.ts:580` and `transactions.ts:470`
  (stale `latestCoinId` → spent coin as input), so its blast radius is wider
  than splice.
- `R2-LSP-1` and `R2-LSP-3` are the same shape at different layers: "release
  capacity without knowing whether capital moved". A single evidence-based
  release contract fixes both.
