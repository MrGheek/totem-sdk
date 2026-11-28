/**
 * Golden-vector tests for the txpow machine-work admission commitment schemes.
 *
 * TVI Track A — Bucket B:
 *   - B9  `computeActionCommitment`  (admission/commitment.ts:69-82)
 *   - B10 `canonicalAction` / `canonicalChallenge`
 *         (admission/commitment.ts:35-56 / admission/challenge.ts:159-176)
 *
 * Both schemes already conform to the registry conventions:
 *   - `computeActionCommitment` returns lowercase, unprefixed hex.
 *   - `canonicalAction` / `canonicalChallenge` are deterministic 8-digit
 *     length-prefixed concatenations (these return strings, not digests).
 *
 * This is a REGISTER + VECTOR task only — no byte output is changed here. The
 * tests pin the exact string/digest output so that any future refactor that
 * silently alters a canonical encoding or a commitment digest is caught.
 *
 * The golden digest is computed INDEPENDENTLY of this codebase with Python
 * `hashlib.sha3_256` over the exact `|`-joined preimage documented inline
 * (see the PRECOMPUTED_DIGEST test below).
 */

import { sha3_256 } from '@totemsdk/core';
import {
  canonicalAction,
  canonicalChallenge,
  computeActionCommitment,
  createWorkChallenge,
  MACHINE_WORK_ADMISSION_VERSION,
  type MachineWorkAction,
  type WorkChallenge,
} from '../index.js';

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures (fully deterministic)
// ─────────────────────────────────────────────────────────────────────────────

/** Deterministic 32-byte hex target (64 hex chars). */
const TARGET = '0123456789abcdef'.repeat(4);

/**
 * Concrete action. `context` keys are deliberately declared out of sort order
 * (`b` before `a`) to exercise the deterministic key-sort in `canonicalAction`.
 */
const ACTION: MachineWorkAction = {
  version: MACHINE_WORK_ADMISSION_VERSION,
  domain: 'totem.compute.reserve',
  sender: 'alice',
  recipient: 'bob',
  actionId: 'action-1',
  payloadHash: 'ab'.repeat(32),
  context: { b: '2', a: '1' },
};

/**
 * Concrete challenge built through `createWorkChallenge` with every random /
 * time-dependent field pinned: version=1, challengeId="challenge-1",
 * nonce="deadbeef", issuedAt=1700000000000, expiresAt=1700000300000
 * (issuedAt + ttlMs 300_000), network=undefined.
 */
const CHALLENGE: WorkChallenge = createWorkChallenge(
  'bob',
  'totem.compute.reserve',
  TARGET,
  { challengeId: 'challenge-1', nonce: 'deadbeef', issuedAt: 1700000000000, ttlMs: 300_000 }
);

// ─────────────────────────────────────────────────────────────────────────────
// Golden canonical encodings (B10)
//
// canonicalAction serialization, field by field (8-digit length prefix + value):
//   00000025 totem.machine-work-action
//   00000001 1                                   (version)
//   00000021 totem.compute.reserve               (domain)
//   00000005 alice                               (sender)
//   00000003 bob                                 (recipient)
//   00000008 action-1                            (actionId)
//   00000064 abab...ab                           (payloadHash, 64 hex chars)
//   00000001 a / 00000001 1                      (context, key-sorted)
//   00000001 b / 00000001 2                      (context, key-sorted)
// ─────────────────────────────────────────────────────────────────────────────

const CANONICAL_ACTION_GOLDEN =
  '00000025totem.machine-work-action' +
  '000000011' +
  '00000021totem.compute.reserve' +
  '00000005alice' +
  '00000003bob' +
  '00000008action-1' +
  '00000064abababababababababababababababababababababababababababababababab' +
  '00000001a00000001100000001b000000012';

// canonicalChallenge serialization, field by field:
//   00000020 totem.work-challenge
//   00000001 1                                   (version)
//   00000011 challenge-1                         (challengeId)
//   00000003 bob                                 (recipient)
//   00000021 totem.compute.reserve               (domain)
//   00000064 0123...cdef                         (target, 64 hex chars)
//   00000008 deadbeef                            (nonce)
//   00000013 1700000000000                       (issuedAt)
//   00000013 1700000300000                       (expiresAt)
const CANONICAL_CHALLENGE_GOLDEN =
  '00000020totem.work-challenge' +
  '000000011' +
  '00000011challenge-1' +
  '00000003bob' +
  '00000021totem.compute.reserve' +
  '000000640123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' +
  '00000008deadbeef' +
  '000000131700000000000' +
  '000000131700000300000';

// ─────────────────────────────────────────────────────────────────────────────
// Golden commitment digest (B9)
//
// preimage = MACHINE_WORK_DOMAIN | '|' | version | '|' | canonicalAction | '|' | canonicalChallenge
//          = "totem.machine-work-admission|1|<CANONICAL_ACTION_GOLDEN>|<CANONICAL_CHALLENGE_GOLDEN>"
// digest   = SHA3-256(preimage), lowercase unprefixed hex.
//
// Computed INDEPENDENTLY via Python:
//   python3 -c "import hashlib; \
//     print(hashlib.sha3_256(b'<preimage>').hexdigest())"
// ─────────────────────────────────────────────────────────────────────────────

const PRECOMPUTED_DIGEST = 'eb0000958136893edfd73d7f476836dadcea49382ae1ef45eae05d203a65d702';

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ─────────────────────────────────────────────────────────────────────────────
// B10 — canonical encodings
// ─────────────────────────────────────────────────────────────────────────────

describe('canonicalAction (B10)', () => {
  it('pins the exact canonical string output', () => {
    expect(canonicalAction(ACTION)).toBe(CANONICAL_ACTION_GOLDEN);
  });

  it('is independent of context key insertion order', () => {
    const reversed = canonicalAction({ ...ACTION, context: { a: '1', b: '2' } });
    expect(reversed).toBe(CANONICAL_ACTION_GOLDEN);
    expect(reversed).toBe(canonicalAction(ACTION));
  });

  it('omits the context segment entirely when context is absent', () => {
    const { context: _ignored, ...withoutContext } = ACTION;
    const golden =
      '00000025totem.machine-work-action' +
      '000000011' +
      '00000021totem.compute.reserve' +
      '00000005alice' +
      '00000003bob' +
      '00000008action-1' +
      '00000064abababababababababababababababababababababababababababababababab';
    expect(canonicalAction(withoutContext)).toBe(golden);
  });
});

describe('canonicalChallenge (B10)', () => {
  it('pins the exact canonical string output', () => {
    expect(canonicalChallenge(CHALLENGE)).toBe(CANONICAL_CHALLENGE_GOLDEN);
  });

  it('appends the network segment only when network is defined', () => {
    const withNetwork = { ...CHALLENGE, network: 'mainnet' };
    expect(canonicalChallenge(withNetwork)).toBe(
      CANONICAL_CHALLENGE_GOLDEN + '00000007mainnet'
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// B9 — commitment digest
// ─────────────────────────────────────────────────────────────────────────────

describe('computeActionCommitment (B9)', () => {
  it('pins the golden digest (independently computed via Python hashlib.sha3_256)', () => {
    expect(computeActionCommitment(ACTION, CHALLENGE)).toBe(PRECOMPUTED_DIGEST);
  });

  it('matches SHA3-256 of the exact documented | -joined preimage', () => {
    // The full preimage, reconstructed verbatim so the golden digest above is
    // self-checking against the scheme definition in commitment.ts.
    const preimage =
      'totem.machine-work-admission' +
      '|' +
      String(MACHINE_WORK_ADMISSION_VERSION) +
      '|' +
      CANONICAL_ACTION_GOLDEN +
      '|' +
      CANONICAL_CHALLENGE_GOLDEN;

    expect(computeActionCommitment(ACTION, CHALLENGE)).toBe(
      toHex(sha3_256(new TextEncoder().encode(preimage)))
    );
  });

  it('returns lowercase unprefixed 64-char hex', () => {
    const digest = computeActionCommitment(ACTION, CHALLENGE);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic for equivalent input regardless of context key order', () => {
    const a = computeActionCommitment({ ...ACTION, context: { b: '2', a: '1' } }, CHALLENGE);
    const b = computeActionCommitment({ ...ACTION, context: { a: '1', b: '2' } }, CHALLENGE);
    expect(a).toBe(b);
  });
});
