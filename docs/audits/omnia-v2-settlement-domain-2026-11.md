# Finding — Omnia v2 settlement domain mismatch (P0), 2026-11-29

**Status:** Fixed in source. Requires an `@totemsdk/omnia` patch release and
re-funding of v2 test channels created before the fix. Real-node re-test is the
remaining acceptance step.

## Symptom

The 2026-11-28 AWS A/B v2 run reached `active`, made an off-chain payment, and
then failed on-chain settlement in both channels:

```text
totem_omniaSettle: Settlement submission failed:
  MinimaRpcError: Minima command failed: Transaction failed script verification
node: Script FAIL input:0 LET settlement=STATE(100) IF settlement THEN ...
```

The contest delay was satisfied and the funding coin was unspent. The v1 path
settled real MIN on mainnet on 2026-11-25, so this was a v2 regression.

## Root cause

The v2 eltoo script (OMN-097) pins an immutable channel domain:

```text
LET DOMAIN=STATE(103)
LET PREVDOMAIN=PREVSTATE(103)
ASSERT DOMAIN EQ PREVDOMAIN
```

The settlement/update builders write `deriveChannelDomain(channelId)` into
`STATE(103)`. The **funding** builder wrote the raw `channelId` into the
channel coin's state instead:

```ts
// packages/omnia/src/channel.ts (before)
[{ port: STATE_DOMAIN_PORT, value: channelId, type: 'hex' }]
```

`generateChannelId()` returns a 16-byte id; `deriveChannelDomain()` hashes it to
the 32-byte value the script pins. On the first on-chain spend,
`STATE(103) ≠ PREVSTATE(103)`, so `ASSERT DOMAIN EQ PREVDOMAIN` fails inside the
settlement branch. The node's error line only names the branch entry, which is
why the failing assertion was not obvious from the RPC message.

## Fix

`packages/omnia/src/channel.ts` now stores `deriveChannelDomain(channelId)` in
the funding coin's domain port. `ChannelOpeningPlan` exposes the funding draft
so the initial state is inspectable, and `deriveChannelDomain` is exported from
`@totemsdk/omnia`.

## Evidence

- Unit regression in `tests/unit/omnia/src/__tests__/omnia.test.ts`: the funding
  draft and the settlement draft carry the same derived domain, and it is not the
  raw channel id.
- Gate 0 VM harness (`scripts/omnia-channel-vm.mjs`) now covers the v2 domain
  branch on both SDK VMs:
  - matching derived domain → accept;
  - raw channel id in the funding coin → reject (**reproduces the P0**);
  - missing current/previous domain → reject;
  - v2 update with a raw funding domain → reject.
- All channel cases agree across Rust/WASM KISSVM and the TypeScript evaluator.

## Impact and recovery

- Channels funded **before** this fix store the raw channel id and cannot settle
  or update on-chain. They must be abandoned and re-funded. No mainnet value is
  involved in the 2026-11-28 test channels.
- Channels funded after the fix carry the derived domain and settle normally.
- Remaining acceptance: re-run the AWS A/B settlement on the patched release and
  record real-node inclusion (L3/L4) in
  `docs/audits/omnia-gate0-bilateral-scripts-2026-10.md`'s open item.
