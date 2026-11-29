# @totemsdk/eefi

Neutral Eefi generic contracts (RFC-050 §5): capital, market, risk and exercise
agreement schemas with canonical, domain-separated digests and fail-closed
validation.

This package is deliberately **data + digests only**. It performs no money
movement, no script construction and no policy evaluation.

## Boundary

| Concern | Home |
|---|---|
| Eefi contract schemas, digests, validation | `@totemsdk/eefi` (this package) |
| P-EXIT / collateral / oracle / membership covenant builders | `@totemsdk/kissvm` |
| Oracle policy / quorum runtime | `@totemsdk/proof` |
| Signed negotiation and quote canonicalisation | `@totemsdk/edge` |
| Channel funding, updates, settlement | `@totemsdk/omnia` |

Product-specific terms (option strikes, tranche waterfalls, credit schedules)
are a product-layer concern and are out of scope here.

## Contracts

- `EefiCapitalAgreement` — binds MASH authorisation to Omnia terms and
  settlement rights. `termsHash` commits `{ funding, operation, settlement }`.
- `EefiMarketAgreement` — a signed, finite, executable quote. `quoteId`
  commits the quote body excluding `quoteId` and `signatureRef`.
- `EefiRiskPolicyRef` — a declarative risk policy. `policyId` commits the body
  excluding `policyId`.
- `EefiExerciseCovenant` — the P-EXIT descriptor (condition + exact payout
  paths); the script is built by `@totemsdk/kissvm`.

## Execution binding (RFC-087)

`EefiExecutionBindingV1` ties a negotiated agreement to the exact enforcement
profile that will execute it. `validateEefiExecutionBinding(binding, agreement)`
fails closed on a mismatched terms hash, payout/recovery policy, asset, program
manifest or condition policy, and on a missing nonce, expiry or mandate.

```ts
import { validateEefiExecutionBinding } from '@totemsdk/eefi';

validateEefiExecutionBinding(binding, agreement); // throws on any mismatch
```

## Evidence-conditioned escrow (RFC-087 ESC-1)

`createEefiEscrow` and `applyEefiEscrowObservation` form a pure state machine:
each verified milestone releases `pricePerReleaseAtoms`, a disputed observation
freezes, expiry refunds the remainder, and a duplicate observation id never
double-releases. No money moves here; the caller turns the plan into an Omnia
settlement instruction.

```ts
import { applyEefiEscrowObservation, createEefiEscrow } from '@totemsdk/eefi';

const escrow = createEefiEscrow({
  escrowId: 'escrow-1',
  principalAtoms: '1000',
  pricePerReleaseAtoms: '100',
  payerId: 'buyer',
  beneficiaryId: 'seller',
  expiryBlock: '500',
});

const plan = applyEefiEscrowObservation({
  state: escrow,
  observation: { observationId: 'delivery-1', accepted: true },
  currentBlock: 120n,
});
```

## Verified spot exchange (RFC-054 v1)

`createEefiSpotAcceptance`, `createEefiSpotReservation` and
`createEefiSpotSwap` bind a taker's acceptance and both exclusive reservations
to a signed quote. `applyEefiSpotEvent` runs the atomic two-leg state machine:
claims require the shared hashlock and verified evidence (`confirmed`,
`offchain-final` or `reconciled`); after a leg's timelock only the refund path
is valid; a claim on one leg and a refund on the other is surfaced as
`PARTIAL_SETTLEMENT`. No money moves here — Omnia/edge/kissvm execute what this
validates.

```ts
import {
  applyEefiSpotEvent,
  createEefiSpotAcceptance,
  createEefiSpotSwap,
  eefiSpotHashlock,
} from '@totemsdk/eefi';

const acceptance = createEefiSpotAcceptance(quote, {
  takerId: quote.takerId,
  domain: quote.domain,
  signatureRef: quote.signatureRef,
  acceptedAtBlock: '100',
});
const swap = createEefiSpotSwap({
  quote,
  acceptance,
  terms: { /* baseAmountAtoms, quoteAmountAtoms, ... */ },
  reservations,
  hashlock: eefiSpotHashlock(secret),
  baseTimelockBlock: '300',
  quoteTimelockBlock: '350',
  currentBlock: '100',
});
const locked = applyEefiSpotEvent(swap, { type: 'lock', leg: 'base' }, '100');
```

## Same-asset netting (RFC-088)

`planNetting` produces a deterministic multilateral netting **proposal**:
integer atoms only, a single `(networkId, assetId, assetScale)` scope, canonical
sorting, a sum-zero assertion and deterministic debtor/creditor pairing.
Disputed, duplicate, already-discharged and no-consent obligations are excluded;
mixed assets never cancel. It moves no money and is not proof of discharge.

```ts
import { planNetting } from '@totemsdk/eefi';

const plan = planNetting({ networkId, assetId, obligations });
// plan.netPositions, plan.transfers, plan.grossTotal, plan.netTotal
```

## Digests

All digests reuse `@totemsdk/core`'s canonical JSON and SHA3-256:

- `eefiCapitalTermsHash(agreement)`
- `eefiMarketQuoteDigest(agreement)`
- `eefiRiskPolicyId(policy)`
- `eefiExerciseCovenantHash(covenant)`

Domains are versioned (`eefi:capital-terms:v1`, etc.) and results are
`0x`-prefixed 32-byte hashes.

## Validation

```ts
import {
  eefiCapitalTermsHash,
  validateEefiContract,
  type EefiCapitalAgreement,
} from '@totemsdk/eefi';

const agreement: EefiCapitalAgreement = {
  version: 'eefi-capital/v1',
  termsHash: '0x00',
  funding: {
    mashPolicyRoot: '0x' + '11'.repeat(32),
    allowedProgramHash: '0x' + '22'.repeat(32),
    assetId: '0x00',
    maxAmountAtoms: '1000',
  },
  operation: {
    channelProgramId: 'eltoo-payment',
    maturityBlock: '100',
    stateRulesHash: '0x' + '33'.repeat(32),
  },
  settlement: {
    payoutPolicyHash: '0x' + '44'.repeat(32),
    recoveryPolicyHash: '0x' + '55'.repeat(32),
  },
};

agreement.termsHash = eefiCapitalTermsHash(agreement);

validateEefiContract(agreement); // throws EefiValidationError if invalid
```

Validation checks structure, hex, atom strings, basis points, and that any
committed identifier matches its canonical digest.


## Testing

Tests live outside the published package in `tests/unit/eefi/`. Package `test:*` scripts are repository delegates.
