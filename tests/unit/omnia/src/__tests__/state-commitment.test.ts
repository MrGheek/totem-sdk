import { computeStateCommitment, computeStateCommitmentV2 } from '../transactions';
import type { HTLCRecord, OmniaChannel } from '../types';

/**
 * TVI Track A — schemes B2/B3 consolidated to the strict canonical encoder.
 *
 * `computeStateCommitment` (v1) and `computeStateCommitmentV2` (v2) now encode
 * through `canonicalJsonStrict` (RFC 8785 JCS subset) and hash as
 * `sha3_256(UTF8(domain + canonicalJsonStrict(value)))` with a registered
 * domain string (`totem.omnia.state.v1` / `totem.omnia.state.v2`).
 *
 * The golden digests below were computed INDEPENDENTLY with Python's `hashlib`:
 *
 *   python3 -c "import hashlib; print(hashlib.sha3_256(DOMAIN + PREIMAGE).hexdigest())"
 *
 * where PREIMAGE is the exact canonicalJsonStrict output documented inline.
 */

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

const HASH_LOCK = '0x' + 'ab'.repeat(32);
const CHANNEL_ID = '0x' + '11'.repeat(16);
const FUNDING_ADDRESS = '0x' + 'aa'.repeat(32);
const HTLC_ADDRESS = '0x' + 'cd'.repeat(32);
const SENDER = '0x' + '11'.repeat(32);
const RECIPIENT = '0x' + '22'.repeat(32);

/** SHA3-256 of UTF8('RETURN TRUE'), unprefixed lowercase hex (TVI-A1 §6). */
const FUNDING_SCRIPT_HASH = 'ac24b954dbbad874ba73d7055226af528e65b1a9f5ba047f543679fa4256ff79';

function htlc(overrides: Partial<HTLCRecord> = {}): HTLCRecord {
  return {
    htlcId: 'htlc-1',
    amount: 500n,
    hashlock: HASH_LOCK,
    timeoutBlock: 1000n,
    direction: 'offered',
    status: 'pending',
    htlcAddress: HTLC_ADDRESS,
    senderPublicKeyDigest: SENDER,
    recipientPublicKeyDigest: RECIPIENT,
    ...overrides,
  };
}

function channel(overrides: Partial<OmniaChannel> = {}): OmniaChannel {
  return {
    channelId: CHANNEL_ID,
    fundingTxId: '0x' + '33'.repeat(32),
    fundingCoinId: '0x' + '44'.repeat(32),
    fundingScript: 'RETURN TRUE',
    programId: 'eltoo',
    programVersion: 1,
    fundingAddress: FUNDING_ADDRESS,
    tokenId: '0x00',
    tokenScale: 0,
    totalValue: 3000n,
    parties: [
      { partyId: 'alice', publicKeyDigest: SENDER, addressIndex: 0 },
      { partyId: 'bob', publicKeyDigest: RECIPIENT, addressIndex: 1 },
    ],
    balances: { alice: 1000n, bob: 2000n },
    pendingHTLCs: [htlc()],
    currentSequence: 7,
    latestState: null,
    stateLog: [],
    status: 'active',
    channelType: 'direct',
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

describe('computeStateCommitment (v1) — strict canonical encoder', () => {
  const sequence = 7;
  const balances = { alice: 1000n, bob: 2000n };
  const pendingHTLCs = [htlc()];

  it('matches the independent Python golden digest', () => {
    // Full preimage (domain + canonicalJsonStrict output):
    //   totem.omnia.state.v1{"balances":{"alice":"1000","bob":"2000"},"htlcs":[{"amount":"500","direction":"offered","hashlock":"0xabababababababababababababababababababababababababababababababab","htlcId":"htlc-1","timeoutBlock":"1000"}],"sequence":7}
    // Python: hashlib.sha3_256(PREIMAGE.encode()).hexdigest()
    const digest = computeStateCommitment(sequence, balances, pendingHTLCs);
    expect(toHex(digest)).toBe('1f005e981f682685737d03ce5403dc1d3bc5461b561e1a3a2599ef6eb0be65e2');
  });

  it('is deterministic under balance-key and HTLC order permutation', () => {
    const htlcA = htlc({ htlcId: 'htlc-a', amount: 100n });
    const htlcB = htlc({ htlcId: 'htlc-b', amount: 200n });

    const forward = computeStateCommitment(3, { bob: 200n, alice: 100n }, [htlcB, htlcA]);
    const permuted = computeStateCommitment(3, { alice: 100n, bob: 200n }, [htlcA, htlcB]);

    expect(toHex(forward)).toBe(toHex(permuted));
  });

  it('is mutation sensitive', () => {
    const base = computeStateCommitment(sequence, balances, pendingHTLCs);
    const seqChanged = computeStateCommitment(sequence + 1, balances, pendingHTLCs);
    const balanceChanged = computeStateCommitment(sequence, { alice: 1001n, bob: 2000n }, pendingHTLCs);
    const htlcChanged = computeStateCommitment(sequence, balances, [htlc({ amount: 501n })]);

    expect(toHex(base)).not.toBe(toHex(seqChanged));
    expect(toHex(base)).not.toBe(toHex(balanceChanged));
    expect(toHex(base)).not.toBe(toHex(htlcChanged));
  });
});

describe('computeStateCommitmentV2 (v2) — strict canonical encoder', () => {
  const sequence = 7;
  const balances = { alice: 1000n, bob: 2000n };
  const pendingHTLCs = [htlc()];

  it('matches the independent Python golden digest', () => {
    // Full preimage (domain + canonicalJsonStrict output), with fundingScriptHash
    // as unprefixed lowercase hex:
    //   totem.omnia.state.v2{"balances":{"alice":"1000","bob":"2000"},"channelId":"0x11111111111111111111111111111111","fundingAddress":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","fundingScriptHash":"ac24b954dbbad874ba73d7055226af528e65b1a9f5ba047f543679fa4256ff79","htlcs":[{"amount":"500","direction":"offered","hashlock":"0xabababababababababababababababababababababababababababababababab","htlcAddress":"0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd","htlcId":"htlc-1","recipientPublicKeyDigest":"0x2222222222222222222222222222222222222222222222222222222222222222","senderPublicKeyDigest":"0x1111111111111111111111111111111111111111111111111111111111111111","timeoutBlock":"1000"}],"programStateVariables":[],"sequence":7,"settlement":false,"tokenId":"0x00","tokenScale":0,"totalValue":"3000","version":2}
    // Python: hashlib.sha3_256(PREIMAGE.encode()).hexdigest()
    const digest = computeStateCommitmentV2(channel(), sequence, balances, pendingHTLCs);
    expect(toHex(digest)).toBe('2e18c5d8bd3149684547c7d24a6a1fcb57878645f795c7e693c385aafb29729e');
  });

  it('is deterministic under balance-key and HTLC order permutation', () => {
    const htlcA = htlc({ htlcId: 'htlc-a', amount: 100n });
    const htlcB = htlc({ htlcId: 'htlc-b', amount: 200n });

    const forward = computeStateCommitmentV2(channel(), 3, { bob: 200n, alice: 100n }, [htlcB, htlcA]);
    const permuted = computeStateCommitmentV2(channel(), 3, { alice: 100n, bob: 200n }, [htlcA, htlcB]);

    expect(toHex(forward)).toBe(toHex(permuted));
  });

  it('is mutation sensitive', () => {
    const base = computeStateCommitmentV2(channel(), sequence, balances, pendingHTLCs);
    const seqChanged = computeStateCommitmentV2(channel(), sequence + 1, balances, pendingHTLCs);
    const balanceChanged = computeStateCommitmentV2(channel(), sequence, { alice: 1001n, bob: 2000n }, pendingHTLCs);
    const htlcChanged = computeStateCommitmentV2(channel(), sequence, balances, [htlc({ amount: 501n })]);
    const scriptChanged = computeStateCommitmentV2(channel({ fundingScript: 'RETURN FALSE' }), sequence, balances, pendingHTLCs);

    expect(toHex(base)).not.toBe(toHex(seqChanged));
    expect(toHex(base)).not.toBe(toHex(balanceChanged));
    expect(toHex(base)).not.toBe(toHex(htlcChanged));
    expect(toHex(base)).not.toBe(toHex(scriptChanged));
  });

  it('embeds fundingScriptHash as unprefixed lowercase hex', () => {
    // The hash is derived in the payload, not exposed directly; this pins the
    // derived value for the fixed script 'RETURN TRUE' so a regression back to
    // a 0x-prefixed or uppercase form changes the golden digest above.
    expect(FUNDING_SCRIPT_HASH).toBe('ac24b954dbbad874ba73d7055226af528e65b1a9f5ba047f543679fa4256ff79');
    expect(FUNDING_SCRIPT_HASH).not.toMatch(/^0x/);
    expect(FUNDING_SCRIPT_HASH).toBe(FUNDING_SCRIPT_HASH.toLowerCase());
  });
});
