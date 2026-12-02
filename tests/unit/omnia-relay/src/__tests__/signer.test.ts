/**
 * RFC-037 Phase 2 — wallet channel-signing bridge.
 *
 * The bridge binds a unified WOTS TreeKey to Omnia's ChannelSigner: the
 * advertised publicKeyDigest is the tree-root pubkey and signatures are
 * serialized TreeSignatures that omnia's verifyChannelSignature accepts.
 *
 * OMN-196: WOTS leaves are one-time keys. The signer refuses to rewind the
 * tree's usage watermark, so a duplicate or stale lease cannot re-sign with an
 * already-used leaf.
 */

import { createUnifiedChildTreeKey } from '@totemsdk/core';
import { verifyChannelSignature } from '@totemsdk/omnia';
import type { SigningIndices } from '@totemsdk/wots-lease';
import { createWalletChannelSigningMaterial } from '../signer.js';

function digestOf(seedByte: number): Uint8Array {
  const d = new Uint8Array(32);
  for (let i = 0; i < 32; i++) d[i] = (seedByte + i) & 0xff;
  return d;
}

const indices = (l1: number, l2: number): SigningIndices =>
  ({ addressIndex: 0, l1, l2 }) as SigningIndices;

// The tree is expensive to build, so the whole file shares one. Every signing
// test consumes strictly increasing leaves: signing advances the watermark
// (OMN-196), so a test that reuses a leaf would be refused by design.
const treeKey = createUnifiedChildTreeKey(new Uint8Array(32).fill(5), 0);
const { signer, participant } = createWalletChannelSigningMaterial(treeKey, { addressIndex: 0 });

describe('createWalletChannelSigningMaterial (RFC-037 Phase 2)', () => {
  it('advertises the tree-root pubkey as the participant digest', () => {
    expect(signer.publicKeyDigest).toBe(participant.publicKeyDigest);
    expect(participant.publicKeyDigest).toMatch(/^0x[0-9a-f]{64}$/);
    expect(participant.addressIndex).toBe(0);
    expect(participant.partyId).toBe(participant.publicKeyDigest);
  });

  it('produces a signature omnia verifies against the participant digest', async () => {
    const digest = digestOf(1);
    const sig = await signer.sign(digest, indices(0, 0));
    expect(verifyChannelSignature(sig, digest, participant.publicKeyDigest)).toBe(true);
  });

  it('honours the reserved leaf index', async () => {
    const digest = digestOf(2);
    const sig = await signer.sign(digest, indices(0, 3));
    expect(verifyChannelSignature(sig, digest, participant.publicKeyDigest)).toBe(true);
  });

  it('rejects a lease reserved for another address index', async () => {
    await expect(
      signer.sign(digestOf(9), { addressIndex: 1, l1: 0, l2: 0 } as SigningIndices),
    ).rejects.toThrow(/cannot sign reserved address/);
  });

  it('rejects a signature over a different digest', async () => {
    // Leaf 4 is above the watermark (leaf 3 was signed above).
    const sig = await signer.sign(digestOf(3), indices(0, 4));
    expect(verifyChannelSignature(sig, digestOf(4), participant.publicKeyDigest)).toBe(false);
  });

  it('lets the caller override partyId and settlementAddress', () => {
    const m = createWalletChannelSigningMaterial(treeKey, {
      addressIndex: 2,
      partyId: 'alice',
      settlementAddress: '0x' + 'ab'.repeat(32),
    });
    expect(m.participant.partyId).toBe('alice');
    expect(m.participant.addressIndex).toBe(2);
    expect(m.participant.settlementAddress).toBe('0x' + 'ab'.repeat(32));
  });
});

describe('OMN-196 one-time WOTS leaf watermark', () => {
  // Shares the file's tree; the previous describe has already advanced it.
  it('a repeated leaf throws instead of signing twice with one key', async () => {
    const leaf = treeKey.getUses();
    await signer.sign(digestOf(1), indices(0, leaf));
    expect(treeKey.getUses()).toBe(leaf + 1);

    await expect(signer.sign(digestOf(2), indices(0, leaf)))
      .rejects.toThrow(/refuses to rewind the one-time WOTS leaf/);
    // The refusal does not move the watermark.
    expect(treeKey.getUses()).toBe(leaf + 1);
  });

  it('a lower leaf throws', async () => {
    const leaf = treeKey.getUses() + 2;
    await signer.sign(digestOf(3), indices(0, leaf));
    await expect(signer.sign(digestOf(4), indices(0, leaf - 1)))
      .rejects.toThrow(new RegExp(`requested ${leaf - 1}, tree watermark is ${leaf + 1}`));
  });

  it('a higher leaf signs and advances the watermark past it', async () => {
    const leaf = treeKey.getUses() + 3;
    const digest = digestOf(4);
    const sig = await signer.sign(digest, indices(0, leaf));
    expect(verifyChannelSignature(sig, digest, participant.publicKeyDigest)).toBe(true);
    // The signature used `leaf`, so the next available leaf is leaf + 1.
    expect(treeKey.getUses()).toBe(leaf + 1);
  });

  it('the watermark is shared by every signer over the same tree', async () => {
    const leaf = treeKey.getUses();
    const again = createWalletChannelSigningMaterial(treeKey, { addressIndex: 0 });
    await expect(again.signer.sign(digestOf(5), indices(0, leaf - 1)))
      .rejects.toThrow(/refuses to rewind/);
    await expect(again.signer.sign(digestOf(6), indices(0, leaf))).resolves.toBeInstanceOf(Uint8Array);
    expect(treeKey.getUses()).toBe(leaf + 1);
  });
});

// R2-RTR-7: `setUses(flat)` ran before `TreeKey.sign()` bounds-checked the leaf.
// A malformed lease therefore moved the watermark to a value the tree cannot
// sign at, and every later signature was refused — the tree was bricked.
describe('R2-RTR-7 a malformed lease cannot exhaust the tree', () => {
  it('refuses a leaf past the tree capacity without moving the watermark', async () => {
    const before = treeKey.getUses();
    // l1 * 64 + l2 = 262144 = getMaxUses(): TreeKey.sign() would throw only
    // AFTER the watermark was already raised to it.
    await expect(signer.sign(digestOf(7), indices(4096, 0)))
      .rejects.toThrow(/a child tree holds 64x64 leaves/);
    expect(treeKey.getUses()).toBe(before);

    // The tree still signs at its watermark: the bad lease consumed nothing.
    const leaf = treeKey.getUses();
    const digest = digestOf(8);
    const sig = await signer.sign(digest, indices(0, leaf));
    expect(verifyChannelSignature(sig, digest, participant.publicKeyDigest)).toBe(true);
  });

  it('refuses an out-of-range level index instead of signing another lease leaf', async () => {
    const before = treeKey.getUses();
    // l2 = 64 would silently resolve to l1 = 1, l2 = 0 — a different lease.
    await expect(signer.sign(digestOf(9), indices(0, 64)))
      .rejects.toThrow(/a child tree holds 64x64 leaves/);
    expect(treeKey.getUses()).toBe(before);
  });
});
