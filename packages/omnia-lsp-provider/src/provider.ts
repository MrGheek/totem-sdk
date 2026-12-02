import {
  parseDecimalUnits,
  verifyOpenQuote,
  type OmniaLspManifest,
  type OmniaLspOpenQuote,
  type OpenQuoteSigningPayload,
} from '@totemsdk/omnia-lsp';
import {
  checkAvailableProviderFunds,
  evaluateOpenRequest,
  hasCapacity,
  type OmniaLspOpenDecision,
  type OmniaLspOpenRequest,
  type OmniaLspProviderPolicy,
} from './policy.js';
import {
  createUnsignedOpenQuote,
  signOpenQuote,
  type UnsignedOmniaLspOpenQuote,
} from './quote.js';
import { createMemoryQuoteLedger, type OmniaLspQuoteLedger } from './ledger.js';

/**
 * Optional funding inputs for a provider-hosted open.
 *
 * A provider that already selected its funding coin can pass the coin id plus
 * the node proof material. A provider that wants the host to select a coin can
 * omit all of these; `omnia-host` then selects a sendable coin and builds the
 * funding witness from its own wallet/node.
 */
export interface OmniaLspHostFunding {
  /** Address to select the provider funding coin from (simple wallet address). */
  fundingAddress?: string;
  fundingCoinId?: string;
  fundingPubkey?: string;
  fundingScript?: string;
  fundingCoinProofsHex?: string | string[];
  /**
   * Channel contest delay. Omit for the host/program default (normally 256).
   * Test/dev hosts may pass a shorter value when OMNIA_ALLOW_SHORT_CONTEST_DELAY=1.
   */
  contestDelayBlocks?: number;
}

export interface OmniaLspHostOpenInput extends OmniaLspHostFunding {
  quote: OmniaLspOpenQuote;
}

export interface OmniaLspHostOpenResult {
  success: boolean;
  channelId?: string;
  fundingTxId?: string;
  error?: string;
  errorCode?: string;
}

export interface OmniaLspHostCloseResult {
  success: boolean;
  error?: string;
  errorCode?: string;
  /**
   * R2-LSP-3: evidence the host observed that the channel's capital actually
   * moved. A bare `success: true` is a local status flip, so it is not
   * evidence; only a result carrying a settlement transaction that the provider
   * can verify releases capacity.
   */
  settlement?: OmniaLspChannelSettlementEvidence;
  /**
   * R2-LSP-3: true only when capacity was released against verified settlement
   * evidence. `undefined`/`false` after a successful close means the
   * reservation is still committed and can only be freed by `releaseChannel`.
   */
  capacityReleased?: boolean;
  /** Why a successful close did not release capacity (R2-LSP-3). */
  capacityReleaseError?: string;
}

/**
 * R2-LSP-3: proof that channel capital is no longer at risk.
 *
 * `closeChannel()` returning `{ success: true }` means only that a local record
 * changed; it says nothing about whether a settlement transaction exists or has
 * confirmations. A release therefore requires an independently checkable
 * transaction id plus a confirmation depth, and the provider verifies it
 * through the injected verifier before it frees the reservation.
 */
export interface OmniaLspChannelSettlementEvidence {
  /** The channel this evidence settles. Must match the release target. */
  channelId: string;
  /** Transaction id of the close/settlement transaction. */
  settlementTxId: string;
  /** Confirmation depth observed for `settlementTxId`. */
  confirmations: number;
}

/** Result of an evidence-gated capacity release (R2-LSP-3 / R2-LSP-4). */
export interface OmniaLspCapacityReleaseResult {
  released: boolean;
  error?: string;
  errorCode?: string;
}

/**
 * Host port implemented by the provider runtime (for example an `omnia-host`
 * wrapper). The LSP package owns policy and quotes; the host owns channel
 * construction, signing and broadcast.
 */
export interface OmniaLspProviderHost {
  openChannel(input: OmniaLspHostOpenInput): Promise<OmniaLspHostOpenResult>;
  closeChannel?(channelId: string): Promise<OmniaLspHostCloseResult>;
}

/** The authenticated caller's identity, supplied by the API layer. */
export interface OmniaLspConsumerIdentity {
  address?: string;
  partyId?: string;
  publicKeyDigest?: string;
}

export interface OmniaLspProviderConfig {
  manifest: OmniaLspManifest;
  host: OmniaLspProviderHost;
  policy?: OmniaLspProviderPolicy;
  /** Provider identity signer for quotes. Required for quote issuance. */
  signQuote: (
    quote: UnsignedOmniaLspOpenQuote,
    payload: OpenQuoteSigningPayload,
  ) => Promise<string> | string;
  /**
   * Verify a provider quote signature over `domain|termsHash` (OMN-066).
   * Required to redeem a quote with `openQuote` or `open`; when absent,
   * redemption fails closed rather than trusting an unverified quote. `open()`
   * issues and redeems in one call, but that is not a reason to skip the check
   * (R2-LSP-9): a provider that signs its own quotes still has to prove the
   * signed terms are the ones it funds.
   */
  verifyQuoteSignature?: (
    input: OpenQuoteSigningPayload & { signature: string; quote: OmniaLspOpenQuote },
  ) => boolean | Promise<boolean>;
  /**
   * Durable reservation ledger (OMN-068). Defaults to an in-process ledger,
   * which enforces concurrency limits but does not survive a restart.
   */
  quoteLedger?: OmniaLspQuoteLedger;
  /**
   * Require `quote`/`open` and `openQuote` to be given the authenticated
   * consumer so the quote can be bound to it and capacity cannot be reserved by
   * an anonymous caller (OMN-066, R2-LSP-6). Default true — pass false only for
   * a caller that has already authenticated the quote's consumer outside this
   * facade.
   */
  requireConsumerBinding?: boolean;
  /**
   * R2-LSP-3: verify channel-close settlement evidence, normally with a chain
   * lookup for `settlementTxId` at the claimed depth. Capacity is released only
   * when this returns true. When it is absent, `close()` and `releaseChannel()`
   * never release capacity: a local status flip is not settlement evidence.
   */
  verifyCloseEvidence?: (
    evidence: OmniaLspChannelSettlementEvidence,
  ) => boolean | Promise<boolean>;
  /** R2-LSP-3: minimum confirmation depth for close evidence. Default 1. */
  minCloseConfirmations?: number;
  /** Default quote TTL. Default 60s. */
  quoteTtlMs?: number;
  /** Clock injection for deterministic tests. The provider clock is authoritative. */
  now?: () => number;
}

export interface OmniaLspOpenQuoteOptions {
  /** Identity of the already-authenticated caller redeeming this quote. */
  consumer?: OmniaLspConsumerIdentity;
}

export interface OmniaLspProvider {
  manifest(): OmniaLspManifest;
  evaluate(request: OmniaLspOpenRequest): OmniaLspOpenDecision;
  /**
   * Issue a signed quote and reserve the provider-side amount. When
   * `requireConsumerBinding` is not false (the default), `options.consumer` must
   * be the authenticated caller (R2-LSP-6).
   */
  quote(
    request: OmniaLspOpenRequest,
    options?: OmniaLspOpenQuoteOptions,
  ): Promise<OmniaLspOpenQuote>;
  /**
   * Quote then redeem in one step; `options` is the quote's consumer binding.
   * Issuing and redeeming internally does not relax the redemption checks:
   * `open()` goes through the same verification gate as `openQuote()` (R2-LSP-9),
   * so `verifyQuoteSignature` must be configured for either path.
   */
  open(
    request: OmniaLspOpenRequest,
    funding?: OmniaLspHostFunding | string,
    options?: OmniaLspOpenQuoteOptions,
  ): Promise<OmniaLspHostOpenResult>;
  openQuote(
    quote: OmniaLspOpenQuote,
    funding?: OmniaLspHostFunding | string,
    options?: OmniaLspOpenQuoteOptions,
  ): Promise<OmniaLspHostOpenResult>;
  /**
   * Ask the host to close a channel. Capacity is released only when the host
   * result (or `evidence`) carries settlement evidence this provider verifies
   * (R2-LSP-3).
   */
  close(
    channelId: string,
    evidence?: OmniaLspChannelSettlementEvidence,
  ): Promise<OmniaLspHostCloseResult>;
  /**
   * R2-LSP-4: release capacity for a channel this provider did not close — a
   * peer-initiated cooperative or unilateral close, or a lost close response.
   * This is the release path that does not depend on who initiated the close;
   * it requires verified settlement evidence and fails closed otherwise.
   */
  releaseChannel(
    evidence: OmniaLspChannelSettlementEvidence,
  ): Promise<OmniaLspCapacityReleaseResult>;
}

function assertAllowed(decision: OmniaLspOpenDecision): void {
  if (!decision.allowed) {
    throw new Error(`Open request rejected: ${decision.errors.join('; ')}`);
  }
}

/**
 * R2-LSP-8: the ledger contract is enforced at construction, not at release.
 *
 * `commit`, `releaseChannel` and `prune` are required on `OmniaLspQuoteLedger`
 * now, but a TypeScript interface is erased at runtime: an older durable ledger
 * object (a pre-OMN-148 store injected from another package, a JS adapter, a
 * serialized proxy) still type-checks when cast and is accepted here. Without
 * `releaseChannel` such a ledger silently never frees a settled channel; without
 * `commit` the failure is worse — `redeem()` throws a TypeError *after* the host
 * has funded the channel, leaving a committed reservation that no channel can
 * release. Refuse the ledger up front so the misconfiguration is a startup
 * error naming the missing methods instead of a silent capacity leak.
 */
const REQUIRED_LEDGER_METHODS = [
  'reserve',
  'consume',
  'release',
  'commit',
  'releaseChannel',
  'outstanding',
  'prune',
] as const;

function assertQuoteLedgerContract(ledger: OmniaLspQuoteLedger): void {
  const missing = REQUIRED_LEDGER_METHODS.filter(
    (method) => typeof (ledger as unknown as Record<string, unknown>)[method] !== 'function',
  );
  if (missing.length > 0) {
    throw new Error(
      `quote ledger is missing required method(s): ${missing.join(', ')} — `
      + 'a ledger without commit/releaseChannel cannot bind a quote to the channel it funded '
      + 'or release that channel\'s capacity, so it would leak provider capacity silently (R2-LSP-8)',
    );
  }
}

function reject(error: string, errorCode: string): OmniaLspHostOpenResult {
  return { success: false, error, errorCode };
}

function fundingInput(funding?: OmniaLspHostFunding | string): OmniaLspHostFunding {
  return typeof funding === 'string' ? { fundingCoinId: funding } : funding ?? {};
}

/**
 * R2-LSP-6: bind a capacity-reserving quote to the identity the API layer
 * authenticated.
 *
 * `request.consumerAddress` / `partyId` / `publicKeyDigest` are caller-supplied.
 * Before this check, anyone could ask for a quote, reserve the provider's whole
 * advertised capacity for the quote TTL, and never redeem it — a cheap denial of
 * service for every real consumer. Redemption already required the bound
 * consumer (OMN-066); issuance must not reserve capital without one.
 */
function consumerBindingError(
  request: OmniaLspOpenRequest,
  consumer?: OmniaLspConsumerIdentity,
): string | undefined {
  if (!consumer || (!consumer.address && !consumer.partyId && !consumer.publicKeyDigest)) {
    return 'the authenticated consumer identity is required to reserve provider capacity';
  }
  if (consumer.address !== undefined && consumer.address !== request.consumerAddress) {
    return 'consumerAddress does not match the authenticated consumer';
  }
  if (consumer.partyId !== undefined && consumer.partyId !== request.consumerPartyId) {
    return 'consumerPartyId does not match the authenticated consumer';
  }
  if (
    consumer.publicKeyDigest !== undefined
    && consumer.publicKeyDigest !== request.consumerPublicKeyDigest
  ) {
    return 'consumerPublicKeyDigest does not match the authenticated consumer';
  }
  return undefined;
}

/**
 * Reference provider facade.
 *
 * It does not hold keys, open channels or broadcast. It applies policy, issues
 * signed quotes, reserves provider capacity and delegates the channel operation
 * to the injected host.
 */
export function createOmniaLspProvider(config: OmniaLspProviderConfig): OmniaLspProvider {
  const now = config.now ?? Date.now;
  const ledger = config.quoteLedger ?? createMemoryQuoteLedger();
  // R2-LSP-8: reject an incomplete ledger before it can reserve anything.
  assertQuoteLedgerContract(ledger);
  // R2-LSP-3: one confirmation in the default policy; embedders that need a
  // settlement depth can raise it and are expected to check depth again inside
  // `verifyCloseEvidence`.
  const minCloseConfirmations = config.minCloseConfirmations ?? 1;
  let quoteCounter = 0;

  // R2-LSP-2: serialise "read outstanding, then reserve" so concurrent quotes
  // cannot both pass a capacity check that only one of them satisfies.
  let reservationChain: Promise<unknown> = Promise.resolve();
  const withReservationLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const run = reservationChain.then(fn, fn);
    reservationChain = run.then(() => undefined, () => undefined);
    return run;
  };

  /**
   * Re-apply admission to a quote that is being redeemed (OMN-066). The quote
   * does not carry `direction` or the lease flag, so this uses the conservative
   * `both` direction and derives lease from the quoted lease fee.
   */
  function quoteAsRequest(quote: OmniaLspOpenQuote): OmniaLspOpenRequest {
    return {
      providerId: quote.providerId,
      consumerAddress: quote.consumerAddress,
      consumerPartyId: quote.consumerPartyId,
      consumerPublicKeyDigest: quote.consumerPublicKeyDigest,
      ...(quote.consumerSettlementAddress !== undefined
        ? { consumerSettlementAddress: quote.consumerSettlementAddress }
        : {}),
      ...(quote.consumerTransportPubkey !== undefined
        ? { consumerTransportPubkey: quote.consumerTransportPubkey }
        : {}),
      tokenId: quote.tokenId,
      localAmount: quote.localAmount,
      remoteAmount: quote.remoteAmount,
      direction: 'both',
      ...(quote.leaseFee !== undefined ? { lease: true } : {}),
    };
  }

  async function quote(
    request: OmniaLspOpenRequest,
    options?: OmniaLspOpenQuoteOptions,
  ): Promise<OmniaLspOpenQuote> {
    const issuedAt = now();
    // R2-LSP-6: a quote reserves capacity, so it needs an authenticated
    // consumer for the same reason redemption does (OMN-066).
    if (config.requireConsumerBinding !== false) {
      const binding = consumerBindingError(request, options?.consumer);
      if (binding) throw new Error(`Quote rejected: ${binding}`);
    }
    const decision = evaluateOpenRequest(config.manifest, request, config.policy, issuedAt);
    assertAllowed(decision);

    const unsigned = createUnsignedOpenQuote({
      manifest: config.manifest,
      request,
      now: issuedAt,
      ttlMs: config.quoteTtlMs,
      quoteId: `quote-${issuedAt.toString(36)}-${(++quoteCounter).toString(36)}`,
    });
    const signed = await signOpenQuote(unsigned, config.signQuote);

    const remote = parseDecimalUnits(signed.remoteAmount);
    if (!remote.ok) throw new Error(`cannot reserve provider capacity: ${remote.error}`);

    // R2-LSP-2: reading the outstanding total and reserving must be one step.
    // Two concurrent quotes otherwise both see the pre-reservation total, both
    // pass, and their sum exceeds the advertised capacity.
    return withReservationLock(async () => {
      // R2-LSP-6: a durable ledger only reclaims expired and released records
      // when it is asked to, and nothing ever asked. Prune under the lock before
      // measuring, so a TTL that has already elapsed cannot keep counting (or
      // keep occupying durable rows) against a new reservation.
      await ledger.prune(issuedAt);

      // Outstanding reservations count against the same capacity the manifest
      // advertises, so concurrent quotes cannot collectively exceed it (OMN-068).
      if (decision.asset) {
        const outstanding = await ledger.outstanding(
          signed.tokenId,
          config.manifest.providerId,
          issuedAt,
        );
        if (!hasCapacity(decision.asset, request.direction, outstanding + remote.units)) {
          throw new Error(
            'Open request rejected: provider capacity is exhausted by outstanding quotes',
          );
        }
        // R2-LSP-10: `availableProviderFunds` is provider-wide. The per-request
        // check in admission passes for every 400-unit request against 1000
        // spendable units; only this aggregate stops the third.
        const funds = checkAvailableProviderFunds(
          config.policy ?? {},
          outstanding,
          remote.units,
        );
        if (!funds.ok) {
          throw new Error(
            `Open request rejected: ${funds.error} (outstanding reservations count against availableProviderFunds)`,
          );
        }
      }

      await ledger.reserve({
        quoteId: signed.quoteId,
        providerId: config.manifest.providerId,
        tokenId: signed.tokenId,
        amount: signed.remoteAmount,
        amountUnits: remote.units,
        expiresAt: signed.expiresAt,
        state: 'reserved',
        updatedAt: issuedAt,
      });

      return signed;
    });
  }

  async function redeem(
    quote: OmniaLspOpenQuote,
    funding?: OmniaLspHostFunding | string,
  ): Promise<OmniaLspHostOpenResult> {
    const consumed = await ledger.consume(quote.quoteId, now());
    if (consumed === 'unknown') {
      return reject(
        `Quote ${quote.quoteId} was not issued by this provider`,
        'QUOTE_NOT_ISSUED',
      );
    }
    if (consumed === 'expired') {
      return reject('Quote expired', 'QUOTE_EXPIRED');
    }
    if (consumed === 'already-consumed') {
      return reject(`Quote ${quote.quoteId} has already been used`, 'QUOTE_ALREADY_CONSUMED');
    }

    // R2-LSP-1: a thrown host call is not proof that nothing was funded — the
    // channel may exist and only the response failed. The reservation stays
    // consumed, so the quote cannot fund a second channel; reconciliation
    // releases it through `releaseChannel` once the channel is known not to
    // exist. Releasing here made the quote redeemable again (OMN-185).
    const result = await config.host.openChannel({
      quote,
      ...fundingInput(funding),
    });
    if (result?.success === true && typeof result.channelId === 'string') {
      // OMN-148: the commitment becomes real here; keep it counting until the
      // channel closes.
      await ledger.commit(quote.quoteId, result.channelId, now());
    } else if (result?.success !== true) {
      // Nothing was funded, so the capacity goes back rather than being burned.
      await ledger.release(quote.quoteId, now());
    }
    return result;
  }

  /**
   * R2-LSP-3 / R2-LSP-4: the single capacity-release gate.
   *
   * Every release — the provider's own close, a peer-initiated close seen by an
   * operator, or a lost close response — passes through here, and nothing is
   * released unless the settlement evidence is well formed, deep enough and
   * approved by the injected chain verifier. The two failure modes this closes:
   *
   *  - a host `{ success: true }` is a local status flip, not proof that capital
   *    moved, so releasing on it can hand the same capacity to a second
   *    consumer while the first channel still holds the provider's funds;
   *  - without a release path that ignores who initiated the close, a
   *    peer-initiated close leaves the reservation committed forever.
   *
   * It fails closed on every missing piece: no evidence, no verifier, a
   * verifier that throws, or a ledger that cannot release by channel.
   */
  async function releaseChannelCapacity(
    evidence: OmniaLspChannelSettlementEvidence | undefined,
  ): Promise<OmniaLspCapacityReleaseResult> {
    if (!evidence || typeof evidence.channelId !== 'string' || evidence.channelId.trim() === '') {
      return {
        released: false,
        error: 'no channel settlement evidence was supplied',
        errorCode: 'EVIDENCE_MISSING',
      };
    }
    if (
      typeof evidence.settlementTxId !== 'string'
      || evidence.settlementTxId.trim() === ''
    ) {
      return {
        released: false,
        error: 'settlement evidence has no settlementTxId',
        errorCode: 'EVIDENCE_INVALID',
      };
    }
    if (
      !Number.isInteger(evidence.confirmations)
      || evidence.confirmations < minCloseConfirmations
    ) {
      return {
        released: false,
        error: `settlement evidence has ${String(evidence.confirmations)} confirmation(s), policy requires ${minCloseConfirmations}`,
        errorCode: 'EVIDENCE_UNCONFIRMED',
      };
    }
    if (!config.verifyCloseEvidence) {
      return {
        released: false,
        error: 'no close-evidence verifier is configured, so settlement cannot be established',
        errorCode: 'EVIDENCE_UNVERIFIED',
      };
    }
    let verified = false;
    try {
      verified = await config.verifyCloseEvidence(evidence);
    } catch (error) {
      return {
        released: false,
        error: `close evidence could not be verified: ${error instanceof Error ? error.message : String(error)}`,
        errorCode: 'EVIDENCE_UNVERIFIED',
      };
    }
    if (!verified) {
      return {
        released: false,
        error: 'close evidence was rejected by the verifier',
        errorCode: 'EVIDENCE_REJECTED',
      };
    }

    // R2-LSP-4: a ledger that cannot release by channel would otherwise report
    // a successful release while the commitment stays counted (the R2-LSP-8
    // silent-never-release shape). Fail closed and say so instead.
    if (typeof ledger.releaseChannel !== 'function') {
      return {
        released: false,
        error: 'the quote ledger cannot release capacity by channel',
        errorCode: 'LEDGER_RELEASE_UNSUPPORTED',
      };
    }
    await ledger.releaseChannel(evidence.channelId, now());
    return { released: true };
  }

  /**
   * R2-LSP-9: the one redemption gate.
   *
   * `open()` used to call `redeem()` directly after issuing a quote, so it
   * skipped every check `openQuote()` performs: quote expiry, the provider
   * identity binding, signature/terms verification and the redemption-time
   * policy re-check. The consumer binding was the visible half of the finding —
   * the quote was reserved for the caller-supplied request fields with nothing
   * tying it back to the authenticated caller — and the quote-verification half
   * meant a channel could be funded against a signature this provider could not
   * verify. Both paths now redeem through this function, so there is one
   * definition of "this quote may open a channel" (OMN-066).
   */
  async function redeemQuote(
    quote: OmniaLspOpenQuote,
    funding?: OmniaLspHostFunding | string,
    options?: OmniaLspOpenQuoteOptions,
  ): Promise<OmniaLspHostOpenResult> {
    const currentTime = now();
    if (quote.expiresAt <= currentTime) {
      return reject('Quote expired', 'QUOTE_EXPIRED');
    }
    if (quote.providerId !== config.manifest.providerId) {
      return reject('Quote provider mismatch', 'QUOTE_PROVIDER_MISMATCH');
    }

    // Bind the quote to the authenticated caller before anything else can act
    // on it. Without this the LSP authorization boundary is missing (OMN-066).
    const consumer = options?.consumer;
    const consumerBound = Boolean(
      consumer && (consumer.address || consumer.partyId || consumer.publicKeyDigest),
    );
    if (!consumerBound && config.requireConsumerBinding !== false) {
      return reject(
        'openQuote requires the authenticated consumer identity',
        'QUOTE_CONSUMER_UNBOUND',
      );
    }

    const verified = await verifyOpenQuote(quote, config.manifest, {
      now: currentTime,
      ...(config.verifyQuoteSignature
        ? { verifySignature: config.verifyQuoteSignature }
        : {}),
      ...(consumer?.partyId !== undefined
        ? { expectedConsumerPartyId: consumer.partyId }
        : {}),
      ...(consumer?.publicKeyDigest !== undefined
        ? { expectedConsumerPublicKeyDigest: consumer.publicKeyDigest }
        : {}),
      ...(consumer?.address !== undefined
        ? { expectedConsumerAddress: consumer.address }
        : {}),
    });
    if (!verified.ok) {
      return reject(
        `Quote rejected: ${verified.errors.join('; ')}`,
        'QUOTE_INVALID',
      );
    }

    // Re-apply the current policy: the manifest, custody mode and capacity may
    // have changed since the quote was issued.
    const policyDecision = evaluateOpenRequest(
      config.manifest,
      quoteAsRequest(quote),
      config.policy,
      currentTime,
    );
    if (!policyDecision.allowed) {
      return reject(
        `Quote no longer satisfies provider policy: ${policyDecision.errors.join('; ')}`,
        'QUOTE_POLICY_REJECTED',
      );
    }

    return redeem(quote, funding);
  }

  return {
    manifest() {
      return config.manifest;
    },

    evaluate(request) {
      return evaluateOpenRequest(config.manifest, request, config.policy, now());
    },

    quote,

    async open(request, funding, options) {
      const issued = await quote(request, options);
      // R2-LSP-9: redeem through the same gate as `openQuote` so an issued
      // quote is never treated as authoritative without verification.
      return redeemQuote(issued, funding, options);
    },

    openQuote: redeemQuote,

    async close(channelId, evidence) {
      if (!config.host.closeChannel) {
        return reject('Host does not implement closeChannel', 'UNSUPPORTED');
      }
      const result = await config.host.closeChannel(channelId);
      // A failed close proves nothing either way; leave the reservation alone.
      if (result?.success !== true) return result;

      // R2-LSP-3: `success` is the host's local status flip. Capacity is only
      // freed against settlement evidence — supplied by the caller or reported
      // by the host — and only after `releaseChannelCapacity` verifies it.
      const settlement = evidence ?? result.settlement;
      if (!settlement) {
        return {
          ...result,
          capacityReleased: false,
          capacityReleaseError:
            'NO_SETTLEMENT_EVIDENCE: the host closed the channel locally but reported no settlement transaction',
        };
      }
      if (settlement.channelId !== channelId) {
        return {
          ...result,
          capacityReleased: false,
          capacityReleaseError:
            `EVIDENCE_CHANNEL_MISMATCH: evidence is for ${settlement.channelId}, not ${channelId}`,
        };
      }
      const release = await releaseChannelCapacity(settlement);
      return {
        ...result,
        capacityReleased: release.released,
        ...(release.released
          ? {}
          : { capacityReleaseError: `${release.errorCode}: ${release.error}` }),
      };
    },

    /**
     * R2-LSP-4: the peer-initiated release path. A cooperative or unilateral
     * close the provider did not perform still frees the channel's capital on
     * chain; without this method the reservation stayed committed for the
     * lifetime of the ledger.
     */
    releaseChannel(evidence) {
      return releaseChannelCapacity(evidence);
    },
  };
}
