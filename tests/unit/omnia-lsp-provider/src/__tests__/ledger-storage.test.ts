import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryStore } from '@totemsdk/storage';
import type { OmniaLspManifest } from '@totemsdk/omnia-lsp';
import {
  createOmniaLspProvider,
  createStorageQuoteLedger,
  type OmniaLspQuoteReservation,
} from '../index';

const VECTORS = join(__dirname, '../../../../../packages/omnia-lsp/test-vectors');
const NOW = 1_700_000_000_000;
const PROVIDER_ID = 'prov-moka-launch-1';
const US = 10n ** 18n;

function manifest(): OmniaLspManifest {
  const base = JSON.parse(readFileSync(join(VECTORS, 'manifest.valid.json'), 'utf8')) as OmniaLspManifest;
  return {
    ...base,
    assets: [{
      tokenId: '0x00',
      scale: 44,
      inboundCapacity: '1000',
      outboundCapacity: '1000',
      minChannel: '1',
      maxChannel: '1000',
    }],
  };
}

const baseRequest = {
  providerId: PROVIDER_ID,
  consumerAddress: 'MxCONSUMER000000000000000000000000000000000000000000000000000001',
  consumerPartyId: 'party-consumer-1',
  consumerPublicKeyDigest: `0x${'55'.repeat(32)}`,
  tokenId: '0x00',
  localAmount: '600',
  remoteAmount: '600',
  direction: 'both' as const,
};

const signWithHash = (_quote: unknown, payload: { termsHash: string }) => payload.termsHash;
const verifyHash = ({ signature, termsHash }: { signature: string; termsHash: string }) =>
  signature === termsHash;

/** MemoryStore acknowledges volatile writes, so every test must opt in. */
function ledgerOn(adapter: MemoryStore, namespace = 'test-omnia-lsp-quotes:') {
  return createStorageQuoteLedger({ adapter, namespace, requireAckMode: 'volatile' });
}

function reservation(overrides: Partial<OmniaLspQuoteReservation> = {}): OmniaLspQuoteReservation {
  return {
    quoteId: 'q1',
    providerId: PROVIDER_ID,
    tokenId: '0x00',
    amount: '600',
    amountUnits: 600n * US,
    expiresAt: NOW + 60_000,
    state: 'reserved',
    updatedAt: NOW,
    ...overrides,
  };
}

describe('createStorageQuoteLedger durability contract', () => {
  test('refuses an adapter that cannot durably acknowledge writes by default', () => {
    // Fail closed: a volatile ledger that forgets reservations on a crash is the
    // leak this implementation exists to prevent.
    expect(() => createStorageQuoteLedger({ adapter: new MemoryStore() }))
      .toThrow(/volatile/);
  });

  test('reserve is exclusive and consume is atomic', async () => {
    const ledger = ledgerOn(new MemoryStore());

    await ledger.reserve(reservation());
    await expect(ledger.reserve(reservation())).rejects.toThrow(/already reserved/);
    expect(await ledger.consume('q1', NOW)).toBe('consumed');
    expect(await ledger.consume('q1', NOW)).toBe('already-consumed');
    expect(await ledger.consume('q-unknown', NOW)).toBe('unknown');
    expect(await ledger.outstanding('0x00', PROVIDER_ID, NOW)).toBe(600n * US);
  });

  test('an expired reservation cannot be consumed', async () => {
    const ledger = ledgerOn(new MemoryStore());
    await ledger.reserve(reservation({ expiresAt: NOW - 1 }));
    expect(await ledger.consume('q1', NOW)).toBe('expired');
    expect(await ledger.outstanding('0x00', PROVIDER_ID, NOW)).toBe(0n);
  });

  test('R2-LSP-6: prune reclaims expired and released records', async () => {
    const adapter = new MemoryStore();
    const ledger = ledgerOn(adapter);
    await ledger.reserve(reservation({ quoteId: 'expired', expiresAt: NOW + 1_000 }));
    await ledger.reserve(reservation({ quoteId: 'released' }));
    await ledger.release('released', NOW);

    await ledger.prune(NOW + 2_000);

    expect(await adapter.keys()).toHaveLength(0);
    expect(await ledger.outstanding('0x00', PROVIDER_ID, NOW)).toBe(0n);
  });

  test('R2-LSP-4: a committed channel survives a restart and is released by the new ledger', async () => {
    const adapter = new MemoryStore();
    const before = ledgerOn(adapter);

    await before.reserve(reservation());
    expect(await before.consume('q1', NOW)).toBe('consumed');
    await before.commit('q1', '0xpeer-closed', NOW);
    expect(await before.outstanding('0x00', PROVIDER_ID, NOW)).toBe(600n * US);

    // The provider process restarted: only the adapter (durable storage) remains.
    const after = ledgerOn(adapter);
    expect(await after.outstanding('0x00', PROVIDER_ID, NOW)).toBe(600n * US);

    // The channel was closed by the peer while the provider was down.
    await after.releaseChannel('0xpeer-closed', NOW);
    expect(await after.outstanding('0x00', PROVIDER_ID, NOW)).toBe(0n);
  });

  test('R2-LSP-4: capacity committed before a restart is released with verified evidence', async () => {
    const adapter = new MemoryStore();
    const host = {
      openChannel: jest.fn(async () => ({ success: true, channelId: '0xch' })),
    };

    const before = createOmniaLspProvider({
      manifest: manifest(),
      host,
      quoteLedger: ledgerOn(adapter),
      signQuote: signWithHash,
      verifyQuoteSignature: verifyHash,
      requireConsumerBinding: false,
      now: () => NOW,
    });
    expect((await before.open(baseRequest)).success).toBe(true);

    const after = createOmniaLspProvider({
      manifest: manifest(),
      host,
      quoteLedger: ledgerOn(adapter),
      signQuote: signWithHash,
      verifyQuoteSignature: verifyHash,
      requireConsumerBinding: false,
      now: () => NOW,
      verifyCloseEvidence: ({ settlementTxId }) => settlementTxId === '0xsettled',
    });

    // The commitment is still visible after the restart, so it still blocks.
    await expect(after.quote(baseRequest)).rejects.toThrow(/capacity is exhausted/);

    const released = await after.releaseChannel({
      channelId: '0xch',
      settlementTxId: '0xsettled',
      confirmations: 2,
    });
    expect(released.released).toBe(true);
    await expect(after.quote(baseRequest)).resolves.toBeDefined();
  });
});
