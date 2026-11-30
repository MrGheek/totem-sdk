/**
 * OMN-135 — the registry root must live in the signed state variables.
 */

import { buildProgramUpdateTx } from '../../../../../packages/omnia/src/program.js';
import {
  buildRegistryRootTransition,
  REGISTRY_ROOT_STATE_PORT,
  verifyRegistryRootInState,
} from '../../../../../packages/omnia/src/registry-anchor.js';
import type { OmniaChannel } from '../../../../../packages/omnia/src/types.js';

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
