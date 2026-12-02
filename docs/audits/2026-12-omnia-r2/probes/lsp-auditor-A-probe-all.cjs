/* omnia-lsp round-2 audit — consolidated read-only probe (shipped CJS build).
 * Usage: node lsp-auditor-A-probe-all.cjs
 * No repo files are read/written except the published dist + test vectors. */
const path = require('node:path');
const REPO = '/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk';
const P = require(path.join(REPO, 'packages/omnia-lsp-provider/dist/cjs/index.js'));
const L = require(path.join(REPO, 'packages/omnia-lsp/dist/cjs/index.js'));
const MANIFEST = require(path.join(REPO, 'packages/omnia-lsp/test-vectors/manifest.valid.json'));

const NOW = 1_700_000_000_000;
const signWithHash = (_q, payload) => payload.termsHash;
const verifyHash = ({ signature, termsHash }) => signature === termsHash;
const PID = MANIFEST.providerId;

const base = {
  providerId: PID,
  consumerAddress: 'MxCONSUMER000000000000000000000000000000000000000000000000000001',
  consumerPartyId: 'party-consumer-1',
  consumerPublicKeyDigest: '0x' + '55'.repeat(32),
  consumerSettlementAddress: 'MxCONSUMER000000000000000000000000000000000000000000000000000001',
  tokenId: '0x00',
  localAmount: '100',
  remoteAmount: '100',
  direction: 'both',
};

const clone = () => JSON.parse(JSON.stringify(MANIFEST));
function boundedManifest(capacity = '1000') {
  const m = clone();
  m.assets = [{ ...m.assets[0], minChannel: '1', maxChannel: '1000', inboundCapacity: capacity, outboundCapacity: capacity }];
  return m;
}
function facade(manifest, host, extra = {}) {
  return P.createOmniaLspProvider({
    manifest, host, signQuote: signWithHash, verifyQuoteSignature: verifyHash,
    now: () => NOW, requireConsumerBinding: false, ...extra,
  });
}
const okHost = (id = '0xc') => ({ openChannel: async () => ({ success: true, channelId: id }), closeChannel: async () => ({ success: true }) });

(async () => {
  const out = [];
  const say = (s) => out.push(s);

  // F1: capacity over-admission across the outstanding()/reserve() await gap
  {
    const m = boundedManifest();
    const ledger = P.createMemoryQuoteLedger();
    const p = facade(m, okHost(), { quoteLedger: ledger });
    const req = { ...base, localAmount: '400', remoteAmount: '400' };
    const seq = [];
    for (let i = 0; i < 3; i += 1) seq.push(await p.quote(req).then(() => 'ok', (e) => 'refused'));
    const ledger2 = P.createMemoryQuoteLedger();
    const p2 = facade(m, okHost(), { quoteLedger: ledger2 });
    const conc = await Promise.allSettled([p2.quote(req), p2.quote(req), p2.quote(req)]);
    say(`F1 sequential=[${seq}] sequential_outstanding=${await ledger.outstanding('0x00', PID, NOW)}`);
    say(`F1 concurrent=[${conc.map((r) => r.status)}] concurrent_outstanding=${await ledger2.outstanding('0x00', PID, NOW)} capacity=1000`);
  }

  // F2: post-funding host failure releases the reservation; retry funds a second channel
  {
    const m = clone();
    const ledger = P.createMemoryQuoteLedger();
    let calls = 0;
    const host = {
      openChannel: async () => {
        calls += 1;
        if (calls === 1) throw new Error('connectToPeer failed after funding broadcast'); // models methods.ts:3844
        return { success: true, channelId: '0xchannel-2' };
      },
    };
    const p = facade(m, host, { quoteLedger: ledger });
    const q = await p.quote(base);
    const first = await p.openQuote(q, '0xcoin').catch((e) => ({ threw: e.message }));
    const afterFail = await ledger.outstanding('0x00', PID, NOW);
    const second = await p.openQuote(q, '0xcoin');
    say(`F2 first=${JSON.stringify(first)} outstanding_after_failure=${afterFail} second=${JSON.stringify(second)} host_calls=${calls} outstanding_final=${await ledger.outstanding('0x00', PID, NOW)}`);
  }

  // F3: success:true with no channelId -> neither commit nor release -> permanent commitment
  {
    const m = clone();
    const ledger = P.createMemoryQuoteLedger();
    const p = facade(m, { openChannel: async () => ({ success: true }), closeChannel: async () => ({ success: true }) }, { quoteLedger: ledger });
    const q = await p.quote(base);
    const r = await p.openQuote(q, '0xcoin');
    const before = await ledger.outstanding('0x00', PID, NOW);
    await p.close('0xchannel');
    say(`F3 result=${JSON.stringify(r)} outstanding=${before} after_close=${await ledger.outstanding('0x00', PID, NOW)}`);
  }

  // F4: OMN-212 residual — caller-supplied non-integer bps still throws
  {
    const m = clone();
    let decision, threw;
    try { decision = P.evaluateOpenRequest(m, { ...base, maxOpenFeeBps: 12.5 }, {}, NOW); } catch (e) { threw = e.message; }
    let verify, verifyThrew;
    const p = facade(m, okHost());
    const q = await p.quote(base);
    try { verify = await L.verifyOpenQuote(q, m, { now: NOW, verifySignature: verifyHash, maxOpenFeeBps: 12.5 }); } catch (e) { verifyThrew = e.message; }
    say(`F4 evaluateOpenRequest=${JSON.stringify(decision)} threw=${JSON.stringify(threw)}`);
    say(`F4 verifyOpenQuote=${JSON.stringify(verify)} threw=${JSON.stringify(verifyThrew)}`);
  }

  // F5: OMN-183 residual — ranking ignores openFlat for the ceiling and for ordering
  {
    const flat = clone(); flat.fees = { openBps: 0, openFlat: '50' }; flat.providerId = 'prov-flat';
    const pct = clone(); pct.fees = { openBps: 50 }; pct.providerId = 'prov-pct';
    const cand = (m) => ({ manifest: m, score: 100, inboundCapacity: '1000', outboundCapacity: '1000', uptimeBps: 9000, bonded: true });
    const ranked = L.rankProviders([cand(flat), cand(pct)], { tokenId: '0x00', amount: '100', direction: 'both', maxOpenFeeBps: 1, now: NOW }, {});
    const fee = L.computeOpenFees(flat, { localAmount: '100', remoteAmount: '100' }, 'total');
    say(`F5 ranked_under_1bps=[${ranked.map((r) => r.candidate.manifest.providerId)}] flat_openFee_units=${fee.ok ? fee.schedule.openFeeUnits : 'n/a'} pct_openFee_units=${(() => { const f = L.computeOpenFees(pct, { localAmount: '100', remoteAmount: '100' }, 'total'); return f.ok ? f.schedule.openFeeUnits : 'n/a'; })()}`);
  }

  // F6: one quote can hold 100% of advertised capacity
  {
    const m = boundedManifest();
    const ledger = P.createMemoryQuoteLedger();
    const p = facade(m, okHost(), { quoteLedger: ledger });
    const squatter = await p.quote({ ...base, localAmount: '1000', remoteAmount: '1000' }).then(() => 'granted', (e) => 'refused');
    const victim = await p.quote({ ...base, consumerPartyId: 'party-victim', localAmount: '1', remoteAmount: '1' }).then(() => 'granted', (e) => 'refused');
    say(`F6 squatter=${squatter} victim=${victim} outstanding=${await ledger.outstanding('0x00', PID, NOW)}`);
  }

  // F7: durable ledger implementing only the pre-OMN-148 interface never releases
  {
    const m = clone();
    const entries = new Map();
    const legacy = {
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
    const p = facade(m, okHost(), { quoteLedger: legacy });
    const q = await p.quote(base);
    await p.openQuote(q, '0xcoin');
    await p.close('0xc');
    say(`F7 outstanding_after_close_legacy_durable_ledger=${await legacy.outstanding('0x00', PID, NOW)}`);
  }

  // F8: provider.open() reaches redeem() with no consumer binding / quote verification
  {
    const m = clone();
    const ledger = P.createMemoryQuoteLedger();
    const host = { openChannel: async ({ quote }) => ({ success: true, channelId: `0xfor-${quote.consumerPartyId}` }) };
    const p = P.createOmniaLspProvider({
      manifest: m, host, signQuote: signWithHash, verifyQuoteSignature: verifyHash, now: () => NOW,
      quoteLedger: ledger, requireConsumerBinding: true, // default protection ON
    });
    const viaOpen = await p.open({ ...base, consumerPartyId: 'party-impersonated' }, '0xcoin');
    const viaOpenQuote = await p.quote({ ...base, consumerPartyId: 'party-impersonated' })
      .then((q) => p.openQuote(q, '0xcoin'));
    say(`F8 requireConsumerBinding=true open()=${JSON.stringify(viaOpen)} openQuote_without_consumer=${JSON.stringify(viaOpenQuote)}`);
  }

  console.log(out.join('\n'));
})().catch((e) => { console.error('PROBE FAILED', e); process.exit(1); });
