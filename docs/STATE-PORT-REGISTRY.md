# State-port registry

Ports are bytes (`0–255`) and are **per-coin namespaces**: two packages may use the same port
number on different coins, but a single coin's scripts must not overlap unless the package declares
it.

No band is reserved for a node-level signature scheme. Authorization is native KISSVM
(`SIGNEDBY`/`MULTISIG` over the terms digest), so the whole port space is available to package
bands.

Machine-readable source: [`scripts/state-port-registry.json`](../scripts/state-port-registry.json),
enforced by `npm run validate:ports`, which runs two gates:

| Gate | Proves |
|---|---|
| `scripts/check-state-ports.mjs` | every script it can build stays inside its package's declared bands and the 256-port space |
| `scripts/check-port-ownership.mjs` | every fixed `*_PORT` constant is a **reviewed** allocation: unique within its coin class, inside a declared band, and present in `scripts/port-allocations.json` |

The band gate alone cannot catch two programs inside one band claiming the same
number, so ownership is tracked explicitly. Adding a `*_PORT` constant without
regenerating the table (`node scripts/check-port-ownership.mjs --write` after
review) fails the gate; so does deleting a constant and leaving a stale entry.
The release workflow runs the ownership gate before publishing.

## Bands

| Id | Range | Owner | Notes |
|---|---|---|---|
| `legacy` | 0–99 | legacy scripts, statechain | general/legacy state ports |
| `proof-anchor` | 0–0 | native proof-anchor adapter | one commitment port on a dedicated anchor coin class; `proof`/`proofgraph` stay chain-neutral; never composed with legacy/statechain or Omnia scripts |
| `omnia-control` | 100–119 | `omnia*` | 100 settlement, 101 sequence, 102 commitment, 103 escape |
| `omnia-programs` | 120–183 | `omnia` (`program.ts`) | counter 120–122, meter 130–133, HTLC 140–144, vault 150–152, treasury 160–164, membership 170–172, asset 180–183, registry root 145 |
| `omnia-composition` | 184–199 | `omnia` (composition planner) | composition/analysis ports (190–192 in use) |
| `omnia-share` | 128–255 | `omnia-factory`, `vtxo` | per-party shares, base 128 → **max 128 parties** |

## Package assignment

| Package | Coin class | Bands |
|---|---|---|
| `proof-anchor` | proof-anchor | `proof-anchor` |
| `statechain` | statechain | `legacy` |
| `omnia` | channel | `omnia-control`, `omnia-programs` |
| `omnia-factory` | factory | `omnia-control`, `omnia-share` |
| `vtxo` | vtxo | `omnia-control`, `omnia-share` |

## Share bases

| Package | Export | Value |
|---|---|---|
| `omnia-factory` | `FACTORY_BALANCE_PORT_BASE` | 128 |
| `vtxo` | `POOL_SHARE_PORT_BASE` | 128 |

`proof` and `proofgraph` do not own a port band: they are pure proof-envelope and local graph packages. `chain-provider` is chain read/transport, and `tx-builder` owns generic state-output construction (`recipientState` / `storeState`). The native proof-anchor adapter owns the `proof-anchor` band and composes those primitives.

The participant/holder cap is the port space itself:

```ts
STATE_PORT_COUNT = 256;
FACTORY_MAX_PARTICIPANTS = STATE_PORT_COUNT - FACTORY_BALANCE_PORT_BASE; // 128
POOL_MAX_HOLDERS        = STATE_PORT_COUNT - POOL_SHARE_PORT_BASE;       // 128
```

## Rules

- **R-PORT-1** — No band is reserved for a node-level scheme; every port `0–255` may be claimed.
- **R-PORT-2** — Variable-length bands (party shares) are allocated contiguously from their base.
- **R-PORT-3** — No `STATE`/`PREVSTATE` port may exceed 255, and no `SAMESTATE` range may address
  ports outside the declared bands.
- **R-PORT-4** — A composite transaction must publish a port-allocation table and pass the
  instruction-budget check.

## Instruction budget

Every value-bearing script must stay within the KISSVM limit (`1024` instructions). Native
authorization costs a handful of them, so the budget is spent on state and payment conditions
rather than on a signature verifier.
