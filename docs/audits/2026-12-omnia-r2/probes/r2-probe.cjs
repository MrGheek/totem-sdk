/* Round-2 read-only probe: exercises the shipped CJS build of @totemsdk/omnia-lsp-provider. */
const path = require('node:path');
const REPO = '/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk';
const provider = require(path.join(REPO, 'packages/omnia-lsp-provider/dist/cjs/index.js'));
const lsp = require(path.join(REPO, 'packages/omnia-lsp/dist/cjs/index.js'));
const manifestJson = require(path.join(REPO, 'packages/omnia-lsp/test-vectors/manifest.valid.json'));

const NOW = 1_700_000_000_000;

function manifest(mut) {
  const m = JSON.parse(JSON.stringify(manifestJson));
  if (mut) mut(m);
  return m;
}

const baseRequest = {
  providerId: manifestJson.providerId,
  consumerAddress: 'MxCONSUMER000000000000000000000000000000000000000000000000000001',
  consumerPartyId: 'party-consumer-1',
  consumerPublicKeyDigest: '0x' + '55'.repeat(32),
  consumerSettlementAddress: 'MxCONSUMER000000000000000000000000000000000000000000000000000001',
  tokenId: '0x00',
  localAmount: '100',
  remoteAmount: '100',
  direction: 'both',
};

const signWithHash = (_q, payload) => payload.termsHash;
const verifyHash = ({ signature, termsHash }) => signature === termsHash;

function makeProvider(opts) {
  return provider.createOmniaLspProvider({
    manifest: opts.manifest,
    host: opts.host,
    signQuote: signWithHash,
    verifyQuoteSignature: verifyHash,
    now: () => NOW,
    ...opts.extra,
  });
}

const out = [];
function log(name, value) { out.push(`${name}: ${JSON.stringify(value)}`); }

(async () => {
  // ── 1. concurrent quote admission (check-then-act across `await outstanding`) ──
  {
    const m = manifest((x) => {
      x.assets = [{ ...x.assets[0], minChannel: '1', maxChannel: '1000', inboundCapacity: '1000', outboundCapacity: '1000' }];
    });
    const ledger = provider.createMemoryQuoteLedger();
    const p = makeProvider({ manifest: m, host: { openChannel: async () => ({ success: true, channelId: '0xc' }) }, extra: { quoteLedger: ledger } });
    const req = { ...baseRequest, localAmount: '500', remoteAmount: '500' };
    const results = await Promise.allSettled([p.quote(req), p.quote(req)]);
    log('1.concurrent_quotes_status', results.map((r) => r.status));
    log('1.outstanding_after_two_500_quotes', String(await ledger.outstanding('0x00', m.providerId, NOW)));
    log('1.outbound_capacity', m.assets[0].outboundCapacity);
  }

  // ── 2. host reports failure AFTER funding -> reservation re-armed; retry funds again ──
  {
    const m = manifest();
    const ledger = provider.createMemoryQuoteLedger();
    let calls = 0;
    const host = {
      // Models methods.ts: funding broadcast + channel stored, then connectToPeer throws (HOST_OPEN_FAILED).
      openChannel: async () => {
        calls += 1;
        if (calls === 1) throw new Error('DHT timeout after funding broadcast');
        return { success: true, channelId: '0xchannel-2' };
      },
    };
    const p = makeProvider({ manifest: m, host, extra: { quoteLedger: ledger, requireConsumerBinding: false } });
    const q = await p.quote(baseRequest);
    const first = await p.openQuote(q, '0xcoin').catch((e) => ({ threw: String(e && e.message) }));
    const afterFirst = await ledger.outstanding('0x00', m.providerId, NOW);
    const second = await p.openQuote(q, '0xcoin');
    log('2.first_result', first);
    log('2.outstanding_after_failed_first_open', String(afterFirst));
    log('2.second_result', second);
    log('2.host_openChannel_calls', calls);
    log('2.outstanding_after_second', String(await ledger.outstanding('0x00', m.providerId, NOW)));
  }

  // ── 3. success:true with no channelId: neither commit nor release ──
  {
    const m = manifest();
    const ledger = provider.createMemoryQuoteLedger();
    const p = makeProvider({ manifest: m, host: { openChannel: async () => ({ success: true }) }, extra: { quoteLedger: ledger, requireConsumerBinding: false } });
    const q = await p.quote(baseRequest);
    const r = await p.openQuote(q, '0xcoin');
    log('3.result', r);
    log('3.outstanding_after_success_without_channelId', String(await ledger.outstanding('0x00', m.providerId, NOW)));
    await p.close('0xchannel'); // cannot match: entry has no channelId
    log('3.outstanding_after_close_attempt', String(await ledger.outstanding('0x00', m.providerId, NOW)));
  }

  // ── 4. OMN-212 residual: caller-supplied fractional maxOpenFeeBps still throws ──
  {
    const m = manifest();
    let decision, threw;
    try {
      decision = provider.evaluateOpenRequest(m, { ...baseRequest, maxOpenFeeBps: 12.5 }, {}, NOW);
    } catch (e) { threw = String(e && e.message); }
    log('4.decision', decision);
    log('4.threw', threw);

    // and the same value on the verify path
    let verifyRes, verifyThrew;
    const q = await makeProvider({ manifest: m, host: { openChannel: async () => ({ success: true, channelId: '0xc' }) } }).quote(baseRequest);
    try {
      verifyRes = await lsp.verifyOpenQuote(q, m, { now: NOW, verifySignature: verifyHash, maxOpenFeeBps: 12.5 });
    } catch (e) { verifyThrew = String(e && e.message); }
    log('4.verify_result', verifyRes);
    log('4.verify_threw', verifyThrew);
  }

  // ── 5. ranking: openFlat ignored by maxOpenFeeBps and by cost ordering ──
  {
    const flat = manifest((x) => { x.fees = { openBps: 0, openFlat: '50' }; x.providerId = 'prov-flat'; x.channel = { ...x.channel, partyId: 'p-flat' }; });
    const pct = manifest((x) => { x.fees = { openBps: 50 }; x.providerId = 'prov-pct'; x.channel = { ...x.channel, partyId: 'p-pct' }; });
    const mk = (m, id) => ({ manifest: m, score: 100, inboundCapacity: '1000', outboundCapacity: '1000', uptimeBps: 9000, bonded: true });
    const ranked = lsp.rankProviders(
      [mk(flat, 'flat'), mk(pct, 'pct')],
      { tokenId: '0x00', amount: '100', direction: 'both', maxOpenFeeBps: 1, now: NOW },
      {},
    );
    log('5.ranked_with_maxOpenFeeBps_1', ranked.map((r) => r.candidate.manifest.providerId));
    const fees = lsp.computeOpenFees(flat, { localAmount: '100', remoteAmount: '100' }, 'total');
    log('5.flat_quote_openFee_units', fees.ok ? String(fees.schedule.openFeeUnits) : fees);
  }

  // ── 6. ledger without optional commit/releaseChannel (durable impl per docs) ──
  {
    const m = manifest();
    // Pre-OMN-148 interface shape: reserve/consume/release/outstanding only.
    const entries = new Map();
    const legacyLedger = {
      reserve(e) { entries.set(e.quoteId, { ...e }); },
      consume(id, now) {
        const e = entries.get(id); if (!e) return 'unknown';
        if (e.state !== 'reserved') return 'already-consumed';
        if (e.expiresAt <= now) return 'expired';
        e.state = 'committed'; return 'consumed';
      },
      release() {},
      outstanding(tokenId, providerId) {
        return [...entries.values()].filter((e) => e.tokenId === tokenId && e.providerId === providerId && e.state !== 'released')
          .reduce((a, e) => a + e.amountUnits, 0n);
      },
    };
    const p = makeProvider({ manifest: m, host: { openChannel: async () => ({ success: true, channelId: '0xc' }) }, extra: { quoteLedger: legacyLedger, requireConsumerBinding: false } });
    const q = await p.quote(baseRequest);
    await p.openQuote(q, '0xcoin');
    await p.close('0xc');
    log('6.outstanding_after_close_durable_legacy_ledger', String(await legacyLedger.outstanding('0x00', m.providerId, NOW)));
  }

  console.log(out.join('\n'));
})().catch((e) => { console.error('PROBE FAILED', e); process.exit(1); });
