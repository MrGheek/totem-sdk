# RFC-049 — Native Capital Authorization: MAST × Omnia × Eefi

Status: Draft for architectural review — proposed, not merged for implementation
Created: 2026-10-18 (revised 2026-12-01: MASH/MSHS-2 removed)
Authors: Totem SDK Contributors
Depends on: RFC-007 (Storage), RFC-008 (Federated Statechain), RFC-009 (KISSVM signature fidelity), RFC-012 (Decision), RFC-014 (Wallet/Connect), RFC-017 (Decision Receipt Graph), RFC-019 (Governed Commerce), RFC-021–023 (Industrial/Physical), RFC-032/033 (Lookup identity + Go WOTS), RFC-048 (Omnia Primitive Completeness)
Touches (proposed): `@totemsdk/omnia*` (funding/settlement boundaries), `@totemsdk/authority`, `@totemsdk/agent-policy`, `@totemsdk/identity`, `@totemsdk/manifest`, `@totemsdk/kissvm`, `@totemsdk/recursive-mast`, `@totemsdk/eefi`

> **Scope.** How **capital commitments** compose with Omnia execution and the Eefi product layer
> without making Omnia permissioned. Architecture only; no implementation is authorised by this
> RFC.
>
> **Positioning.** RFC-049 defines the **capital-authorization boundary** (a precondition); the
> Eefi product/market/risk architecture is **RFC-050**.

---

## 1. The model in one paragraph

Capital authorization is an ordinary KISSVM condition on the coin that funds a channel: a **MAST
branch set**, committed as a single `policyRoot`, whose branches check a signature over the terms
digest (`SIGNEDBY`), the state ports the covenant exposes, and whether the counterparty is allowed.
The root is data; the enforcement is the script. There is no node-level signature scheme, no
reserved state-port band, and no second verifier to keep in sync with KISSVM.

`EefiFundingTerms.policyRoot` is that commitment. Replacing an authorization policy means replacing
one hash, not re-provisioning a device or rotating a key root.

## 2. Permissionless invariant (unchanged)

**Omnia is permissionless.** Anyone may offer or take capital. No policy condition — MAST, agent
policy, or a capital agreement — may ever become a network-wide admission requirement.
*Policy-constrained is not permissioned.* Participation in Omnia requires no capital agreement, no
policy root, and no operator approval.

## 3. Why native MAST

| Requirement | Native component | Cost |
|---|---|---|
| Bind the authorization to the exact terms and the transaction | `SIGNEDBY`/`MULTISIG` over the terms digest, inside a MAST branch | single-digit ops |
| Constrain asset, cap, maturity, counterparties | state ports + `STATE`/`PREVSTATE`/`ASSERT` conditions | tens of ops |
| Keep script size bounded as policy grows | MAST — one branch is evaluated | one branch |
| Post-quantum | WOTS/tree signatures (hash-based) | already native |
| Avoid one-time-key exhaustion | tree capacity + rotation, see §6 | operational |

The KISSVM budget is **1,024 instructions**. Native signature verification consumes a handful of
them, so nearly the entire budget is available to the actual capital conditions. A verifier that
re-implements a signature scheme in script (the removed MSHS-2 path consumed 855–871 ops) leaves
almost nothing for policy and forces a reserved state-port band.

## 4. Stages

**OPEN — capital entry.** A capital agreement commits `{ policyRoot, allowedProgramHash, assetId,
maxAmountAtoms, counterparties? }` plus the operation and settlement terms; `termsHash` is the
canonical digest of all three. The funding covenant checks that the program being funded hashes to
`allowedProgramHash` and that the amount is within `maxAmountAtoms`. Nothing else about Omnia is
constrained: once funded, the channel runs its normal two-party protocol.

**CLOSE — settlement rights.** The settlement covenant pays only the committed beneficiaries
(`payoutPolicyHash`) with a recovery branch (`recoveryPolicyHash`). Omnia's own close package
already fixes the balances that a unilateral close can settle; the capital layer adds *who may be
paid at the boundary*, never a new way to move channel value unilaterally.

The distinction matters: **funding authorization does not authorize Omnia updates.** An update or
close needs both channel participants' signatures; a unilateral close broadcasts a previously
co-signed package. A capital policy cannot mint a payout.

## 5. Modes

**Model A — policy at the boundaries (recommended).** Policy governs funding and settlement
destinations only; Omnia scripts are untouched. No party cap beyond the state-port space.

**Model B — policy-aware Omnia contracts.** The channel script embeds a policy commitment and
enforces extra invariants in the update path. More powerful, and it spends instruction budget on
every update; it needs its own conformance tests before any financial-safety claim.

## 6. Key exhaustion and rotation

Omnia signs two WOTS leaves per state (`WOTS_CAPACITY_TOTAL = 4,096`), i.e. **2,048 updates per
channel**. This is the only operational ceiling the capital layer inherits.

- At 2 updates/day that is roughly three years.
- Omnia warns at 75%, 90% and 95% of capacity and refuses at 100%.
- Beyond that, a channel must **rotate**: splice (preferred — keeps the same funding lineage and
  moves `latestCoinId` to the successor) or re-open with a fresh signing index.

A reusable, stateless authorization key (e.g. a standardized stateless hash-based signature as a
*native address type*) is deliberately **out of scope** here: it would be a node-level signature
scheme, and a script-level verifier cannot fit the 1,024-op budget. If it is ever added, it must
arrive as a native address type with its own conformance vectors — not as a KISSVM script.

## 7. State-port partition

Ports are bytes, 0–255, and are per-coin namespaces. No band is reserved for a node-level scheme.

| Id | Range | Owner |
|---|---|---|
| `legacy` | 0–99 | legacy scripts, statechain |
| `omnia-control` | 100–119 | channel/factory control (100 settlement, 101 sequence, 102 commitment, 103 escape) |
| `omnia-programs` | 120–183 | channel programs (counter, meter, HTLC, vault, treasury, membership, asset) |
| `omnia-share` | 128–255 | per-party shares, base 128 → **max 128 parties** |

`scripts/check-state-ports.mjs` enforces the registry. `SAMESTATE` ranges must stay within 0–255.

## 8. Eefi contract surface

```ts
EefiFundingTerms {
  policyRoot: Hex;          // MAST branch set authorising capital entry
  allowedProgramHash: Hex;  // exact Omnia program the capital may fund
  assetId: Hex;
  maxAmountAtoms: string;
  counterparties?: string[];
}
```

`@totemsdk/eefi` remains **data and canonical digests only** — no money movement, no script
construction, no policy evaluation. Enforcement lives in `@totemsdk/kissvm` covenant builders,
`@totemsdk/omnia` channel execution, and the host's policy runtime.

## 9. What this RFC does not claim

- No standardised signature scheme is claimed. Authorization uses Minima's native WOTS/tree
  signatures.
- No unbounded authorization count. Rotation is part of the operating model (§6).
- No network-wide policy. Everything here is opt-in per coin and per capital agreement.
- No financial-safety claim beyond the proof level stated in RFC-048 §1.

## 10. Open decisions

1. **Rotation UX** — splice vs re-open at capacity; who pays the on-chain cost.
2. **Model B conformance** — which invariants are worth their per-update instruction cost.
3. **Policy-root encoding** — canonical MAST branch-set serialization for `policyRoot` (shared with
   `@totemsdk/recursive-mast`).
