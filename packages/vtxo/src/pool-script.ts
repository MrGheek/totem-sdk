/**
 * VTXO pool on-chain script (RFC-038 V3 — per-share non-custodial).
 *
 * The pool is an on-chain state output holding `totalCapacity`. An epoch's batch
 * root is committed as STATE(100), the epoch number in STATE(101), the absolute
 * exit-eligibility block in STATE(102), and each holder's committed share in
 * STATE(base+k).
 *
 * Custody (RFC-039 / CUSTODY-POLICY §2):
 *   - **Per-share unilateral exit.** After `@BLOCK GT PREVSTATE(102)` each holder
 *     may withdraw **only its own committed share** (`PREVSTATE(base+k)`, the spent
 *     coin's share), to its own key, zeroing that share in the successor
 *     (`STATE(base+k) EQ 0`) and returning the remainder to the pool. A holder
 *     cannot pay itself more than its share, so one holder can never rug the others.
 *   - **Cooperative update.** Before the exit window the pool may only move by
 *     `MULTISIG(operator + all holders)`, epoch-monotone (`ASSERT epoch GT
 *     PREVSTATE(101)`), with the exit block immutable (`ASSERT SAMESTATE(102
 *     102)`) so no one can push the escape clock, and value confined to the same
 *     script address (`ASSERT VERIFYOUT(@INPUT @ADDRESS @AMOUNT @TOKENID TRUE)`)
 *     so the operator can never pay itself.
 *
 * The operator holds no unilateral path: it cannot move funds, cannot advance the
 * exit block, and cannot stop a holder's exit. It is a liveness-only peer.
 */

import { computeScriptAddress, toNodeScript, wotsAddressData } from '@totemsdk/core';

/**
 * State port base for per-holder shares: holder k ⇒ `base + k`.
 * See RFC-048 §12.
 */
export const POOL_SHARE_PORT_BASE = 128;

/** State ports are bytes: 0–255. */
export const STATE_PORT_COUNT = 256;

/** Maximum holders whose share ports fit the state-port space. */
export const POOL_MAX_HOLDERS = STATE_PORT_COUNT - POOL_SHARE_PORT_BASE;

export interface PoolScriptParams {
  /** Operator WOTS public-key digest (64 hex). */
  operatorPublicKeyDigest: string;
  /** Holder WOTS public-key digests (64 hex), one per beneficial owner. */
  holders: string[];
  /** Absolute block height after which holders may exit unilaterally. */
  exitBlock: number;
}

function pkHex(digest: string, label: string): string {
  const raw = digest.replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(`${label} public key digest must be 64 hex chars, got ${JSON.stringify(digest)}`);
  }
  return '0x' + raw.toUpperCase();
}

/** Per-share-constrained, epoch-monotone, state-carrying pool script. */
export function buildPoolScript(params: PoolScriptParams): string {
  const operator = pkHex(params.operatorPublicKeyDigest, 'operator');
  if (!Array.isArray(params.holders) || params.holders.length < 1) {
    throw new Error('pool requires at least one holder');
  }
  if (params.holders.length > POOL_MAX_HOLDERS) {
    throw new Error(
      `pool supports at most ${POOL_MAX_HOLDERS} holders (got ${params.holders.length}) — share ports would exceed the ${STATE_PORT_COUNT}-port state space`,
    );
  }
  const holders = params.holders.map((h, i) => pkHex(h, `holder[${i}]`));
  const holderAddrs = params.holders.map((h) => wotsAddressData(h));
  if (!Number.isInteger(params.exitBlock) || params.exitBlock < 0) {
    throw new Error(`exitBlock must be a non-negative integer, got ${JSON.stringify(params.exitBlock)}`);
  }

  const lines: string[] = [
    // RFC-055/assessment P0: bind the exit clock before either branch. A
    // successful exit returns early, so a SAMESTATE guard placed after the
    // branch would be bypassable.
    'ASSERT SAMESTATE(102 102)',
    'LET epoch=STATE(101)',
    'LET exitblock=PREVSTATE(102)',
    'IF @BLOCK GT exitblock THEN',
  ];

  holders.forEach((holder, k) => {
    const port = POOL_SHARE_PORT_BASE + k;
    lines.push(`  LET share=PREVSTATE(${port})`);
    lines.push(`  IF SIGNEDBY(${holder}) THEN`);
    lines.push(`    IF share GT 0 THEN`);
    lines.push(`      ASSERT VERIFYOUT(0 ${holderAddrs[k]} share @TOKENID FALSE)`);
    for (let j = 0; j < holders.length; j++) {
      if (j === k) continue;
      lines.push(`      ASSERT STATE(${POOL_SHARE_PORT_BASE + j}) EQ PREVSTATE(${POOL_SHARE_PORT_BASE + j})`);
    }
    lines.push(`      ASSERT STATE(${port}) EQ 0`);
    // OMN-059: the successor must keep the authorized commitment root and
    // epoch. Without this a unilateral exit can leave a residual pool whose
    // membership no longer matches any published state.
    lines.push('      ASSERT STATE(100) EQ PREVSTATE(100)');
    lines.push('      ASSERT STATE(101) EQ PREVSTATE(101)');
    // Remainder (other holders' shares) stays in the pool; skip it when the
    // withdrawing holder's share is the whole pool (no room for another output).
    lines.push(`      IF @AMOUNT GT share THEN`);
    lines.push(`        RETURN VERIFYOUT(1 @ADDRESS @AMOUNT - share @TOKENID TRUE)`);
    lines.push('      ENDIF');
    lines.push('      RETURN TRUE');
    lines.push('    ENDIF');
    lines.push('  ENDIF');
  });

  lines.push('ENDIF');
  lines.push('ASSERT epoch GT PREVSTATE(101)');
  lines.push('ASSERT VERIFYOUT(@INPUT @ADDRESS @AMOUNT @TOKENID TRUE)');
  lines.push(`RETURN MULTISIG(${holders.length + 1} ${operator} ${holders.join(' ')})`);

  return toNodeScript(lines.join('\n'));
}

export function poolScriptAddress(script: string): string {
  return computeScriptAddress(script);
}

export function buildAndHashPoolScript(params: PoolScriptParams): { script: string; address: string } {
  const script = buildPoolScript(params);
  return { script, address: poolScriptAddress(script) };
}
