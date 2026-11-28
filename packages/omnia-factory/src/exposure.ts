/**
 * omnia-factory/exposure.ts — RFC-084 factory descendant feasibility model.
 *
 * A pure feasibility model for depth-one virtual channels under a checkpoint
 * factory: it validates that a factory's confirmed backing equals its free
 * balances + child locked principal + reserved fees, plans the parent escape so
 * a child's principal is materialized as a locked output (never redistributed
 * to free balances), and applies child-internal transfers without changing the
 * parent allocation.
 *
 * This is a model/validator only — C1 (contestable descendants) still requires
 * an actual KISSVM covenant gate (RFC-079) before deployment.
 */

import { hashCanonicalStrict } from '@totemsdk/core';

const INT_DECIMAL = /^(0|[1-9][0-9]*)$/;

function atoms(value: string, field: string): bigint {
  if (!INT_DECIMAL.test(value)) {
    throw new Error(`factory-exposure: ${field} must be a non-negative integer atom string`);
  }
  return BigInt(value);
}

export interface ChildEncmbrance {
  childId: string;
  lockedAtoms: string;
  /** Internal child entitlements; sum must equal lockedAtoms. */
  entitlements: Record<string, string>;
}

export interface FactoryExposureModel {
  factoryId: string;
  fundingCoinId: string;
  epoch: string;
  sequence: string;
  confirmedBackingAtoms: string;
  freeBalances: Record<string, string>;
  children: ChildEncmbrance[];
  reservedFeeAtoms: string;
}

export type FactoryEscapeOutputKind = 'free' | 'child-locked';

export interface FactoryEscapeOutput {
  kind: FactoryEscapeOutputKind;
  /** Set for `free` outputs (a participant's free allocation). */
  partyId?: string;
  /** Set for `child-locked` outputs (a child's materialized principal). */
  childId?: string;
  amountAtoms: string;
}

/**
 * Validate factory-exposure conservation and integrity:
 * confirmedBacking == Σ freeBalances + Σ child.lockedAtoms + reservedFee.
 * Also rejects duplicate child ids and a child whose entitlements do not sum to
 * its locked principal.
 */
export function validateFactoryExposure(model: FactoryExposureModel): void {
  let freeTotal = 0n;
  for (const [party, amount] of Object.entries(model.freeBalances)) {
    freeTotal += atoms(amount, `free balance ${party}`);
  }

  let childTotal = 0n;
  const seenChildren = new Set<string>();
  for (const child of model.children) {
    if (seenChildren.has(child.childId)) {
      throw new Error(`factory-exposure: duplicate child encumbrance ${child.childId}`);
    }
    seenChildren.add(child.childId);
    const locked = atoms(child.lockedAtoms, `child ${child.childId} lockedAtoms`);
    let entitlementTotal = 0n;
    for (const [party, amount] of Object.entries(child.entitlements)) {
      entitlementTotal += atoms(amount, `child ${child.childId} entitlement ${party}`);
    }
    if (entitlementTotal !== locked) {
      throw new Error(
        `factory-exposure: child ${child.childId} entitlements sum ${entitlementTotal} != lockedAtoms ${locked}`,
      );
    }
    childTotal += locked;
  }

  const fee = atoms(model.reservedFeeAtoms, 'reservedFeeAtoms');
  const backing = atoms(model.confirmedBackingAtoms, 'confirmedBackingAtoms');
  if (freeTotal + childTotal + fee !== backing) {
    throw new Error(
      `factory-exposure: conservation violated — free ${freeTotal} + children ${childTotal} + fee ${fee} != backing ${backing}`,
    );
  }
}

/**
 * Plan the parent escape: each free balance becomes a free output and each
 * child's principal becomes a `child-locked` output. The child principal is
 * materialized, never redistributed into free balances.
 */
export function planFactoryEscape(model: FactoryExposureModel): FactoryEscapeOutput[] {
  validateFactoryExposure(model);
  const outputs: FactoryEscapeOutput[] = [];
  for (const [party, amount] of Object.entries(model.freeBalances)) {
    if (BigInt(amount) > 0n) outputs.push({ kind: 'free', partyId: party, amountAtoms: amount });
  }
  for (const child of model.children) {
    if (BigInt(child.lockedAtoms) > 0n) {
      outputs.push({ kind: 'child-locked', childId: child.childId, amountAtoms: child.lockedAtoms });
    }
  }
  return outputs;
}

/**
 * Apply a child-internal transfer (from → to, within the child's entitlements).
 * The parent free allocation and the child's locked principal are unchanged; a
 * transfer that would overdraw the payer's entitlement is rejected.
 */
export function applyChildTransfer(
  model: FactoryExposureModel,
  childId: string,
  from: string,
  to: string,
  atomsToMove: string,
): FactoryExposureModel {
  const move = atoms(atomsToMove, 'transfer atoms');
  if (move === 0n) return model;
  if (from === to) throw new Error('factory-exposure: self-transfer');

  const child = model.children.find((c) => c.childId === childId);
  if (!child) throw new Error(`factory-exposure: unknown child ${childId}`);
  const fromBalance = atoms(child.entitlements[from] ?? '0', `child ${childId} entitlement ${from}`);
  if (move > fromBalance) throw new Error(`factory-exposure: child ${childId} payer ${from} underfunded`);

  const nextChild: ChildEncmbrance = {
    ...child,
    entitlements: {
      ...child.entitlements,
      [from]: (fromBalance - move).toString(),
      [to]: (atoms(child.entitlements[to] ?? '0', `child ${childId} entitlement ${to}`) + move).toString(),
    },
  };
  const next: FactoryExposureModel = {
    ...model,
    children: model.children.map((c) => (c.childId === childId ? nextChild : c)),
  };
  validateFactoryExposure(next);
  return next;
}

/** Deterministic commitment to the free-allocation and child-allocation sets. */
export function computeExposureRoots(model: FactoryExposureModel): {
  freeAllocationRoot: string;
  childAllocationRoot: string;
} {
  validateFactoryExposure(model);
  const free = Object.entries(model.freeBalances)
    .map(([party, amount]) => ({ party, amount }))
    .sort((a, b) => (a.party < b.party ? -1 : a.party > b.party ? 1 : 0));
  const freeAllocationRoot = hashCanonicalStrict('totem.factory.free-allocation.v1', free);
  const children = model.children
    .map((c) => ({ childId: c.childId, lockedAtoms: c.lockedAtoms }))
    .sort((a, b) => (a.childId < b.childId ? -1 : a.childId > b.childId ? 1 : 0));
  const childAllocationRoot = hashCanonicalStrict('totem.factory.child-allocation.v1', children);
  return { freeAllocationRoot, childAllocationRoot };
}
