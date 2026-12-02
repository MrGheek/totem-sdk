/**
 * OMN-135 — the registry root must live in the signed state variables.
 */

import { buildProgramUpdateTx } from '../../../../../packages/omnia/src/program.js';
import {
  buildRegistryRootTransition,
  REGISTRY_ROOT_STATE_PORT,
  verifyRegistryRootCommitment,
  verifyRegistryRootInState,
} from '../../../../../packages/omnia/src/registry-anchor.js';
import { buildStateUpdate, validateStateForCoSign } from '../../../../../packages/omnia/src/sign.js';
import type { OmniaChannel, ProgramTransition, SignedChannelState } from '../../../../../packages/omnia/src/types.js';

const root = '0x' + 'ab'.repeat(32);
const poolId = 'pool-1';

const channel = {
  channelId: 'channel-registry',
  fundingTxId: 'tx',
  fundingCoinId: 'coin',
  fundingScript: 'RETURN TRUE',
  programId: 'eltoo-payment',
  programVersion: 1,
  fundingAddress: '0x' + 'cc'.repeat(32),
  tokenId: '0x00',
  tokenScale: 0,
  totalValue: 1000n,
  parties: [
    { partyId: 'a', publicKeyDigest: '0x' + '11'.repeat(32), addressIndex: 0 },
    { partyId: 'b', publicKeyDigest: '0x' + '22'.repeat(32), addressIndex: 0 },
  ],
  balances: { a: 600n, b: 400n },
  pendingHTLCs: [],
  currentSequence: 0,
  onChainSequence: 0,
  latestState: null,
  stateLog: [],
  status: 'active',
  channelType: 'direct',
  createdAt: 1,
  updatedAt: 1,
} as OmniaChannel;

describe('registry root anchoring (OMN-135)', () => {
  test('writes the root and pool into signed state variables', () => {
    const transition = buildRegistryRootTransition({ root, poolId });
    const draft = buildProgramUpdateTx(channel, 1, channel.balances, [], transition);
    const variable = draft.stateVariables.find((entry) => entry.port === REGISTRY_ROOT_STATE_PORT);
    expect(variable?.value).toBe(`${root}|${poolId}`);

    const plain = buildProgramUpdateTx(channel, 1, channel.balances, []);
    expect(plain.stateVariables.some((entry) => entry.port === REGISTRY_ROOT_STATE_PORT)).toBe(false);
  });

  test('verifies the root from state and binds the pool', () => {
    const transition = buildRegistryRootTransition({ root, poolId });
    const draft = buildProgramUpdateTx(channel, 1, channel.balances, [], transition);

    expect(verifyRegistryRootInState(
      { stateVariables: draft.stateVariables } as never,
      root,
      poolId,
    ).valid).toBe(true);
    expect(verifyRegistryRootInState(
      { stateVariables: draft.stateVariables } as never,
      root,
      'other-pool',
    ).valid).toBe(false);
    expect(verifyRegistryRootInState(
      { stateVariables: draft.stateVariables } as never,
      '0x' + 'dd'.repeat(32),
      poolId,
    ).valid).toBe(false);
  });

  test('does not trust the transition field without a state variable', () => {
    const verdict = verifyRegistryRootInState({
      programTransition: buildRegistryRootTransition({ root, poolId }),
      stateVariables: [],
    } as never, root, poolId);
    expect(verdict.valid).toBe(false);
    expect(verdict.error).toMatch(/no registry root/);
  });
});

/**
 * R2-SIGN-6 (OMN-135): the registry root used to be written only when the
 * caller happened to pass a `registry_root` transition, and nothing in the
 * normal update/transition path produced or verified it. A programme
 * transition that carries a root must produce the committed state variable,
 * the commitment must survive later updates, and verification must fail closed
 * when a root is claimed but not committed.
 */
describe('registry root producer and verification (R2-SIGN-6)', () => {
  const registryTransition = {
    action: 'transfer',
    inputs: { registryRoot: root, registryPoolId: poolId },
  } as ProgramTransition;

  const rootVariable = (variables: Array<{ port: number; value?: unknown }>) =>
    variables.find((entry) => entry.port === REGISTRY_ROOT_STATE_PORT);

  test('any programme transition carrying a root produces the state variable', () => {
    const draft = buildProgramUpdateTx(channel, 1, channel.balances, [], registryTransition);
    expect(rootVariable(draft.stateVariables)?.value).toBe(`${root}|${poolId}`);
    expect(draft.stateVariables).toContainEqual(
      expect.objectContaining({ port: REGISTRY_ROOT_STATE_PORT, value: `${root}|${poolId}` }),
    );
  });

  test('a committed root is carried forward by later updates', () => {
    const first = buildProgramUpdateTx(channel, 1, channel.balances, [], registryTransition);
    const anchored = {
      ...channel,
      currentSequence: 1,
      latestState: { sequence: 1, stateVariables: first.stateVariables },
    } as unknown as OmniaChannel;
    const next = buildProgramUpdateTx(
      anchored,
      2,
      anchored.balances,
      [],
      { action: 'transfer', inputs: { amount: 1n } } as ProgramTransition,
    );
    expect(rootVariable(next.stateVariables)?.value).toBe(`${root}|${poolId}`);
  });

  test('verification fails closed when a root is claimed but not committed', () => {
    const draft = buildProgramUpdateTx(channel, 1, channel.balances, [], registryTransition);
    expect(verifyRegistryRootCommitment(registryTransition, draft.stateVariables).valid).toBe(true);

    const stripped = draft.stateVariables.filter((entry) => entry.port !== REGISTRY_ROOT_STATE_PORT);
    const missing = verifyRegistryRootCommitment(registryTransition, stripped);
    expect(missing.valid).toBe(false);
    expect(missing.error).toMatch(/carries none/);

    const mismatched = verifyRegistryRootCommitment(registryTransition, [
      ...stripped,
      { port: REGISTRY_ROOT_STATE_PORT, value: `0x${'dd'.repeat(32)}|${poolId}`, type: 'string' },
    ]);
    expect(mismatched.valid).toBe(false);
    expect(mismatched.error).toMatch(/does not match the claimed/);
  });

  test('a root committed by the previous state cannot silently vanish or change', () => {
    const draft = buildProgramUpdateTx(channel, 1, channel.balances, [], registryTransition);
    const dropped = verifyRegistryRootCommitment(undefined, [], draft.stateVariables);
    expect(dropped.valid).toBe(false);
    expect(dropped.error).toMatch(/dropped its committed registry root/);

    const unclaimed = verifyRegistryRootCommitment(undefined, [
      { port: REGISTRY_ROOT_STATE_PORT, value: `${root}|${poolId}`, type: 'string' },
    ]);
    expect(unclaimed.valid).toBe(false);
    expect(unclaimed.error).toMatch(/no transition claims/);
  });

  test('the co-sign path rejects a claimed root missing from the signed state', () => {
    const unsigned = buildStateUpdate(
      channel,
      { newSequence: 1, newBalances: channel.balances, programTransition: registryTransition },
      { publicKeyDigest: channel.parties[0].publicKeyDigest },
    );
    expect(rootVariable(unsigned.stateVariables)?.value).toBe(`${root}|${poolId}`);

    const normalize = <T>(value: T): T => JSON.parse(JSON.stringify(value, (_key, item) =>
      typeof item === 'bigint' ? item.toString() : item));

    const tampered = {
      sequence: unsigned.newSequence,
      ...unsigned,
      balances: unsigned.newBalances,
      pendingHTLCs: unsigned.pendingHTLCs,
      signatures: { [channel.parties[0].partyId]: new Uint8Array([1]) },
      signingIndices: { [channel.parties[0].partyId]: { addressIndex: 0, l1: 1, l2: 0 } },
      stateVariables: normalize(unsigned.stateVariables.filter(
        (entry) => entry.port !== REGISTRY_ROOT_STATE_PORT,
      )),
    } as unknown as SignedChannelState;
    const verdict = validateStateForCoSign(channel, tampered);
    expect(verdict.valid).toBe(false);
    expect(verdict.errors.join(' ')).toMatch(/registry root commitment failed: .*carries none/);
  });

  test('a partial root claim is rejected rather than silently ignored', () => {
    expect(() => verifyRegistryRootCommitment(
      { action: 'transfer', inputs: { registryRoot: root } } as ProgramTransition,
      [],
    )).not.toThrow();
    const verdict = verifyRegistryRootCommitment(
      { action: 'transfer', inputs: { registryRoot: root } } as ProgramTransition,
      [],
    );
    expect(verdict.valid).toBe(false);
    expect(verdict.error).toMatch(/requires root and poolId/);
    expect(() => buildProgramUpdateTx(
      channel,
      1,
      channel.balances,
      [],
      { action: 'transfer', inputs: { registryRoot: root } } as ProgramTransition,
    )).toThrow(/requires root and poolId/);
  });
});
