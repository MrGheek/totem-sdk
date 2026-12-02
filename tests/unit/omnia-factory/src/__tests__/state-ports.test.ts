/**
 * PORT-1 / PORT-3 — the state-port band is a reviewed, bounded namespace.
 *
 * The release gate (`scripts/check-state-ports.mjs`) reads the source and
 * compares the declared bases, but a gate is not a unit test: a builder that
 * happily emits `STATE(256)` (or a package that shifts its share base by one)
 * only fails at release time. These tests pin the contract in the builders
 * themselves:
 *
 *   PORT-1  every value-bearing builder refuses a party set that would push a
 *           per-party share port outside the 0–255 space, and accepts the
 *           maximum legal size with its highest share port at 255.
 *   PORT-3  the factory and VTXO per-party share bases are one reviewed
 *           constant (128), so a package-local shift fails here, not in the
 *           release gate.
 */

import {
  FACTORY_BALANCE_PORT_BASE,
  FACTORY_MAX_PARTICIPANTS,
  STATE_PORT_COUNT,
  buildFactoryScript,
} from '../script.js';
import {
  POOL_MAX_HOLDERS,
  POOL_SHARE_PORT_BASE,
  STATE_PORT_COUNT as VTXO_STATE_PORT_COUNT,
  buildPoolScript,
} from '../../../../../packages/vtxo/src/pool-script.js';
import type { FactoryParticipant } from '../types.js';

/** Distinct, non-zero 64-hex key digests: index 0..n-1. */
function digest(index: number): string {
  return '0x' + (index + 1).toString(16).padStart(64, '0');
}

function factoryParticipants(count: number): FactoryParticipant[] {
  return Array.from({ length: count }, (_, index) => ({
    partyId: `party-${index}`,
    publicKeyDigest: digest(index),
    addressIndex: index,
    contributionAmount: BigInt(index + 1),
  }));
}

function poolHolders(count: number): string[] {
  return Array.from({ length: count }, (_, index) => digest(index));
}

/** Every state port a generated covenant reads or writes. */
function emittedPorts(script: string): number[] {
  const ports: number[] = [];
  const pattern = /(?:PREVSTATE|STATE)\((\d+)\)/g;
  let match = pattern.exec(script);
  while (match) {
    ports.push(Number(match[1]));
    match = pattern.exec(script);
  }
  return ports;
}

describe('PORT-1 declared state-port band', () => {
  it('refuses a party set that overflows the share band and accepts the maximum legal size', () => {
    // ── Factory: 128 parties occupy exactly ports 128–255; one more is 256. ──
    const factoryScript = buildFactoryScript(factoryParticipants(FACTORY_MAX_PARTICIPANTS));
    const factoryPorts = emittedPorts(factoryScript);
    expect(factoryPorts.every((port) => port >= 0 && port <= STATE_PORT_COUNT - 1)).toBe(true);
    expect(factoryScript).toContain(`PREVSTATE(${STATE_PORT_COUNT - 1})`);
    expect(factoryPorts).not.toContain(STATE_PORT_COUNT);
    expect(FACTORY_BALANCE_PORT_BASE + FACTORY_MAX_PARTICIPANTS - 1).toBe(STATE_PORT_COUNT - 1);

    expect(() => buildFactoryScript(factoryParticipants(FACTORY_MAX_PARTICIPANTS + 1))).toThrow(
      `Factory supports at most ${FACTORY_MAX_PARTICIPANTS} participants (got ${FACTORY_MAX_PARTICIPANTS + 1}) — balance ports would exceed the ${STATE_PORT_COUNT}-port state space`,
    );

    // ── Pool: the same bound on the VTXO holder band. ──
    const poolScript = buildPoolScript({
      operatorPublicKeyDigest: digest(0),
      holders: poolHolders(POOL_MAX_HOLDERS),
      exitBlock: 1_000,
    });
    const poolPorts = emittedPorts(poolScript);
    expect(poolPorts.every((port) => port >= 0 && port <= VTXO_STATE_PORT_COUNT - 1)).toBe(true);
    expect(poolScript).toContain(`PREVSTATE(${VTXO_STATE_PORT_COUNT - 1})`);
    expect(poolPorts).not.toContain(VTXO_STATE_PORT_COUNT);
    expect(POOL_SHARE_PORT_BASE + POOL_MAX_HOLDERS - 1).toBe(VTXO_STATE_PORT_COUNT - 1);

    expect(() => buildPoolScript({
      operatorPublicKeyDigest: digest(0),
      holders: poolHolders(POOL_MAX_HOLDERS + 1),
      exitBlock: 1_000,
    })).toThrow(
      `pool supports at most ${POOL_MAX_HOLDERS} holders (got ${POOL_MAX_HOLDERS + 1}) — share ports would exceed the ${VTXO_STATE_PORT_COUNT}-port state space`,
    );
  });
});

describe('PORT-3 shared 128 share base', () => {
  it('pins the factory and VTXO share bases to the one reviewed 128 constant', () => {
    expect(FACTORY_BALANCE_PORT_BASE).toBe(128);
    expect(POOL_SHARE_PORT_BASE).toBe(128);
    expect(FACTORY_BALANCE_PORT_BASE).toBe(POOL_SHARE_PORT_BASE);
    expect(STATE_PORT_COUNT).toBe(VTXO_STATE_PORT_COUNT);

    // The shared base is what bounds both party sets at 128 parties.
    expect(FACTORY_MAX_PARTICIPANTS).toBe(STATE_PORT_COUNT - FACTORY_BALANCE_PORT_BASE);
    expect(POOL_MAX_HOLDERS).toBe(VTXO_STATE_PORT_COUNT - POOL_SHARE_PORT_BASE);
    expect(FACTORY_MAX_PARTICIPANTS).toBe(128);
    expect(POOL_MAX_HOLDERS).toBe(128);
  });
});
