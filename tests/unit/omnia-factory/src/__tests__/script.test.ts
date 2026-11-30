/**
 * Factory funding covenant — the per-party escape branch.
 *
 * OMN-170: a single participant may pay out its share after the escape block,
 * but the remainder coin must stay pinned to the committed escape clock, party
 * root and sequence. Without those assertions one party could reset the exit
 * delay and rewrite the roots the other participants rely on.
 */

import { evaluateScript } from '@totemsdk/kissvm';
import type { TxContext } from '@totemsdk/kissvm';
import {
  buildFactoryScript,
  computeFactoryBalanceRoot,
  computeFactoryPartyRoot,
  factoryPayoutAddress,
  FACTORY_BALANCE_PORT_BASE,
  FACTORY_BALANCE_ROOT_PORT,
  FACTORY_CHECKPOINT_SEQUENCE_PORT,
  FACTORY_ESCAPE_PORT,
  FACTORY_PARTY_ROOT_PORT,
} from '../script.js';
import type { FactoryParticipant } from '../types.js';

const participants: FactoryParticipant[] = [
  { partyId: 'alice', publicKeyDigest: '0x' + '11'.repeat(32), addressIndex: 0, contributionAmount: 70n },
  { partyId: 'bob', publicKeyDigest: '0x' + '22'.repeat(32), addressIndex: 1, contributionAmount: 130n },
];

const ADDRESS = '0x' + 'aa'.repeat(32);
const COIN = '0x' + 'bb'.repeat(32);
const ESCAPE_BLOCK = 1_500;
const PARTY_ROOT = computeFactoryPartyRoot(participants);
const ALICE_PAYOUT = factoryPayoutAddress(participants[0]!);

const script = buildFactoryScript(participants, { enforceCheckpoints: true });

const committed = {
  [FACTORY_ESCAPE_PORT]: String(ESCAPE_BLOCK),
  [FACTORY_CHECKPOINT_SEQUENCE_PORT]: '1',
  [FACTORY_PARTY_ROOT_PORT]: PARTY_ROOT,
  [FACTORY_BALANCE_ROOT_PORT]: computeFactoryBalanceRoot({ alice: 70n, bob: 130n }),
  [FACTORY_BALANCE_PORT_BASE]: '70',
  [FACTORY_BALANCE_PORT_BASE + 1]: '130',
};

function context(overrides: Partial<TxContext> = {}): TxContext {
  return {
    block: 2_000,
    inputIndex: 0,
    inputs: [{ amount: 200, tokenId: '0x00', coinId: COIN, address: ADDRESS }],
    // Alice takes her 70; the 130 remainder stays at the factory script.
    outputs: [
      { address: ALICE_PAYOUT, amount: 70, tokenId: '0x00', keepState: false },
      { address: ADDRESS, amount: 130, tokenId: '0x00', keepState: true },
    ],
    state: {
      ...committed,
      [FACTORY_BALANCE_PORT_BASE]: '0',
    },
    prevState: { ...committed },
    simulationMode: true,
    ...overrides,
  } as TxContext;
}

function run(overrides: Partial<TxContext> = {}) {
  const witness = {
    signatures: new Map([
      [participants[0]!.publicKeyDigest.replace(/^0x/i, '').toLowerCase(), new Uint8Array(1088)],
      [participants[1]!.publicKeyDigest.replace(/^0x/i, '').toLowerCase(), new Uint8Array(1088)],
    ]),
  };
  return evaluateScript(script, witness as never, context(overrides));
}

describe('factory escape branch continuity (OMN-170)', () => {
  it('accepts a partial exit that keeps the escape clock, party root and sequence', () => {
    expect(run().passed).toBe(true);
  });

  it('rejects lowering the escape clock on the successor', () => {
    expect(run({ state: { ...context().state, [FACTORY_ESCAPE_PORT]: '1000' } }).passed).toBe(false);
  });

  it('rejects rewriting the committed party root', () => {
    expect(run({ state: { ...context().state, [FACTORY_PARTY_ROOT_PORT]: '0x' + 'cc'.repeat(32) } }).passed).toBe(false);
  });

  it('rejects moving the checkpoint sequence', () => {
    expect(run({ state: { ...context().state, [FACTORY_CHECKPOINT_SEQUENCE_PORT]: '2' } }).passed).toBe(false);
    expect(run({ state: { ...context().state, [FACTORY_CHECKPOINT_SEQUENCE_PORT]: '0' } }).passed).toBe(false);
  });

  it('rejects paying out less than the committed share', () => {
    const outputs = [
      { address: ALICE_PAYOUT, amount: 60, tokenId: '0x00', keepState: false },
      { address: ADDRESS, amount: 140, tokenId: '0x00', keepState: true },
    ];
    expect(run({ outputs }).passed).toBe(false);
  });

  it('pins the continuity assertions in the emitted covenant', () => {
    expect(script).toContain(`ASSERT SAMESTATE(${FACTORY_ESCAPE_PORT} ${FACTORY_ESCAPE_PORT})`);
    expect(script).toContain(`ASSERT SAMESTATE(${FACTORY_PARTY_ROOT_PORT} ${FACTORY_PARTY_ROOT_PORT})`);
    expect(script).toContain(
      `ASSERT SAMESTATE(${FACTORY_CHECKPOINT_SEQUENCE_PORT} ${FACTORY_CHECKPOINT_SEQUENCE_PORT})`,
    );
  });
});
