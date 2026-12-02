# @totemsdk/omnia-lsp-provider

Reference Omnia Liquidity Service Provider (Omnia LSP) facade: provider policy,
signed capacity quotes and a host adapter.

> **Status:** 0.1.0 — draft reference surface. See RFC-080 in
> `docs/rfc/RFC-080-OMNIA-LSP.md`.

This package does **not** hold keys, open channels or broadcast. It:

- evaluates an open request against a provider manifest;
- issues a provider-signed quote with a bound terms hash;
- delegates the channel operation to an injected host port.

The host port is where a real provider wires `@totemsdk/omnia-host` (or its own
channel runtime), channel proofs, WOTS leases and broadcast.

## Usage

```ts
import { createOmniaLspProvider } from '@totemsdk/omnia-lsp-provider';

const provider = createOmniaLspProvider({
  manifest,
  signQuote: (quote, payload) => signWithProviderIdentity(payload),
  // `open()` and `openQuote()` fund a channel only against a quote they can
  // verify, so the provider's public key verifier is required for both.
  verifyQuoteSignature: (input) => verifyProviderSignature(input),
  host: {
    async openChannel({ quote, fundingCoinId }) {
      return openChannelWithOmniaHost({ quote, fundingCoinId });
    },
    async closeChannel(channelId) {
      return closeChannelWithOmniaHost(channelId);
    },
  },
});

const decision = provider.evaluate({
  providerId: manifest.providerId,
  consumerAddress: 'Mx…',
  tokenId: '0x00',
  localAmount: '100',
  remoteAmount: '100',
  direction: 'both',
});
```

### Quotes reserve capacity, so they need the authenticated consumer

`quote()` and `open()` reserve the provider-side amount until the quote expires
or the channel closes. Pass the identity your API layer authenticated; without
one both fail closed (`Quote rejected: the authenticated consumer identity is
required to reserve provider capacity`) so an anonymous caller cannot squat the
advertised capacity for a quote TTL. `openQuote()` has always required the same
identity. Set `requireConsumerBinding: false` only behind a caller that has
already authenticated the consumer.

```ts
await provider.quote(request, { consumer: { partyId: session.partyId } });
await provider.open(request, funding, { consumer: { partyId: session.partyId } });
```

### One redemption gate for `open()` and `openQuote()`

`open()` issues and redeems a quote in one call, but it does not skip the
checks `openQuote()` performs: expiry, the provider identity binding, signature
and terms verification (`verifyQuoteSignature`), and the redemption-time policy
re-check all run on both paths (R2-LSP-9). A provider whose signer produces a
signature its own verifier rejects funds nothing — the channel is only opened
against a quote that verifies. Configure `verifyQuoteSignature` for either
method; without it, redemption fails closed (`QUOTE_INVALID`).

### The quote ledger contract is checked at construction

`commit`, `releaseChannel` and `prune` are required of every
`OmniaLspQuoteLedger`. The facade also checks them at runtime and refuses to
construct with a ledger that lacks them, naming the missing methods (R2-LSP-8):
a pre-OMN-148 store would otherwise never release a settled channel, or throw
after a channel was already funded.

### Releasing capacity requires settlement evidence

A host `closeChannel` result of `{ success: true }` is a local status flip, not
proof that the capital moved, so it does not release capacity. Configure
`verifyCloseEvidence` (normally a chain lookup) and pass `minCloseConfirmations`
if one confirmation is not enough:

```ts
const provider = createOmniaLspProvider({
  manifest,
  host,
  signQuote,
  verifyCloseEvidence: async ({ settlementTxId, confirmations }) =>
    (await chain.confirmations(settlementTxId)) >= confirmations,
});

// The host may report the settlement it observed…
const closed = await provider.close('0xchannel');
if (closed.success && !closed.capacityReleased) {
  // …or your operator can supply it later. Capacity is still committed.
}

// A peer-initiated close the provider never performed:
await provider.releaseChannel({
  channelId: '0xchannel',
  settlementTxId: '0x…',
  confirmations: 3,
});
```

`releaseChannel` is the release path that does not depend on who initiated the
close. Both paths fail closed: no verifier, too few confirmations, a verifier
that rejects or throws, evidence for another channel, or a ledger that cannot
release by channel all leave the reservation committed and report an error code.

### Durable capacity accounting

The default quote ledger is in-process. Inject `createStorageQuoteLedger` to
keep reservations, the quote→channel binding and the release path across a
restart, on top of any CAS-capable `@totemsdk/storage` adapter:

```ts
import { createStorageQuoteLedger } from '@totemsdk/omnia-lsp-provider';
import { SqliteStore } from '@totemsdk/storage/sqlite';

const quoteLedger = createStorageQuoteLedger({ adapter: new SqliteStore(dbPath) });
```

It requires a durable acknowledgement and CAS by default and refuses a
`MemoryStore` unless you explicitly pass `requireAckMode: 'volatile'` for tests.

## omnia-host adapter

`createOmniaHostProviderHost` adapts an `omnia-host` method registry:

```ts
import { createHostMethods } from '@totemsdk/omnia-host';
import { createOmniaHostProviderHost } from '@totemsdk/omnia-lsp-provider';

const host = createOmniaHostProviderHost({
  methods: createHostMethods(hostContext),
});
```

It maps the consumer-side quote into the provider's `totem_omniaOpenChannel`
call, swapping the channel sides (provider side becomes host-local, consumer
side becomes host-remote), and delegates `totem_omniaCloseChannel`.

Funding material is optional. Pass `fundingCoinId` plus the node proof fields
when the provider already selected a coin. Omit them to let `omnia-host`
select a sendable coin and build the funding witness from its own wallet/node:

```ts
await provider.open(request); // host selects the provider funding coin
await provider.open(request, { fundingCoinId: '0x…', fundingPubkey: '0x…', fundingScript: 'RETURN …' });
```

`contestDelayBlocks` is optional. Omit it for the host/program default (normally
the 256-block mainnet floor); test/dev hosts may pass a shorter value when
`OMNIA_ALLOW_SHORT_CONTEST_DELAY=1`.

## Security notes

- Quotes are not authoritative until signed.
- `evaluateOpenRequest` is admission policy, not a capacity reservation.
- The host MUST re-check the funding coin, channel state, capacity and quote
  freshness before co-signing.
- A dApp or provider MUST NOT supply the consumer's funding witness.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
