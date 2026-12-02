# Invariant catalog

The round-2 Omnia audit closed 115 findings (3 critical, 30 high, 52 medium,
33 low). Its lesson was not that the fixes were wrong, but that a fix with no
invariant test regresses: OMN-166 came back as R2-SET-2, OMN-164 as R2-WIT-1.
This catalog is the durable form of that lesson. Each row is a property the SDK
must hold under an adversary, and each `proven` row names the test that fails if
the property is broken.

## The rule

**A fix must name the invariant it restores.**

1. Every fix commit/PR names at least one ID from this table (`EXIT-3`,
   `CONC-7`, …) in its message or changelog entry.
2. If no row covers the fix, add a row first. Do not fix an unaudited class of
   bug without writing down the property.
3. A `gap` row that is fixed becomes `proven` **by adding the cited test**, not
   by changing the statement. Statements are only ever strengthened.
4. Never delete, rename or skip a cited test without updating the catalog in
   the same change: `node scripts/verify-invariants.mjs` treats a missing test
   as a failed invariant.
5. A finding that recurs against a `proven` row means the test proved the
   wrong thing. Fix the test, then fix the code.

`gap` is not a synonym for "not implemented". It means **nothing in the suite
would notice if this property broke**. Gaps are reported honestly so the next
audit starts from a map, not from zero.

## How to read a row

| Field | Meaning |
|---|---|
| ID | `THEME-n`. Themes: `EXIT`, `AUTH`, `STATE`, `EVIDENCE`, `PORT`, `CONC`, `WIRING`. IDs are never reused. |
| Invariant | One line, stated so that a violation is observable. |
| Adversary | Who breaks it and how. "Peer" = the channel/factory/splice counterparty; "operator" = the node or service running the code; "replay" = anyone resending old messages. |
| Test file | Repository-relative path. |
| Test name | `describe > it` (or `describe > test`), matched as a substring of the file. Each `>` segment must appear. |
| Status | `proven` = the cited test fails when the invariant is broken. `gap` = no test proves it. |
| Note | Finding lineage, or the reason a row is still a gap. |

Machine check: `node scripts/verify-invariants.mjs --report`.

---

## EXIT — you can always get your money out

| ID | Invariant | Adversary it defeats | Test file | Test name | Status | Note |
|---|---|---|---|---|---|---|
| EXIT-1 | A cooperative close completes only when the signed settlement is included at depth, so a peer cannot report a close that never happened. | Peer claims a close it never broadcast; operator closes on a status flip. | `tests/unit/omnia-host/src/__tests__/settle.test.ts` | `OMN-172 cooperative settlement confirmation > does not close a channel on broadcast, and closes it once included at depth` | proven | OMN-172 / R2-SET-6, R2-HOST-9 |
| EXIT-2 | A unilateral close can be driven to completion by the local party alone, even when the peer never cooperates. | Peer goes offline or withholds the co-signature. | `tests/unit/omnia-host/src/__tests__/watch.test.ts` | `exit path 3/5: the watcher advances unilateral closes > keeps driving the close instead of marking it closed after one pass` | proven | exit path 3/5; R2-HOST-3 |
| EXIT-3 | A close pays only the outputs of the settlement the local party signed; a confirmed transaction with different outputs is refused. | Peer substitutes a settlement paying its own address. | `tests/unit/omnia/src/__tests__/omnia.test.ts` | `@totemsdk/omnia — unilateral close lifecycle > rejects a confirmed settlement whose outputs are not the signed settlement (R2-SET-4)` | proven | R2-SET-4 |
| EXIT-4 | Spend authority is bound to a key fixed by the script or committed in PREVSTATE, never to a mutable STATE port. | Peer rewrites the authority port and signs its own spend. | `tests/unit/kissvm/src/__tests__/invariants.test.ts` | `RFC-016 invariant detector catches the audited anti-patterns > flags statechain-style authority substitution (SIGNEDBY on mutable STATE)` | proven | RFC-016 I1; the class behind several round-2 findings |
| EXIT-5 | A distribution or exit pays exactly the committed per-party shares; it cannot redirect or resize them. | Peer or operator redirects a committed share at payout time. | `tests/unit/omnia-factory/src/__tests__/distribution.test.ts` | `OMN-058 output-enforced distribution covenant > pays every committed share from PREVSTATE` | proven | OMN-058; R2-FAC-1 payout class |

## AUTH — terms are bound before anything is signed or funded

| ID | Invariant | Adversary it defeats | Test file | Test name | Status | Note |
|---|---|---|---|---|---|---|
| AUTH-1 | The main `CHANNEL_PROPOSAL` path requires the proposer's signature and rejects terms changed after signing. | Peer sends an unsigned proposal, or mutates terms after the signature. | `tests/unit/omnia/src/__tests__/proposal-signature-main-path.test.ts` | `R2-SIGN-1: CHANNEL_PROPOSAL proposer signature on the main path > rejects an unsigned proposal` | proven | OMN-162 / R2-SIGN-1, R2-CH-7 |
| AUTH-2 | A terminal HTLC transition is validated against the locked terms, so the payer cannot shrink a pending HTLC at fulfilment. | Payer lowers `h.amount` and co-signs the smaller credit. | `tests/unit/omnia/src/__tests__/omnia.test.ts` | `@totemsdk/omnia — HTLC lifecycle > rejects a fulfilment whose locked amount was shrunk (R2-CH-1)` | proven | R2-CH-1 (critical) |
| AUTH-3 | A funding coin must carry this channel's domain in `STATE(103)`, so one coin cannot fund two channels. | Peer reuses one funding coin for a second channel with the same parties. | `tests/unit/omnia/src/__tests__/audit-r2-signing.test.ts` | `R2-SIGN-4 funding coin STATE(103) domain (OMN-160) > rejects a v2 funding coin with no domain state` | proven | OMN-160 / R2-SIGN-4, R2-LSP-1 |
| AUTH-4 | A transition is refused before signing when the active programme's validator rejects it. | Programme state (meter/treasury) is advanced with a forged transition. | `tests/unit/omnia/src/__tests__/audit-r2-signing.test.ts` | `R2-SIGN-5 local program validation and the meter price > refuses a transition the active program rejects before signing` | proven | R2-SIGN-5, R2-WIT-3 |
| AUTH-5 | A quote is bound to the authenticated consumer and its terms are recomputed at redemption, so an unverifiable quote never reaches the host. | Anyone redeems someone else's quote or tampers with its terms in flight. | `tests/unit/omnia-lsp-provider/src/__tests__/provider.test.ts` | `OMN-066 openQuote authenticates, binds and re-applies policy > rejects an unsigned quote and does not reach the host` | proven | OMN-066 / R2-LSP-9 |
| AUTH-6 | A funding witness cannot spend the funding coin to an address outside the draft, and the digest is not verified against the same caller-supplied draft. | dApp supplies a plan that diverts the wallet's funding coin. | `tests/unit/omnia/src/__tests__/funding-witness.test.ts` | `wallet funding witness builder > refuses a plan that pays the funding coin to a third party (R2-WIT-2)` | proven | OMN-167 / R2-WIT-2, R2-SET-7 |
| AUTH-7 | `acceptFactory` derives the local payout from the accepting party's own key, so a proposer cannot choose where the acceptor's share is paid. | Proposer sets every party's payout address to its own. | `tests/unit/omnia-factory/src/__tests__/factory.test.ts` | `acceptFactory > refuses a proposal that points the local payout elsewhere (R2-FAC-1)` | proven | R2-FAC-1 (critical) |
| AUTH-8 | Peer-driven settlement co-signing passes through the `SignerPort` policy/custody gate instead of signing directly. | Peer drives the wallet to sign outside its custody policy. | `tests/unit/omnia/src/__tests__/audit-r2-channel-hardening.test.ts` | `R2-SET-8 settlement co-signing custody gate > routes the signature through the port and refuses when policy denies` | proven | R2-SET-8 |
| AUTH-9 | A splice acceptance refuses a proposal that moves the acceptor's entitlement unless an explicit authorisation names that movement. | Peer opens with `autoAccept` and a no-op authorize callback, then takes the acceptor's balance. | `tests/unit/omnia-splice/src/__tests__/coordination.test.ts` | `AUTH-9 splice acceptance requires an explicit authorisation (R2-SPL-5) > accepts a local balance reduction only when the approval authorises that movement` | proven | R2-SPL-5. Approval must return `true`; a no-op or truthy non-decision no longer counts as consent. |

## STATE — a signed state commits to its history and cannot skip or rewind

| ID | Invariant | Adversary it defeats | Test file | Test name | Status | Note |
|---|---|---|---|---|---|---|
| STATE-1 | A new state carries every prior HTLC record, so terminal history cannot be dropped to bypass the co-signer's history check. | Peer omits settled HTLC records and smuggles a different balance. | `tests/unit/omnia/src/__tests__/omnia.test.ts` | `@totemsdk/omnia — HTLC lifecycle > keeps terminal HTLC history in the next update (R2-WIT-1)` | proven | OMN-164 / R2-WIT-1 (regression of OMN-164) |
| STATE-2 | The sequence is strictly monotonic: a rollback or a double-sign at one sequence is refused, an identical replay is idempotent. | Peer replays an older signed state to un-spend value. | `tests/unit/omnia/src/__tests__/channel-transition-fuzz.test.ts` | `channel transition properties > rejects rollback and double-signs while allowing idempotent replay` | proven | RFC-078 property |
| STATE-3 | A peer-chosen sequence jump is bounded, so a state cannot jump to the WOTS capacity ceiling and disable the channel. | Peer picks a huge sequence and burns the key budget. | `tests/unit/omnia/src/__tests__/audit-r2-signing.test.ts` | `R2-CH-3 sequence jump bound > refuses to sign a state that jumps to the capacity ceiling` | proven | R2-CH-3 |
| STATE-4 | Lineage is proven against what a real node emits (decimal amounts, placeholder input, no output coin ids), not against a convenient fixture. | Peer cites a body shape the SDK never produces to fake lineage. | `tests/unit/omnia/src/__tests__/omnia.test.ts` | `OMN-166 lineage matching against what the SDK emits > accepts a real body: decimal MINIMA amounts, placeholder input, no output coin ids` | proven | OMN-166 / R2-SET-2 (regression of OMN-166) |
| STATE-5 | A splice successor owns its own `latestCoinId` and `onChainSequence`, so a second splice can activate. | Peer reuses the predecessor's coin id to block the next splice. | `tests/unit/omnia-splice/src/__tests__/finalize.test.ts` | `finalizeSplice publication and lineage (OMN-203 / OMN-216) > R2-SPL-3: advances latestCoinId and onChainSequence to the successor` | proven | OMN-216 / R2-SPL-3 |
| STATE-6 | A factory checkpoint advances the sequence by exactly one, keeping the party set, script and value pinned. | Peer skips a checkpoint to hide an intermediate allocation. | `tests/unit/omnia-factory/src/__tests__/checkpoint.test.ts` | `OMN-058 checkpoint transition rules > rejects a sequence jump larger than one (OMN-207)` | proven | OMN-207 / R2-FAC-6 |
| STATE-7 | State-variable equality includes `MiniNumber` scale, so two values that differ only in scale are not equal. | Peer relies on scale-blind comparison to swap units. | `tests/unit/omnia/src/__tests__/audit-r2-witness-low.test.ts` | `R2-WIT-6 state variable scale is part of equality > two number variables with different MiniNumber scales are not equal` | proven | R2-WIT-6 |
| STATE-8 | The signed payload covers the carried state variables and transaction hex, so a signature cannot be re-labelled onto different state. | Peer re-attaches a valid signature to different carried state. | `tests/unit/omnia/src/__tests__/omnia.test.ts` | `@totemsdk/omnia — state authentication > binds carried stateVariables to the signed payload` | proven | OMN-039 class |

## EVIDENCE — no release, advance or close without a chain fact

| ID | Invariant | Adversary it defeats | Test file | Test name | Status | Note |
|---|---|---|---|---|---|---|
| EVIDENCE-1 | A close is finalised only from an included, sufficiently deep settlement; a status flip is not evidence. | Operator marks closed without chain evidence and stops watching. | `tests/unit/omnia-host/src/__tests__/r2-host-regressions.test.ts` | `R2-HOST-9 closeChannel evidence > leaves an unproven close closing and closes only at confirmation depth` | proven | R2-HOST-9, R2-LSP-3 |
| EVIDENCE-2 | A unilateral advance requires an update coin that carries the signed state sequence and commitment. | Peer or operator advances from an unrelated coin. | `tests/unit/omnia/src/__tests__/omnia.test.ts` | `@totemsdk/omnia — chain truth > confirmUpdateBroadcast rejects a coin that does not carry the latest state` | proven | OMN-100 |
| EVIDENCE-3 | Settlement inclusion is proven from the settlement transaction itself, never from any unspent coin at the payout address. | An unmined or unrelated coin is reported as a confirmed settlement. | `tests/unit/omnia-host/src/__tests__/methods.test.ts` | `settlementInclusion (R2-HOST-1) > does not treat an unmined settlement as included` | proven | R2-HOST-1 |
| EVIDENCE-4 | Factory activation requires funding evidence bound to that factory's commitment, not merely a conserving coin. | Two factories with the same participants accept the same coin. | `tests/unit/omnia-factory/src/__tests__/activation-gate.test.ts` | `R2-FAC-3: acceptFactory activation requires funding evidence > stays opening when the funding coin does not match the factory` | proven | R2-FAC-3, R2-FAC-2 |
| EVIDENCE-5 | A splice successor activates only from the creating transaction, and that transaction must spend the predecessor. | Peer fabricates a successor coin from another transaction. | `tests/unit/omnia-splice/src/__tests__/omnia-splice.test.ts` | `finalizeSplice > activates only a successor that the splice transaction created (OMN-074)` | proven | OMN-074 |
| EVIDENCE-6 | Provider capacity is released only on verified settlement evidence, and a peer-initiated close has its own release path. | Provider leaks or squats capacity on a local status flip. | `tests/unit/omnia-lsp-provider/src/__tests__/capacity.test.ts` | `R2-LSP-3 close releases capacity only on settlement evidence > a host success flip without evidence keeps the reservation` | proven | R2-LSP-3, R2-LSP-1 |
| EVIDENCE-7 | A cooperative factory close carries the settlement transaction to the acceptor, so the acceptor can verify what it is closing. | Proposer closes a factory with a settlement the acceptor never sees. | `tests/unit/omnia-host/src/__tests__/evidence-transport.test.ts` | `EVIDENCE-7 factory close transport payload > carries the assembled settlement transaction the acceptor co-signed` | proven | R2-HOST-2. Drives the close path: the payload carries the settlement transaction the acceptor co-signed. |
| EVIDENCE-8 | An HTLC fulfil/timeout is co-signed over the transport with its preimage and an authoritative height. | Peer receives a terminal transition it cannot verify and reports ERROR while the initiator reports success. | `tests/unit/omnia-host/src/__tests__/evidence-transport.test.ts` | `EVIDENCE-8 HTLC terminal transition over the wire > transmits the fulfilment preimage so the receiver co-signs the terminal state` | proven | R2-CH-2. Preimage half proven over the real wire path. The timeout-height half is EVIDENCE-9. |
| EVIDENCE-9 | An inbound HTLC timeout is validated against the chain tip at the time of the message, not a static configured height. | A peer co-signs a timeout the chain has not reached, or refuses a real one because the configured height is stale. | `tests/unit/omnia-host/src/__tests__/evidence-transport.test.ts` | `EVIDENCE-9 host integration wiring > reads the chain tip through the host construction, not a captured number` | proven | R2-CH-2, second half. The host supplies `chainHeight` as a live tip reader; the same host refuses a timeout below the block and accepts it once the chain reaches it, without restart. |

## PORT — ports are a reviewed, bounded namespace

| ID | Invariant | Adversary it defeats | Test file | Test name | Status | Note |
|---|---|---|---|---|---|---|
| PORT-1 | Every port a value-bearing builder emits is inside its package's declared band and the 0–255 space. | A new program claims a port outside its band or past the space. | `tests/unit/omnia-factory/src/__tests__/state-ports.test.ts` | `PORT-1 declared state-port band > refuses a party set that overflows the share band and accepts the maximum legal size` | proven | Real builders: 128 parties accepted with max share port 255, 129 refused. |
| PORT-2 | No two owners claim the same port on one coin class; fixed `*_PORT` constants are unique. | Two programs write different meanings to one port. | `tests/unit/omnia/src/__tests__/audit-r2-witness-low.test.ts` | `R2-SIGN-11 port ownership > the registry root does not share a port with the HTLC hashlock` | proven | R2-SIGN-11 |
| PORT-3 | The per-party share base is one reviewed constant (128) shared by factory and VTXO, bounding parties at 128. | A package shifts its share base and silently overlaps control ports. | `tests/unit/omnia-factory/src/__tests__/state-ports.test.ts` | `PORT-3 shared 128 share base > pins the factory and VTXO share bases to the one reviewed 128 constant` | proven | Pins FACTORY_BALANCE_PORT_BASE === POOL_SHARE_PORT_BASE === 128 and both maxima. |
| PORT-4 | Immutable ranges are pinned with `SAMESTATE` before any exit branch, so a moved clock or root cannot authorise an exit. | Operator moves the commitment root/epoch and exits on stale terms. | `tests/unit/vtxo/src/__tests__/pool-script.test.ts` | `OMN-059 VTXO pool exit branch > preserves the commitment root and epoch in every holder exit` | proven | OMN-059 |

## CONC — one writer, one leaf, one settlement

| ID | Invariant | Adversary it defeats | Test file | Test name | Status | Note |
|---|---|---|---|---|---|---|
| CONC-1 | Inbound state handlers run inside the same per-channel lock as local mutations, so they act on the post-await state. | Two co-signed states at one sequence (eltoo double-spend). | `tests/unit/omnia/src/__tests__/omnia-messaging.test.ts` | `R2-CON-3 inbound handlers take the channel lock > wraps a STATE_UPDATE in the supplied lock` | proven | R2-CON-3, R2-HOST-4 |
| CONC-2 | Duplicate delivery is deduplicated inside the critical section, so a replay cannot burn a second pair of leaves. | Replay of an identical message doubles the WOTS cost. | `tests/unit/omnia/src/__tests__/audit-r2-integration.test.ts` | `R2-CON-7 duplicate STATE_UPDATE > co-signs an identical duplicate once, even when both arrive together` | proven | R2-CON-7 |
| CONC-3 | One WOTS leaf signs at most one digest, including across update and settlement. | Same leaf signs two different payloads (key reuse). | `tests/unit/omnia-host/src/__tests__/prepare-submit-pay.test.ts` | `omnia preparePay / submitPay > OMN-049: rejects one leaf signing both the update and the settlement` | proven | OMN-049 |
| CONC-4 | The consumed-leaf registry is durable and enforced across submissions and restarts. | A leaf is reused after a process restart. | `tests/unit/omnia-host/src/__tests__/r2-con-durability.test.ts` | `R2-CON-11 consumed signing leaves > refuses a leaf used for a different digest, including after a restart` | proven | R2-CON-11, R2-HOST-7 |
| CONC-5 | Two proposals for one channel id open exactly one channel; the second is a duplicate, not an overwrite. | Peer opens a second channel over the first. | `tests/unit/omnia/src/__tests__/audit-r2-integration.test.ts` | `R2-CON-10 concurrent CHANNEL_PROPOSALs > opens the channel once; the second proposal is a duplicate, not an overwrite` | proven | R2-CON-10 |
| CONC-6 | At most one settlement is co-signed per channel and sequence. | Two conflicting settlements at one sequence. | `tests/unit/omnia/src/__tests__/audit-r2-integration.test.ts` | `R2-CON-6 settlement co-sign replay > refuses to co-sign a second, conflicting settlement at one sequence` | proven | R2-CON-6, R2-SET-1 |
| CONC-7 | A factory record write at an occupied sequence is refused by the store (CAS), not last-writer-wins. | Two writers both claim sequence `n+1`. | `tests/unit/omnia-factory/src/__tests__/durable-factory-store.test.ts` | `createDurableFactoryStore > OMN-142: refuses a conflicting write at the same sequence` | proven | OMN-142, OMN-115 |
| CONC-8 | One writer owns a factory across *all* of its record keys; concurrent VC finals cannot both claim sequence+1 through different keys. | Two code paths write the factory under different lock keys without CAS. | `tests/unit/omnia-factory/src/__tests__/vc-final-concurrency.test.ts` | `CONC-8 one factory record across concurrent VC finalisations (R2-CON-5) > applies one of two concurrent VC finals at sequence+1, refuses the other and conserves allocations` | proven | R2-CON-5. The OMN-171 plan/factory binding (assertPlanMatchesFactory) is the load-bearing guard, proven red by no-op'ing it. |
| CONC-9 | Splice mutations serialise per channel, not per splice id, so two proposals cannot un-quiesce each other. | Peer sends two concurrent splice proposals for one channel. | `tests/unit/omnia-splice/src/__tests__/coordination.test.ts` | `R2-SPL-7 per-channel splice lock > refuses a second concurrent proposal for one channel (one acceptance)` | proven | R2-SPL-7. In-flight guard after the idempotent replay branch: one acceptance per channel, proven red by removing it. |
| CONC-10 | A refused or timed-out co-sign rolls back the channel, the signing watermark and the journal as one unit. | One ACK timeout leaves the watermark sealed and bricks all later payments. | `tests/unit/omnia/src/__tests__/relay-client.test.ts` | `R2-SIGN-2 relay-client ACK-timeout rollback (CONC-10) > keeps the signed sequence after an ACK timeout and signs a different payload later (no DoubleSignError)` | proven | R2-CON-2 / R2-SIGN-2 / R2-SPL-1. Real watermark and journal; the peer never ACKs, the channel keeps the signed sequence and a different payload signs at the next sequence. |

## WIRING — a guard that is not constructed is not a guard

| ID | Invariant | Adversary it defeats | Test file | Test name | Status | Note |
|---|---|---|---|---|---|---|
| WIRING-1 | Every guard the SDK exports for a production path is constructed and reached from that path, not left as dead exported code. | A same-sequence guard exists but no host ever builds the store, so the hole stays open. | `tests/unit/omnia-factory/src/__tests__/durable-factory-store.test.ts` | `createDurableFactoryStore > R2-FAC-4: the guard is wired into the factory write path` | proven | OMN-142 / R2-FAC-4 |
| WIRING-2 | A crash-recovery journal is cleared only after its successor has been written durably. | Recovery clears the journal, loses the successor, and strands the channel. | `tests/unit/omnia-host/src/__tests__/r2-con-durability.test.ts` | `R2-CON-8 pending splice recovery > records the successor and clears the journal only after it is durable` | proven | OMN-076 / R2-CON-8 |

---

## Themes at a glance

| Theme | What it protects | Rows |
|---|---|---|
| EXIT | You can always get your money out, and only you can move it. | 5 |
| AUTH | Terms, identity and programme rules are bound before signature or funding. | 9 |
| STATE | A signed state commits to history and cannot skip, rewind or be re-labelled. | 8 |
| EVIDENCE | No close, advance or release without a chain fact. | 8 |
| PORT | Ports stay in reviewed bands, owners and bases. | 4 |
| CONC | One writer, one leaf, one settlement per sequence. | 10 |
| WIRING | Guards and journals are actually constructed and ordered. | 2 |

`--report` prints the live proven/gap split; the table above is the design
budget, not the status.
