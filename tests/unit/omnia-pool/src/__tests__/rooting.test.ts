/**
 * R2-POOL-10 — pool transitions must extend the registry anchor chain.
 *
 * `maybeSignTransition` / `commitRegistryTransition` used to sign
 * `previousRoot: undefined` for every mutation, which is the literal
 * `genesis` anchor in `registryTransitionPayload`. The first transition applied,
 * and every later one was rejected by `applyRegistryTransition` ("previousRoot
 * does not extend the registry anchor"), so the anchor chain could never be
 * applied even though each pool mutation produced a signed transition.
 */

import { sha3_256 } from '@totemsdk/core';
import {
  applyRegistryTransition,
  createEmptyLiquidityBondRegistryState,
  registerLiquidityPosition,
  signRegistryTransition,
  type LiquidityBondRegistryState,
  type RegistryRootVerifier,
  type RegistryTransitionSigner,
} from '@totemsdk/liquidity-bond';
import { maybeSignTransition, commitRegistryTransition } from '../rooting.js';

/** A signer/verifier pair with a real (sha3) signature check. */
function makeRooter() {
  const signer: RegistryTransitionSigner = {
    publicKeyDigest: 'rooter-1',
    async sign(payload: Uint8Array) {
      return sha3_256(payload);
    },
  };
  const verifier: RegistryRootVerifier = {
    publicKeyDigest: 'rooter-1',
    async verify(payload: Uint8Array, signature: Uint8Array) {
      const expected = sha3_256(payload);
      return expected.length === signature.length && expected.every((b, i) => b === signature[i]);
    },
  };
  return { signer, verifier };
}

function makeRegistry(): LiquidityBondRegistryState {
  return createEmptyLiquidityBondRegistryState();
}

function withPosition(
  registry: LiquidityBondRegistryState,
  positionId: string,
  amount: bigint,
): LiquidityBondRegistryState {
  return registerLiquidityPosition(registry, {
    positionId,
    poolId: 'pool-1',
    lpAddress: 'MxLP',
    asset: 'MINIMA',
    amount,
    purpose: 'omnia-router-liquidity',
    status: 'active',
    lockTerms: { lockType: 'none' },
    createdAt: 1_000,
  });
}

describe('R2-POOL-10 pool transition anchor chain', () => {
  it('signs previousRoot from the registry anchor, not genesis', async () => {
    const { signer } = makeRooter();
    const genesis = makeRegistry();
    const next = withPosition(genesis, 'pos-1', 1_000n);

    const transition = await maybeSignTransition(
      { signer, signIndices: { addressIndex: 0, l1: 0, l2: 0 } },
      next,
      { type: 'deposit', poolId: 'pool-1', positionId: 'pos-1' },
    );

    assertPresent(transition);
    // Genesis: nothing to extend yet.
    expect(transition.delta.previousRoot).toBeUndefined();
    expect(transition.delta.sequence).toBe(1);
  });

  it('applies two consecutive pool transitions instead of rejecting the second', async () => {
    const { signer, verifier } = makeRooter();
    const indices = { addressIndex: 0, l1: 0, l2: 0 };

    const state0 = makeRegistry();
    const state1 = withPosition(state0, 'pos-1', 1_000n);
    const transition1 = await maybeSignTransition(
      { signer, signIndices: indices },
      state1,
      { type: 'deposit', poolId: 'pool-1', positionId: 'pos-1' },
    );
    assertPresent(transition1);
    const anchored1 = await applyRegistryTransition(state0, state1, transition1, verifier);
    expect(anchored1.root).toBe(transition1.root);
    expect(anchored1.sequence).toBe(1);

    // A second pool mutation is built on the *anchored* registry.
    const state2 = withPosition(anchored1, 'pos-2', 2_000n);
    const transition2 = await maybeSignTransition(
      { signer, signIndices: { addressIndex: 0, l1: 0, l2: 1 } },
      state2,
      { type: 'deposit', poolId: 'pool-1', positionId: 'pos-2' },
    );
    assertPresent(transition2);

    // The finding: this used to be `undefined` (= genesis) on every transition.
    expect(transition2.delta.previousRoot).toBe(anchored1.root);
    expect(transition2.delta.sequence).toBe(2);

    const anchored2 = await applyRegistryTransition(anchored1, state2, transition2, verifier);
    expect(anchored2.root).toBe(transition2.root);
    expect(anchored2.sequence).toBe(2);
  });

  it('an explicitly supplied anchor still wins over the registry anchor', async () => {
    const { signer } = makeRooter();
    const anchored = {
      ...withPosition(makeRegistry(), 'pos-1', 1_000n),
      root: '0x' + 'ab'.repeat(32),
      sequence: 4,
    };
    const next = withPosition(anchored, 'pos-2', 2_000n);

    const transition = await maybeSignTransition(
      { signer, signIndices: { addressIndex: 0, l1: 0, l2: 0 }, previousRoot: '0x' + 'cd'.repeat(32) },
      next,
      { type: 'deposit', poolId: 'pool-1' },
    );
    assertPresent(transition);
    expect(transition.delta.previousRoot).toBe('0x' + 'cd'.repeat(32));
    expect(transition.delta.sequence).toBe(5);
  });

  it('commitRegistryTransition follows the same anchor rule', async () => {
    const { signer } = makeRooter();
    const anchored = {
      ...withPosition(makeRegistry(), 'pos-1', 1_000n),
      root: '0x' + 'ef'.repeat(32),
      sequence: 7,
    };
    const next = withPosition(anchored, 'pos-2', 2_000n);

    const transition = await commitRegistryTransition({
      registry: next,
      op: { type: 'position-update', poolId: 'pool-1', positionId: 'pos-2' },
      rooting: { signer, signIndices: { addressIndex: 0, l1: 0, l2: 2 } },
    });
    expect(transition.delta.previousRoot).toBe(anchored.root);
    expect(transition.delta.sequence).toBe(8);
  });

  it('genesis still signs a stable genesis anchor for an unrooted registry', async () => {
    // Regression guard for the helper itself: with no anchor anywhere, the
    // record must stay byte-identical to an explicit genesis transition.
    const { signer } = makeRooter();
    const next = withPosition(makeRegistry(), 'pos-1', 1_000n);
    const viaHelper = await maybeSignTransition(
      { signer, signIndices: { addressIndex: 0, l1: 0, l2: 0 } },
      next,
      { type: 'deposit', poolId: 'pool-1' },
    );
    const direct = await signRegistryTransition(
      next,
      { type: 'deposit', poolId: 'pool-1' },
      signer,
      { signIndices: { addressIndex: 0, l1: 0, l2: 0 }, sequence: 1, signedAt: viaHelper?.delta.signedAt },
    );
    expect(viaHelper?.delta.previousRoot).toBeUndefined();
    expect(viaHelper?.delta.opHash).toBe(direct.delta.opHash);
    expect(viaHelper?.root).toBe(direct.root);
  });
});

function assertPresent<T>(value: T | undefined): asserts value is T {
  expect(value).toBeDefined();
  if (value === undefined) throw new Error('expected a signed transition');
}
