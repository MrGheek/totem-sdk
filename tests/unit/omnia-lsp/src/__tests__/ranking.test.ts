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
