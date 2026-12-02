import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OmniaLspManifest } from '@totemsdk/omnia-lsp';
import {
  createMemoryQuoteLedger,
  createOmniaLspProvider,
  evaluateOpenRequest,
  type OmniaLspProviderHost,
  type OmniaLspQuoteLedger,
  type OmniaLspQuoteReservation,
} from '../index';

const VECTORS = join(__dirname, '../../../../../packages/omnia-lsp/test-vectors');

function manifest(): OmniaLspManifest {
  return JSON.parse(readFileSync(join(VECTORS, 'manifest.valid.json'), 'utf8')) as OmniaLspManifest;
}

/** Capacity/max-channel wide enough that the case under test is the only bound. */
function wideManifest(capacity = '10000', maxChannel = '5000'): OmniaLspManifest {
  const base = manifest();
  return {
    ...base,
    fees: { openBps: 0 },
    assets: [{
      tokenId: '0x00',
      scale: 44,
      inboundCapacity: capacity,
      outboundCapacity: capacity,
      minChannel: '1',
      maxChannel,
    }],
  };
}

const NOW = 1_700_000_000_000;
const PROVIDER_ID = 'prov-moka-launch-1';

const baseRequest = {
  providerId: PROVIDER_ID,
  consumerAddress: 'MxCONSUMER000000000000000000000000000000000000000000000000000001',
  consumerPartyId: 'party-consumer-1',
  consumerPublicKeyDigest: `0x${'55'.repeat(32)}`,
  consumerSettlementAddress: 'MxCONSUMER000000000000000000000000000000000000000000000000000001',
  tokenId: '0x00',
  localAmount: '100',
  remoteAmount: '100',
  direction: 'both' as const,
};

const consumer = { partyId: baseRequest.consumerPartyId };

/** Test signer: signs the terms hash, so the verifier can compare it. */
const signWithHash = (_quote: unknown, payload: { termsHash: string }) => payload.termsHash;
const verifyHash = ({ signature, termsHash }: { signature: string; termsHash: string }) =>
  signature === termsHash;

const bigRequest = { ...baseRequest, localAmount: '600', remoteAmount: '600' };

function providerWith(options: {
  ledger: OmniaLspQuoteLedger;
  host?: Partial<OmniaLspProviderHost>;
  manifest?: OmniaLspManifest;
  verifyCloseEvidence?: (evidence: {
    channelId: string;
    settlementTxId: string;
    confirmations: number;
  }) => boolean;
  now?: () => number;
  requireConsumerBinding?: boolean;
}) {
  return createOmniaLspProvider({
    manifest: options.manifest ?? wideManifest('1000', '1000'),
    host: {
      openChannel: jest.fn(async () => ({ success: true, channelId: '0xch' })),
      ...(options.host ?? {}),
    },
    signQuote: signWithHash,
    verifyQuoteSignature: verifyHash,
    quoteLedger: options.ledger,
    now: options.now ?? (() => NOW),
    ...(options.verifyCloseEvidence
      ? { verifyCloseEvidence: options.verifyCloseEvidence }
      : {}),
    ...(options.requireConsumerBinding !== undefined
      ? { requireConsumerBinding: options.requireConsumerBinding }
      : {}),
  });
}

function units(amount: bigint): bigint {
  return amount * 10n ** 18n;
}

// ─────────────────────────────────────────────────────────────────────────────
// R2-LSP-3 — a local status flip is not settlement evidence
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-LSP-3 close releases capacity only on settlement evidence', () => {
  test('a host success flip without evidence keeps the reservation', async () => {
    const ledger = createMemoryQuoteLedger();
    // The host verifier exists, so the only reason capacity stays committed is
    // the missing evidence — not an absent verifier.
    const provider = providerWith({
      ledger,
      host: { closeChannel: jest.fn(async () => ({ success: true })) },
      verifyCloseEvidence: () => true,
    });

    expect((await provider.open(bigRequest, undefined, { consumer })).success).toBe(true);

    const closed = await provider.close('0xch');
    expect(closed.success).toBe(true);
    // The regression: `close()` used to free capacity here because the host
    // reported `{ success: true }`. That is a local status flip; it says nothing
    // about whether the provider's capital moved.
    expect(closed.capacityReleased).toBe(false);
    expect(closed.capacityReleaseError).toMatch(/NO_SETTLEMENT_EVIDENCE/);
    expect(await ledger.outstanding('0x00', PROVIDER_ID, NOW)).toBe(units(600n));
    await expect(provider.quote(bigRequest, { consumer })).rejects.toThrow(/capacity is exhausted/);
  });

  test('verified host settlement evidence releases the reservation', async () => {
    const ledger = createMemoryQuoteLedger();
    const provider = providerWith({
      ledger,
      host: {
        closeChannel: jest.fn(async (channelId: string) => ({
          success: true,
          settlement: { channelId, settlementTxId: '0xsettled', confirmations: 2 },
        })),
      },
      verifyCloseEvidence: ({ confirmations }) => confirmations >= 2,
    });

    expect((await provider.open(bigRequest, undefined, { consumer })).success).toBe(true);

    const closed = await provider.close('0xch');
    expect(closed.success).toBe(true);
    expect(closed.capacityReleased).toBe(true);
    expect(await ledger.outstanding('0x00', PROVIDER_ID, NOW)).toBe(0n);
    await expect(provider.quote(bigRequest, { consumer })).resolves.toBeDefined();
  });

  test('evidence the verifier rejects keeps the reservation', async () => {
    const ledger = createMemoryQuoteLedger();
    const provider = providerWith({
      ledger,
      host: {
        closeChannel: jest.fn(async (channelId: string) => ({
          success: true,
          settlement: { channelId, settlementTxId: '0xfabricated', confirmations: 6 },
        })),
      },
      verifyCloseEvidence: () => false,
    });

    await provider.open(bigRequest, undefined, { consumer });
    const closed = await provider.close('0xch');
    expect(closed.capacityReleased).toBe(false);
    expect(closed.capacityReleaseError).toMatch(/EVIDENCE_REJECTED/);
    expect(await ledger.outstanding('0x00', PROVIDER_ID, NOW)).toBe(units(600n));
  });

  test('evidence for another channel is refused', async () => {
    const ledger = createMemoryQuoteLedger();
    const provider = providerWith({
      ledger,
      host: { closeChannel: jest.fn(async () => ({ success: true })) },
      verifyCloseEvidence: () => true,
    });

    await provider.open(bigRequest, undefined, { consumer });
    const closed = await provider.close('0xch', {
      channelId: '0xsomebody-else',
      settlementTxId: '0xsettled',
      confirmations: 3,
    });
    expect(closed.capacityReleased).toBe(false);
    expect(closed.capacityReleaseError).toMatch(/EVIDENCE_CHANNEL_MISMATCH/);
    expect(await ledger.outstanding('0x00', PROVIDER_ID, NOW)).toBe(units(600n));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-LSP-4 — a peer-initiated close must have a release path
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-LSP-4 a peer-initiated close has a release path', () => {
  test('releaseChannel frees capacity for a channel the provider never closed', async () => {
    const ledger = createMemoryQuoteLedger();
    // No closeChannel on the host at all: the provider did not close this
    // channel, the peer did.
    const provider = providerWith({
      ledger,
      verifyCloseEvidence: ({ confirmations }) => confirmations >= 1,
    });

    expect((await provider.open(bigRequest, undefined, { consumer })).success).toBe(true);
    expect(await ledger.outstanding('0x00', PROVIDER_ID, NOW)).toBe(units(600n));

    const released = await provider.releaseChannel({
      channelId: '0xch',
      settlementTxId: '0xpeer-settlement',
      confirmations: 3,
    });

    // Before `releaseChannel` existed this returned a TypeError and the
    // reservation stayed committed for the life of the ledger.
    expect(released.released).toBe(true);
    expect(await ledger.outstanding('0x00', PROVIDER_ID, NOW)).toBe(0n);
    await expect(provider.quote(bigRequest, { consumer })).resolves.toBeDefined();
  });

  test('releaseChannel fails closed when no settlement verifier is configured', async () => {
    const ledger = createMemoryQuoteLedger();
    const provider = providerWith({ ledger });

    await provider.open(bigRequest, undefined, { consumer });
    const released = await provider.releaseChannel({
      channelId: '0xch',
      settlementTxId: '0xpeer-settlement',
      confirmations: 3,
    });

    expect(released.released).toBe(false);
    expect(released.errorCode).toBe('EVIDENCE_UNVERIFIED');
    expect(await ledger.outstanding('0x00', PROVIDER_ID, NOW)).toBe(units(600n));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-LSP-6 — anonymous quotes must not squat capacity
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-LSP-6 quotes cannot reserve capacity anonymously', () => {
  test('an unauthenticated quote reserves nothing', async () => {
    const ledger = createMemoryQuoteLedger();
    const provider = providerWith({ ledger });

    // The regression: this resolved and reserved 600 of 1000 units for the
    // quote TTL, letting one anonymous caller lock every real consumer out.
    await expect(provider.quote(bigRequest)).rejects.toThrow(/authenticated consumer/);
    expect(await ledger.outstanding('0x00', PROVIDER_ID, NOW)).toBe(0n);

    const issued = await provider.quote(bigRequest, { consumer });
    expect(issued.quoteId).toBeTruthy();
    expect(await ledger.outstanding('0x00', PROVIDER_ID, NOW)).toBe(units(600n));
  });

  test('a request cannot be quoted under another consumer identity', async () => {
    const ledger = createMemoryQuoteLedger();
    const provider = providerWith({ ledger });

    await expect(provider.quote(bigRequest, { consumer: { partyId: 'party-someone-else' } }))
      .rejects.toThrow(/consumerPartyId does not match/);
    expect(await ledger.outstanding('0x00', PROVIDER_ID, NOW)).toBe(0n);
  });

  test('expired reservations are pruned before the next reservation', async () => {
    const { ledger } = ttlBlindLedger();
    let clock = NOW;
    const provider = providerWith({ ledger, now: () => clock, requireConsumerBinding: false });

    await provider.quote(bigRequest);

    clock = NOW + 120_000; // past the default 60s quote TTL
    // The ledger deliberately does not discard expired reservations on its own,
    // like a durable table before `prune`. Without the prune call in `quote()`
    // this second reservation sees 600 + 600 > 1000 and is refused.
    await expect(provider.quote(bigRequest)).resolves.toBeDefined();
  });
});

/**
 * A ledger shaped like a durable store: `outstanding` counts every non-released
 * row and only `prune` reclaims an elapsed TTL.
 */
function ttlBlindLedger(): { ledger: OmniaLspQuoteLedger; entries: Map<string, OmniaLspQuoteReservation> } {
  const entries = new Map<string, OmniaLspQuoteReservation>();

  const ledger: OmniaLspQuoteLedger = {
    reserve(entry) {
      entries.set(entry.quoteId, { ...entry });
    },
    consume(quoteId, at = Date.now()) {
      const entry = entries.get(quoteId);
      if (!entry) return 'unknown';
      if (entry.state !== 'reserved') return 'already-consumed';
      if (entry.expiresAt <= at) return 'expired';
      entry.state = 'committed';
      entry.updatedAt = at;
      return 'consumed';
    },
    release(quoteId, at = Date.now()) {
      const entry = entries.get(quoteId);
      if (entry && entry.state === 'reserved') {
        entry.state = 'released';
        entry.updatedAt = at;
      }
    },
    commit(quoteId, channelId, at = Date.now()) {
      const entry = entries.get(quoteId);
      if (entry && entry.state === 'committed') {
        entry.channelId = channelId;
        entry.updatedAt = at;
      }
    },
    releaseChannel(channelId, at = Date.now()) {
      for (const entry of entries.values()) {
        if (entry.state === 'committed' && entry.channelId === channelId) {
          entry.state = 'released';
          entry.updatedAt = at;
        }
      }
    },
    outstanding(tokenId, providerId) {
      let total = 0n;
      for (const entry of entries.values()) {
        if (entry.tokenId !== tokenId || entry.providerId !== providerId) continue;
        if (entry.state === 'committed' || entry.state === 'reserved') total += entry.amountUnits;
      }
      return total;
    },
    prune(at = Date.now()) {
      for (const [id, entry] of entries) {
        if (entry.state === 'released' || (entry.state === 'reserved' && entry.expiresAt <= at)) {
          entries.delete(id);
        }
      }
    },
  };

  return { ledger, entries };
}

// ─────────────────────────────────────────────────────────────────────────────
// R2-LSP-8 — an incomplete ledger is refused at construction, not at release
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-LSP-8 an incomplete quote ledger cannot be installed', () => {
  /**
   * The pre-OMN-148 durable ledger shape: reserve/consume/release/outstanding
   * only. `commit` and `releaseChannel` are what bind a quote to the channel it
   * funded and free that channel's capacity; `prune` reclaims elapsed TTLs.
   */
  function legacyDurableLedger(): OmniaLspQuoteLedger {
    const entries = new Map<string, OmniaLspQuoteReservation>();
    return {
      reserve(entry) {
        entries.set(entry.quoteId, { ...entry });
      },
      consume(quoteId, at = Date.now()) {
        const entry = entries.get(quoteId);
        if (!entry) return 'unknown';
        if (entry.state !== 'reserved') return 'already-consumed';
        if (entry.expiresAt <= at) return 'expired';
        entry.state = 'committed';
        entry.updatedAt = at;
        return 'consumed';
      },
      release() {},
      outstanding(tokenId, providerId) {
        let total = 0n;
        for (const entry of entries.values()) {
          if (entry.tokenId !== tokenId || entry.providerId !== providerId) continue;
          if (entry.state === 'released') continue;
          total += entry.amountUnits;
        }
        return total;
      },
    } as unknown as OmniaLspQuoteLedger;
  }

  test('construction fails naming the methods a legacy ledger lacks', () => {
    // A TypeScript interface is erased at runtime, so an older durable store
    // (or a JS adapter) is still accepted unless it is checked. Accepted, it
    // never releases a settled channel and throws in `commit` *after* a
    // channel is funded — a silent capacity leak either way.
    expect(() => providerWith({ ledger: legacyDurableLedger() }))
      .toThrow(/commit, releaseChannel, prune/);
  });

  test('a ledger with the full contract is still accepted', () => {
    expect(() => providerWith({ ledger: createMemoryQuoteLedger() })).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-LSP-10 — availableProviderFunds is provider-wide, not per request
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-LSP-10 availableProviderFunds caps outstanding reservations', () => {
  const request = { ...baseRequest, localAmount: '400', remoteAmount: '400' };

  test('the third 400-unit open against 1000 available units is refused', async () => {
    let n = 0;
    const provider = createOmniaLspProvider({
      manifest: wideManifest('10000', '5000'),
      host: {
        openChannel: jest.fn(async () => ({ success: true, channelId: `0xch-${++n}` })),
      },
      policy: { availableProviderFunds: '1000' },
      signQuote: signWithHash,
      verifyQuoteSignature: verifyHash,
      requireConsumerBinding: false,
      now: () => NOW,
    });

    // Each request is legal on its own (400 <= 1000) and the manifest capacity is
    // 10000, so only the aggregate funds ceiling can stop the third.
    expect((await provider.open(request)).success).toBe(true);
    expect((await provider.open(request)).success).toBe(true);
    await expect(provider.open(request)).rejects.toThrow(/available funds/);
  });

  test('closing a funded channel returns its share to the pool', async () => {
    const ledger = createMemoryQuoteLedger();
    let n = 0;
    const provider = createOmniaLspProvider({
      manifest: wideManifest('10000', '5000'),
      host: {
        openChannel: jest.fn(async () => ({ success: true, channelId: `0xch-${++n}` })),
        closeChannel: jest.fn(async (channelId: string) => ({
          success: true,
          settlement: { channelId, settlementTxId: `0xsettle-${channelId}`, confirmations: 2 },
        })),
      },
      policy: { availableProviderFunds: '1000' },
      quoteLedger: ledger,
      signQuote: signWithHash,
      verifyQuoteSignature: verifyHash,
      requireConsumerBinding: false,
      now: () => NOW,
      verifyCloseEvidence: () => true,
    });

    await provider.open(request);
    await provider.open(request);
    await expect(provider.open(request)).rejects.toThrow(/available funds/);

    await provider.close('0xch-1');
    await expect(provider.open(request)).resolves.toMatchObject({ success: true });
  });

  test('admission still applies the per-request half of the ceiling', () => {
    const decision = evaluateOpenRequest(
      wideManifest('10000', '5000'),
      { ...baseRequest, localAmount: '400', remoteAmount: '400' },
      { availableProviderFunds: '100' },
      NOW,
    );
    expect(decision.allowed).toBe(false);
    expect(decision.errors.join(' ')).toMatch(/available funds/);
  });
});
