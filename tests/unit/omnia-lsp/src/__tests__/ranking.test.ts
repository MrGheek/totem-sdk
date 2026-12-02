import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  rankProviders,
  type OmniaLspCandidate,
  type OmniaLspFees,
  type OmniaLspManifest,
} from '../index';

const VECTORS = join(__dirname, '../../../../../packages/omnia-lsp/test-vectors');
const NOW = 1_700_000_000_000;

function manifest(): OmniaLspManifest {
  return JSON.parse(readFileSync(join(VECTORS, 'manifest.valid.json'), 'utf8')) as OmniaLspManifest;
}

/**
 * A candidate with identical capacity/score/uptime so the only difference the
 * ranking under test can see is the fee schedule.
 */
function candidate(providerId: string, fees: OmniaLspFees): OmniaLspCandidate {
  const base = manifest();
  return {
    manifest: {
      ...base,
      providerId,
      fees,
      assets: [{
        tokenId: '0x00',
        scale: 44,
        inboundCapacity: '5000',
        outboundCapacity: '5000',
        minChannel: '10',
        maxChannel: '5000',
      }],
    },
    score: 50,
    inboundCapacity: '5000',
    outboundCapacity: '5000',
    uptimeBps: 1000,
  };
}

const request = {
  tokenId: '0x00',
  amount: '1000',
  direction: 'send' as const,
  now: NOW,
};

describe('R2-LSP-5 maxOpenFeeBps bounds the fee actually charged', () => {
  test('a flat opening fee above the rate ceiling is filtered out', () => {
    // 0.1% of 1000 = 1 unit; the rate ceiling is 1% = 10 units, so the flat
    // 50-unit provider must not be ranked. Reading `openBps ?? 0` let it through
    // the filter as a "0 bps" provider and it then won the fee tiebreak.
    const bps = candidate('prov-bps', { openBps: 10 });
    const flat = candidate('prov-flat', { openBps: 0, openFlat: '50' });

    const ranked = rankProviders(
      [flat, bps],
      { ...request, maxOpenFeeBps: 100 },
      {},
    );

    expect(ranked.map((entry) => entry.candidate.manifest.providerId)).toEqual(['prov-bps']);
  });

  test('a flat fee inside the ceiling is compared as atoms, not as 0 bps', () => {
    // Both fit the 1% (10 unit) ceiling: percentage charges 1 unit, flat charges
    // 5. The percentage provider is cheaper even though its `openBps` field is
    // numerically larger than the flat provider's 0.
    const bps = candidate('prov-bps', { openBps: 10 });
    const flat = candidate('prov-flat', { openBps: 0, openFlat: '5' });

    const ranked = rankProviders(
      [flat, bps],
      { ...request, maxOpenFeeBps: 100 },
      {},
    );

    expect(ranked.map((entry) => entry.candidate.manifest.providerId))
      .toEqual(['prov-bps', 'prov-flat']);
  });

  test('a manifest whose fees cannot be priced is not ranked under a rate ceiling', () => {
    const broken = candidate('prov-broken', { openFlat: 'not-a-decimal' });
    const ranked = rankProviders([broken], { ...request, maxOpenFeeBps: 100 }, {});
    expect(ranked).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-LSP-7 — a caller-supplied rate ceiling cannot throw out of the ranker
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-LSP-7 a fractional rate ceiling is a refusal, not an exception', () => {
  test('rankProviders refuses every candidate instead of throwing', () => {
    const good = candidate('prov-bps', { openBps: 10 });
    // The residual OMN-212 shape: applyBpsUnits throws on 12.5, so one
    // malformed caller option aborted discovery for the whole candidate list.
    expect(() => rankProviders([good], { ...request, maxOpenFeeBps: 12.5 }, {}))
      .not.toThrow();
    expect(rankProviders([good], { ...request, maxOpenFeeBps: 12.5 }, {})).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-LSP-11 — an advertised "0" capacity is a quantity, not malformed input
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-LSP-11 an advertised zero capacity is not malformed', () => {
  /** A candidate whose two advertised sides are exactly what the test gives. */
  function directional(inboundCapacity: string, outboundCapacity: string): OmniaLspCandidate {
    const base = candidate('prov-directional', { openBps: 0 });
    const asset = base.manifest.assets[0];
    return {
      ...base,
      inboundCapacity,
      outboundCapacity,
      manifest: {
        ...base.manifest,
        assets: [{ ...asset, inboundCapacity, outboundCapacity }],
      },
    };
  }

  const providerIds = (ranked: ReturnType<typeof rankProviders>) =>
    ranked.map((entry) => entry.candidate.manifest.providerId);

  test('"0" on the unused side does not disqualify the direction that can serve', () => {
    // A provider with no inbound room but 5000 units of outbound capacity is a
    // valid send-direction provider. Validating both sides with a parser that
    // rejects zero dropped it with `invalid capacity` (OMN-182 regression).
    const ranked = rankProviders([directional('0', '5000')], request, {});
    expect(providerIds(ranked)).toEqual(['prov-directional']);
    expect(ranked[0]?.reasons).toEqual([]);
  });

  test('"0" on the side the request needs is insufficient, not invalid', () => {
    expect(rankProviders([directional('5000', '0')], request, {})).toHaveLength(0);
  });

  test('a malformed capacity on the side the direction needs is still excluded', () => {
    expect(rankProviders([directional('5000', 'lots')], request, {})).toHaveLength(0);
    expect(rankProviders([directional('lots', '5000')], { ...request, direction: 'both' }, {}))
      .toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-LSP-12 — the rate ceiling covers the lease fee
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-LSP-12 the ranked fee includes the lease component', () => {
  /** A lease-pricing candidate: `terms.lease` true, 10% lease fee. */
  function leaseCandidate(providerId: string): OmniaLspCandidate {
    const base = candidate(providerId, { openBps: 0, leaseBps: 100 });
    return {
      ...base,
      manifest: { ...base.manifest, terms: { ...base.manifest.terms, lease: true } },
    };
  }

  const leaseRequest = { ...request, requireLease: true };

  test('a lease fee above the rate ceiling is filtered out', () => {
    // 10 bps of 1000 is 1 unit; the lease alone is 100. Comparing the opening
    // component (0) ranked the provider as if the lease were free.
    const ranked = rankProviders(
      [leaseCandidate('prov-lease')],
      { ...leaseRequest, maxOpenFeeBps: 10 },
      {},
    );
    expect(ranked).toHaveLength(0);
  });

  test('a lease fee inside the rate ceiling is ranked', () => {
    // 1000 bps of 1000 = 1000, which is the whole advertised capacity.
    const ranked = rankProviders(
      [leaseCandidate('prov-lease')],
      { ...leaseRequest, maxOpenFeeBps: 1000 },
      {},
    );
    expect(ranked.map((entry) => entry.candidate.manifest.providerId)).toEqual(['prov-lease']);
  });
});
