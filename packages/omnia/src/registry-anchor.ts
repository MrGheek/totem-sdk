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
 * R2-SIGN-6: read the registry root a transition claims, whatever its action.
 *
 * OMN-135 was opt-in: only a transition whose action was exactly
 * `registry_root` produced the state variable, so the normal update/transition
 * path never committed an anchor and nothing verified one. A programme
 * transition now carries the root in its canonical inputs
 * (`registryRoot`/`registryPoolId`), and the dedicated `registry_root` action
 * keeps working. A partial claim (root without pool) is a hard error, never a
 * silently ignored field.
 */
export function readClaimedRegistryRoot(
  transition: ProgramTransition | undefined,
): { root: string; poolId: string } | undefined {
  if (!transition) return undefined;
  const inputs = transition.inputs ?? {};
  const isRegistryAction = transition.action === REGISTRY_ROOT_ACTION;
  const rawRoot = inputs.registryRoot ?? (isRegistryAction ? inputs.root : undefined);
  const rawPoolId = inputs.registryPoolId ?? (isRegistryAction ? inputs.poolId : undefined);
  const root = rawRoot === undefined ? '' : String(rawRoot);
  const poolId = rawPoolId === undefined ? '' : String(rawPoolId);
  if (!root && !poolId) {
    if (isRegistryAction) {
      throw new Error(`${REGISTRY_ROOT_ACTION} requires root and poolId`);
    }
    return undefined;
  }
  if (!root || !poolId) {
    throw new Error(
      `${REGISTRY_ROOT_ACTION} requires root and poolId; the transition claims '${root}|${poolId}'`,
    );
  }
  return { root, poolId };
}

function registryRootVariable(variables: StateValue[] | undefined): StateValue | undefined {
  return variables?.find((entry) => entry.port === REGISTRY_ROOT_STATE_PORT);
}

/**
 * OMN-135 / R2-SIGN-6: append the root/pool state variable for any transition
 * that carries a registry root, so it is covered by the signed update digest.
 * When the transition does not claim a new root the previously committed one is
 * carried forward: an anchor that vanishes on the next ordinary update is not a
 * commitment.
 */
export function registryRootStateVariables(
  transition: ProgramTransition | undefined,
  variables: StateValue[],
  previousStateVariables?: StateValue[],
): StateValue[] {
  const claimed = readClaimedRegistryRoot(transition);
  const carried = registryRootVariable(previousStateVariables);
  const withoutRoot = variables.filter((entry) => entry.port !== REGISTRY_ROOT_STATE_PORT);
  if (!claimed) {
    return carried ? [...withoutRoot, carried] : withoutRoot;
  }
  return [
    ...withoutRoot,
    { port: REGISTRY_ROOT_STATE_PORT, value: registryRootStateValue(claimed.root, claimed.poolId), type: 'string' },
  ];
}

/**
 * R2-SIGN-6: state/commitment verification for the registry anchor.
 *
 * The root announced in the signed state must be the root the transition
 * claims, and when the transition claims none it must still be the root the
 * previous state committed. A transition that claims a root the state does not
 * carry fails closed instead of being treated as advisory metadata.
 */
export function verifyRegistryRootCommitment(
  transition: ProgramTransition | undefined,
  stateVariables: StateValue[] | undefined,
  previousStateVariables?: StateValue[],
): { valid: boolean; error?: string } {
  let claimed: { root: string; poolId: string } | undefined;
  try {
    claimed = readClaimedRegistryRoot(transition);
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : String(err) };
  }
  const variable = registryRootVariable(stateVariables);
  const previous = registryRootVariable(previousStateVariables);

  if (claimed) {
    if (!variable) {
      return {
        valid: false,
        error: `transition claims registry root ${claimed.root} but the signed state carries none`,
      };
    }
    const [announced, poolId] = String(variable.value).split('|');
    if (announced !== claimed.root || poolId !== claimed.poolId) {
      return {
        valid: false,
        error: `announced registry root ${String(variable.value)} does not match the claimed ${registryRootStateValue(claimed.root, claimed.poolId)}`,
      };
    }
    return { valid: true };
  }

  if (previous) {
    if (!variable) {
      return { valid: false, error: 'channel state dropped its committed registry root' };
    }
    if (String(variable.value) !== String(previous.value)) {
      return {
        valid: false,
        error: `announced registry root ${String(variable.value)} does not match the committed ${String(previous.value)}`,
      };
    }
    return { valid: true };
  }

  if (variable) {
    return {
      valid: false,
      error: `state announces registry root ${String(variable.value)} that no transition claims`,
    };
  }
  return { valid: true };
}
