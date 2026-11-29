# QVAC × Hyperswarm × Omnia reference app (TTI-009)

One agent process that exercises the three SDK surfaces together:

| Layer | Package | What the app does |
|---|---|---|
| Intelligence | `@totemsdk/qvac` | Drafts a payment intent (scripted runtime offline, native runtime with `--live-qvac`) |
| Settlement policy | `@totemsdk/agent-policy` | Per-transaction/per-day caps + recipient allowlist; the same `AgentPolicy` object Omnia's `executeIntent()` consumes |
| Transport | `@totemsdk/p2p-hub` | Broadcasts the approved order over a hardened hub (mandatory auth, topic allowlist, peer buffer cap) |

## Run

```bash
# from the repo root, after building the workspace packages
node examples/qvac-hyperswarm-omnia/src/app.mjs

# use the real native QVAC runtime (requires @qvac/sdk on this host)
node examples/qvac-hyperswarm-omnia/src/app.mjs --live-qvac

# use a real Hyperswarm DHT (requires the optional `hyperswarm` dependency)
node examples/qvac-hyperswarm-omnia/src/app.mjs --live-hyperswarm
```

The offline run is deterministic and asserts:

1. an in-policy intent is reserved, broadcast, and committed;
2. an over-cap intent is rejected and never reaches the wire;
3. a peer cannot publish to a topic it never joined;
4. a peer that floods without a frame boundary is dropped at `maxBufferBytes`.

## The Omnia handoff

The demo stops at the settlement seam because a real channel needs funded
on-chain state. The seam is the real one, not a stub:

```js
import { executeIntent } from '@totemsdk/omnia';

// `policy` is the exact ComposablePolicy used by this app.
const result = await executeIntent(channel, intent, policy, leaseProvider, signer);
```

`src/settlement.mjs` exports `settleWithOmnia()` for that call. To run it end to
end, supply a funded `OmniaChannel` (see `@totemsdk/omnia` channel docs) and a
`WotsLeaseProvider`.

## Why the hardening defaults are not optional

The hub is created with `requireAuth: true`, an explicit topic allowlist, and
`maxBufferBytes`. These map to the Tether review findings:

- optional auth → anonymous clients could drive the hub;
- allowlist-only inbound checks → a peer could inject into topics it never
  negotiated;
- pre-frame buffering → a hostile peer could grow memory on a low-RAM device.

See `packages/p2p-hub/src/index.ts` for the enforcement points.
