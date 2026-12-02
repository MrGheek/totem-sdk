/**
 * omnia/registry-anchor.ts — Embed the pool registry root in channel state (#26).
 *
 * A channel program carries the registry root as a program variable so on-chain
 * settlement cannot override an off-chain position: co-signers verify the
 * announced root against the channel commitment before signing.
 */

import type { ProgramTransition, SignedChannelState } from './types.js';
import type { StateValue } from './types.js';

export const REGISTRY_ROOT_ACTION = 'registry_root';

/**
 * OMN-135: state port carrying the registry root. The root must live in the
 * signed state variables, not in the free-form transition field.
 *
 * R2-SIGN-11: 140 was already taken by the HTLC hashlock. A shared port makes
 * the two state sets overwrite each other, so the registry root moved to the
 * first free slot after the HTLC block (140–144).
 */
export const REGISTRY_ROOT_STATE_PORT = 145;

export function registryRootStateValue(root: string, poolId: string): string {
  return `${root}|${poolId}`;
}

export interface RegistryRootTransitionInputs {
  root: string;
  poolId: string;
  domain?: string;
}

/**
 * Build a `ProgramTransition` that carries the registry root into channel state.
 * Co-signers read this from the signed state and verify it against the pool
 * anchor before co-signing.
 */
export function buildRegistryRootTransition(input: RegistryRootTransitionInputs): ProgramTransition {
  return {
    action: REGISTRY_ROOT_ACTION,
    inputs: {
      root: input.root,
      poolId: input.poolId,
      ...(input.domain ? { domain: input.domain } : {}),
    },
    metadata: {
      kind: 'liquidity-bond-registry-root',
    },
  };
}

/**
 * Verify that a signed channel state announces the expected registry root.
 * Returns the failure reason when the root is missing or mismatched.
 */
export function verifyRegistryRootInState(
  state: SignedChannelState,
  expectedRoot: string,
  expectedPoolId?: string,
): { valid: boolean; error?: string } {
  const variable = state.stateVariables?.find((entry) => entry.port === REGISTRY_ROOT_STATE_PORT);
  if (!variable) {
    return { valid: false, error: 'channel state carries no registry root' };
  }
  const [announced, poolId] = String(variable.value).split('|');
  if (announced !== expectedRoot) {
    return { valid: false, error: `announced registry root ${announced} does not match expected ${expectedRoot}` };
  }
  if (expectedPoolId !== undefined && poolId !== expectedPoolId) {
    return { valid: false, error: `announced registry pool ${poolId} does not match expected ${expectedPoolId}` };
  }
  return { valid: true };
}

/**
 * OMN-135: append the root/pool state variable for a registry_root transition so
 * it is covered by the signed update digest.
 */
export function registryRootStateVariables(
  transition: ProgramTransition | undefined,
  variables: StateValue[],
): StateValue[] {
  if (!transition || transition.action !== REGISTRY_ROOT_ACTION) return variables;
  const root = String(transition.inputs?.root ?? '');
  const poolId = String(transition.inputs?.poolId ?? '');
  if (!root || !poolId) {
    throw new Error('registry_root requires root and poolId');
  }
  return [
    ...variables.filter((entry) => entry.port !== REGISTRY_ROOT_STATE_PORT),
    { port: REGISTRY_ROOT_STATE_PORT, value: registryRootStateValue(root, poolId), type: 'string' },
  ];
}
