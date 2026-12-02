/**
 * omnia-pool/rooting.ts — Anchorable registry transitions.
 *
 * Wraps `@totemsdk/liquidity-bond` rooted transitions so pool mutations can
 * yield a signed delta + root (federation + on-chain anchoring) without the
 * caller hand-rolling the root computation.
 */

import { signRegistryTransition, type LiquidityBondRegistryState, type RegistryOperation, type RegistrySignedTransition } from '@totemsdk/liquidity-bond';
import type { RegistryRootingContext } from './types.js';

/**
 * Sign the resulting registry when a rooting context is provided, otherwise
 * return `undefined` (pure-record mode, no anchoring).
 *
 * R2-POOL-10: `previousRoot` defaults to the anchor the mutated registry was
 * built on (`registry.root`, which every registry mutator carries forward), and
 * the transition sequence advances it. Previously the default was `undefined`,
 * so every pool transition signed `previousRoot: genesis` and
 * `applyRegistryTransition` rejected every transition after the first — the
 * anchor chain could never be applied.
 */
export async function maybeSignTransition(
  rooting: RegistryRootingContext | undefined,
  registry: LiquidityBondRegistryState,
  op: RegistryOperation,
  previousRoot?: string,
): Promise<RegistrySignedTransition | undefined> {
  if (!rooting?.signer) return undefined;
  return signRegistryTransition(registry, rooting.op ?? op, rooting.signer, {
    signIndices: rooting.signIndices,
    previousRoot: previousRoot ?? rooting.previousRoot ?? registry.root,
    // The registry handed in is the post-mutation state, so it still carries the
    // predecessor's sequence (`serializeRegistryState` excludes both fields).
    sequence: (registry.sequence ?? 0) + 1,
    reason: rooting.reason,
  });
}

/**
 * One-shot helper for transitions that do not carry their own rooting context
 * (e.g. sync mutations like `depositToPool`). Provide the mutated registry plus
 * an op description and get a signed, anchorable transition record.
 */
export async function commitRegistryTransition(params: {
  registry: LiquidityBondRegistryState;
  op: RegistryOperation;
  rooting: RegistryRootingContext;
}): Promise<RegistrySignedTransition> {
  return signRegistryTransition(params.registry, params.rooting.op ?? params.op, params.rooting.signer, {
    signIndices: params.rooting.signIndices,
    // R2-POOL-10: same anchor rule as `maybeSignTransition`.
    previousRoot: params.rooting.previousRoot ?? params.registry.root,
    sequence: (params.registry.sequence ?? 0) + 1,
    reason: params.rooting.reason,
  });
}