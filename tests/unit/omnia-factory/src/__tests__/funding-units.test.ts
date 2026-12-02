/**
 * R2-FAC-5 / R2-FAC-6 — one unit system for the factory coin.
 *
 * The covenant pays `PREVSTATE(128+k)` (and `@AMOUNT`) as **raw atoms**, and the
 * checkpoint transaction seeds those ports with `toRawMinima(...)`. The funding
 * seed wrote the *scaled* token amount instead, so a coloured factory's escape
 * demanded `10^scale` times the coin's value and could never exit (R2-FAC-5,
 * OMN-141).
 *
 * The balance root (STATE(112)) had the mirror-image bug: the ports carried raw
 * atoms while the root was hashed over scaled units, so the OMN-207 checkpoint
 * validator rejected a coloured checkpoint it had just built (R2-FAC-6).
 *
 * Both are pinned here: the root is computed over raw atoms, the funding plan
 * seeds raw atoms, the covenant accepts an honest coloured exit, and the
 * coloured checkpoint validates itself.
 */

import { evaluateScript } from '@totemsdk/kissvm';
import type { TxContext } from '@totemsdk/kissvm';

import type { ChannelFactory, FactoryParticipant } from '../types.js';
import { assertFactoryFinalized, buildFactoryOpening } from '../factory.js';
import {
  buildFactoryCheckpoint,
  assertFactoryCheckpointTransition,
  factoryCheckpointSnapshot,
} from '../checkpoint.js';
import {
  buildFactoryScript,
  computeFactoryBalanceRoot,
  computeFactoryPartyRoot,
  factoryBalanceStateVariables,
  factoryPayoutAddress,
  FACTORY_BALANCE_PORT_BASE,
  FACTORY_BALANCE_ROOT_PORT,
  FACTORY_CHECKPOINT_SEQUENCE_PORT,
  FACTORY_ESCAPE_PORT,
  FACTORY_PARTY_ROOT_PORT,
} from '../script.js';

const TOKEN = '0x' + 'cd'.repeat(32);
const ADDRESS = '0x' + 'aa'.repeat(32);
const COIN = '0x' + 'bb'.repeat(32);
const ESCAPE_BLOCK = 1_500;
/** tokenScale 4: 100_0000 scaled units are 100 raw atoms. */
const TOKEN_SCALE = 4;
const SCALED_EACH = 100_0000n;
const RAW_EACH = 100n;
const SCALED_TOTAL = SCALED_EACH * 2n;
const RAW_TOTAL = RAW_EACH * 2n;

const PARTICIPANTS: FactoryParticipant[] = [
  { partyId: 'alice', publicKeyDigest: '0x' + '11'.repeat(32), addressIndex: 0, contributionAmount: SCALED_EACH },
  { partyId: 'bob', publicKeyDigest: '0x' + '22'.repeat(32), addressIndex: 1, contributionAmount: SCALED_EACH },
];
const ALLOCATIONS = { alice: SCALED_EACH, bob: SCALED_EACH };

// ─── R2-FAC-5: funding seed + covenant ───────────────────────────────────────

describe('R2-FAC-5: the funding seed carries raw atoms', () => {
  it('converts each contribution to raw atoms for its balance port', () => {
    const vars = factoryBalanceStateVariables(PARTICIPANTS, TOKEN_SCALE);
    expect(vars.map((entry) => entry.value)).toEqual([RAW_EACH, RAW_EACH]);
    // The ports still present as coin amounts (scale 44), but the value is the
    // atom count the covenant compares with.
    expect(vars[0]).toMatchObject({ port: FACTORY_BALANCE_PORT_BASE, scale: 44 });
    // Native Minima is unchanged: scale 0 means scaled units are atoms.
    expect(factoryBalanceStateVariables(PARTICIPANTS).map((entry) => entry.value))
      .toEqual([SCALED_EACH, SCALED_EACH]);
  });

  it('seeds the funding output with raw atoms and a raw-atom balance root', async () => {
    const fundingCoinIds = ['0x' + '31'.repeat(32), '0x' + '32'.repeat(32)];
    const plan = await buildFactoryOpening(
      PARTICIPANTS.map((participant, index) => ({ ...participant, fundingCoinId: fundingCoinIds[index] })),
      TOKEN,
      TOKEN_SCALE,
      { getTip: async () => ({ block: 100, hash: '0x01' }) } as never,
      PARTICIPANTS.map((participant) => ({
        partyId: participant.partyId,
        coinAddress: '0x' + 'aa'.repeat(32),
        amount: participant.contributionAmount,
      })) as never,
      { settlement: 'per-party', enforceCheckpoints: true },
    );
    expect(plan.onChain).toBe(true);

    const byPort = new Map((plan.fundingStateVariables ?? []).map((entry) => {
      const variable = entry as { port: number; value: string | bigint };
      return [variable.port, variable.value] as const;
    }));
    expect(byPort.get(FACTORY_BALANCE_PORT_BASE)).toBe(RAW_EACH);
    expect(byPort.get(FACTORY_BALANCE_PORT_BASE + 1)).toBe(RAW_EACH);
    expect(byPort.get(FACTORY_BALANCE_ROOT_PORT)).toBe(computeFactoryBalanceRoot(ALLOCATIONS, TOKEN_SCALE));
  });

  it('pays an honest coloured exit with the funding-seeded ports', () => {
    const participants = PARTICIPANTS;
    const script = buildFactoryScript(participants, { enforceCheckpoints: true });
    const partyRoot = computeFactoryPartyRoot(participants);
    const payout = factoryPayoutAddress(participants[0]!);

    const committed: Record<number, string> = {
      [FACTORY_ESCAPE_PORT]: String(ESCAPE_BLOCK),
      [FACTORY_CHECKPOINT_SEQUENCE_PORT]: '0',
      [FACTORY_PARTY_ROOT_PORT]: partyRoot,
      [FACTORY_BALANCE_ROOT_PORT]: computeFactoryBalanceRoot(ALLOCATIONS, TOKEN_SCALE),
    };

    const run = (ports: Record<number, string>, paidToAlice: number) => {
      const prevState = { ...committed, ...ports } as unknown as Record<string, string>;
      const state = {
        ...prevState,
        // A partial escape zeroes the exiting party's port in the successor.
        [FACTORY_BALANCE_PORT_BASE]: '0',
      } as unknown as Record<string, string>;
      const ctx = {
        block: ESCAPE_BLOCK + 10,
        inputIndex: 0,
        inputs: [{ amount: Number(RAW_TOTAL), tokenId: '0x00', coinId: COIN, address: ADDRESS }],
        outputs: [
          { address: payout, amount: paidToAlice, tokenId: '0x00', keepState: false },
          { address: ADDRESS, amount: Number(RAW_TOTAL) - paidToAlice, tokenId: '0x00', keepState: true },
        ],
        state,
        prevState,
        simulationMode: true,
      } as unknown as TxContext;
      const witness = {
        signatures: new Map([
          [participants[0]!.publicKeyDigest.replace(/^0x/i, '').toLowerCase(), new Uint8Array(1088)],
          [participants[1]!.publicKeyDigest.replace(/^0x/i, '').toLowerCase(), new Uint8Array(1088)],
        ]),
      };
      return evaluateScript(script, witness as never, ctx).passed;
    };

    // Use the seed the funding builder actually writes: the covenant must be
    // able to pay it out of a coin holding that many atoms.
    const honestPorts = Object.fromEntries(
      factoryBalanceStateVariables(participants, TOKEN_SCALE).map((entry) => [entry.port, String(entry.value)]),
    );
    // The share the covenant pays is 100 atoms, exactly what the coin holds.
    expect(run(honestPorts, Number(RAW_EACH))).toBe(true);
    // The scale-44 amount cannot be paid out of a 200-atom coin.
    const scaledPorts = {
      [FACTORY_BALANCE_PORT_BASE]: String(SCALED_EACH),
      [FACTORY_BALANCE_PORT_BASE + 1]: String(SCALED_EACH),
    };
    expect(run(scaledPorts, Number(RAW_EACH))).toBe(false);
  });

  it('activates a coloured factory only against a raw-atom coin', () => {
    const opening = colouredOpening();
    expect(() => assertFactoryFinalized(opening.known, opening.committed, undefined, {
      fundingEvidence: colouredEvidence(),
      requireFundingEvidence: true,
      verify: () => true,
    })).not.toThrow();

    // Scaled ports/root are a different (unpayable) commitment.
    const scaled = colouredEvidence({
      state: [
        { port: FACTORY_BALANCE_PORT_BASE, value: String(SCALED_EACH), type: 'number' },
        { port: FACTORY_BALANCE_PORT_BASE + 1, value: String(SCALED_EACH), type: 'number' },
        { port: FACTORY_ESCAPE_PORT, value: String(ESCAPE_BLOCK), type: 'number' },
        { port: FACTORY_PARTY_ROOT_PORT, value: computeFactoryPartyRoot(PARTICIPANTS), type: 'hex' },
        { port: FACTORY_BALANCE_ROOT_PORT, value: computeFactoryBalanceRoot(ALLOCATIONS), type: 'hex' },
      ],
    });
    expect(() => assertFactoryFinalized(opening.known, opening.committed, undefined, {
      fundingEvidence: scaled,
      requireFundingEvidence: true,
      verify: () => true,
    })).toThrow(/balance root|balance for 'alice'/);
  });
});

// ─── R2-FAC-6: coloured checkpoint self-consistency ──────────────────────────

describe('R2-FAC-6: a coloured checkpoint validates against its own ports', () => {
  function colouredCheckpoint(allocations: Record<string, bigint>, sequence = 2n, previous = 1n) {
    return buildFactoryCheckpoint({
      participants: PARTICIPANTS,
      allocations,
      tokenId: TOKEN,
      tokenScale: TOKEN_SCALE,
      totalValue: SCALED_TOTAL,
      fundingAddress: ADDRESS,
      fundingCoinId: COIN,
      escapeBlock: ESCAPE_BLOCK,
      sequence,
      previousSequence: previous,
    });
  }

  it('commits the balance root over the same raw atoms its ports carry', () => {
    const checkpoint = colouredCheckpoint({ alice: 70_0000n, bob: 130_0000n });
    expect(checkpoint.output.amount).toBe(RAW_TOTAL);
    const ports = checkpoint.stateVariables.filter(
      (entry) => entry.port >= FACTORY_BALANCE_PORT_BASE
        && entry.port < FACTORY_BALANCE_PORT_BASE + PARTICIPANTS.length,
    );
    expect(ports.map((entry) => BigInt(String(entry.value)))).toEqual([70n, 130n]);

    const snapshot = factoryCheckpointSnapshot(checkpoint, PARTICIPANTS);
    // Ports, snapshot and root are all raw atoms now.
    expect(snapshot.allocations).toEqual({ alice: 70n, bob: 130n });
    expect(snapshot.totalValue).toBe(RAW_TOTAL);
    expect(snapshot.balanceRoot).toBe(computeFactoryBalanceRoot({ alice: 70n, bob: 130n }));
    // The decisive assertion: the checkpoint the builder produced passes the
    // OMN-207 validator (it used to be rejected for tokenScale > 0).
    expect(() => assertFactoryCheckpointTransition({ ...snapshot, sequence: 1n }, snapshot)).not.toThrow();
  });

  it('still validates a native checkpoint (scale 0 unchanged)', () => {
    const native = buildFactoryCheckpoint({
      participants: PARTICIPANTS.map((participant) => ({ ...participant, contributionAmount: 100n })),
      allocations: { alice: 70n, bob: 130n },
      tokenId: '0x00',
      tokenScale: 0,
      totalValue: 200n,
      fundingAddress: ADDRESS,
      fundingCoinId: COIN,
      escapeBlock: ESCAPE_BLOCK,
      sequence: 2,
      previousSequence: 1,
    });
    const snapshot = factoryCheckpointSnapshot(native, PARTICIPANTS);
    expect(snapshot.balanceRoot).toBe(computeFactoryBalanceRoot({ alice: 70n, bob: 130n }));
    expect(() => assertFactoryCheckpointTransition({ ...snapshot, sequence: 1n }, snapshot)).not.toThrow();
  });

  it('rejects a root that commits a different split', () => {
    const checkpoint = colouredCheckpoint({ alice: 70_0000n, bob: 130_0000n });
    const snapshot = factoryCheckpointSnapshot(checkpoint, PARTICIPANTS);
    expect(() => assertFactoryCheckpointTransition(
      { ...snapshot, sequence: 1n },
      { ...snapshot, balanceRoot: computeFactoryBalanceRoot({ alice: 100n, bob: 100n }) },
    )).toThrow(/balance root/);
  });
});

// ─── helpers ─────────────────────────────────────────────────────────────────

function colouredOpening(): { known: ChannelFactory; committed: ChannelFactory } {
  const participants = PARTICIPANTS.map((participant) => ({
    ...participant,
    settlementAddress: '0x' + (participant.partyId === 'alice' ? 'a1' : 'b2').repeat(32),
  }));
  const known: ChannelFactory = {
    factoryId: 'factory-coloured',
    participants,
    totalValue: SCALED_TOTAL,
    tokenId: TOKEN,
    tokenScale: TOKEN_SCALE,
    allocations: { ...ALLOCATIONS },
    virtualChannels: [],
    currentSequence: 0,
    status: 'opening',
    stateLog: [{ sequence: 0, timestamp: 1, event: 'create', allocations: { ...ALLOCATIONS }, virtualChannelIds: [] }],
    fundingScript: 'RETURN TRUE',
    fundingAddress: ADDRESS,
    fundingTxId: '0x' + '55'.repeat(32),
    fundingCoinId: COIN,
    escapeBlock: ESCAPE_BLOCK,
    pendingCommitment: 'ab'.repeat(32),
    pendingSignatures: {
      alice: new Uint8Array(1088).fill(0x01),
      bob: new Uint8Array(1088).fill(0x02),
    },
  };
  const committed: ChannelFactory = {
    ...known,
    status: 'active',
    currentSequence: 1,
    pendingCommitment: undefined,
    pendingSignatures: {},
    stateLog: [
      ...known.stateLog,
      { sequence: 1, timestamp: 2, event: 'accept', allocations: { ...ALLOCATIONS }, virtualChannelIds: [] },
    ],
  };
  return { known, committed };
}

function colouredEvidence(over: Record<string, unknown> = {}) {
  return {
    coinId: COIN,
    address: ADDRESS,
    amount: RAW_TOTAL,
    tokenId: TOKEN,
    spent: false,
    confirmations: 4,
    state: [
      { port: FACTORY_BALANCE_PORT_BASE, value: String(RAW_EACH), type: 'number' },
      { port: FACTORY_BALANCE_PORT_BASE + 1, value: String(RAW_EACH), type: 'number' },
      { port: FACTORY_ESCAPE_PORT, value: String(ESCAPE_BLOCK), type: 'number' },
      { port: FACTORY_PARTY_ROOT_PORT, value: computeFactoryPartyRoot(PARTICIPANTS), type: 'hex' },
      { port: FACTORY_BALANCE_ROOT_PORT, value: computeFactoryBalanceRoot(ALLOCATIONS, TOKEN_SCALE), type: 'hex' },
    ],
    ...over,
  };
}
