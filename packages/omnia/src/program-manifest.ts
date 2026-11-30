/**
 * omnia/program-manifest.ts — RFC-085 channel program identity and composition.
 *
 * A deterministic manifest pins a program's *stateful semantics* (not just its
 * name/version) so two parties can agree on exactly what a program enforces,
 * and so a composition of programs can be validated for unknown manifests,
 * dependency cycles and overlapping state-port reservations.
 *
 * Pure module: no chain I/O. The KISSVM script is produced by the program's
 * `buildScript` (kissvm); this module hashes and validates the declared
 * semantics and composition graph.
 */

import { hashCanonicalStrict } from '@totemsdk/core';
import { PROGRAM_STATE_PORT_MIN } from './state-vars.js';

export const PROGRAM_MANIFEST_DOMAIN = 'totem.omnia.program-manifest.v1';
export const PROGRAM_COMPOSITION_DOMAIN = 'totem.omnia.program-composition.v1';

export const PROGRAM_MANIFEST_SCHEMA = 'totem.omnia.program-manifest/v1' as const;
export const PROGRAM_COMPOSITION_SCHEMA = 'totem.omnia.program-composition/v1' as const;

const HEX64 = /^[0-9a-f]{64}$/;

/** A reserved, inclusive state-port range a program owns. */
export interface PortReservationV1 {
  start: number;
  end: number;
  meaning: string;
}

/**
 * A program's declared identity + semantics (RFC-085 §2). `semanticHash`
 * commits every field below it, so a changed transition/authorization/schema
 * policy yields a different manifest hash.
 */
export interface ChannelProgramManifestV1 {
  schema: typeof PROGRAM_MANIFEST_SCHEMA;
  id: string;
  version: number;
  semanticHash: string;
  scriptTemplateHash: string;
  stateSchemaHash: string;
  transitionSchemaHash: string;
  /** Optional: '' when the program has no settlement policy of its own. */
  settlementProfileHash: string;
  /** Optional: '' when the program defers to the channel's default authorization. */
  authorizationPolicyHash: string;
  allowedAssetProfile: string;
  portReservations: PortReservationV1[];
  maxTransitionBytes: number;
  maxEvidenceRefs: number;
  capabilities: string[];
}

/** A composition of program instances with an acyclic binding graph (RFC-085 §2). */
export interface ProgramCompositionV1 {
  schema: typeof PROGRAM_COMPOSITION_SCHEMA;
  compositionId: string;
  components: { instanceId: string; manifestHash: string }[];
  bindings: { source: string; target: string; ruleHash: string }[];
  settlementPlanHash: string;
  maxSteps: number;
}

type ManifestInput = Omit<ChannelProgramManifestV1, 'schema' | 'semanticHash'>;

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortReservations(reservations: readonly PortReservationV1[]): PortReservationV1[] {
  return [...reservations].sort((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * Stable hash over a manifest's semantic fields (excluding `semanticHash`).
 * Order-independent: port reservations are sorted by range and capabilities
 * lexicographically before hashing.
 */
export function computeProgramManifestSemanticHash(input: ManifestInput): string {
  return hashCanonicalStrict(PROGRAM_MANIFEST_DOMAIN, {
    schema: PROGRAM_MANIFEST_SCHEMA,
    id: input.id,
    version: input.version,
    scriptTemplateHash: input.scriptTemplateHash,
    stateSchemaHash: input.stateSchemaHash,
    transitionSchemaHash: input.transitionSchemaHash,
    settlementProfileHash: input.settlementProfileHash,
    authorizationPolicyHash: input.authorizationPolicyHash,
    allowedAssetProfile: input.allowedAssetProfile,
    portReservations: sortReservations(input.portReservations),
    maxTransitionBytes: input.maxTransitionBytes,
    maxEvidenceRefs: input.maxEvidenceRefs,
    capabilities: [...input.capabilities].sort(compareCodeUnits),
  });
}

/** Build a manifest, computing its `semanticHash` and validating it. */
export function buildChannelProgramManifest(input: ManifestInput): ChannelProgramManifestV1 {
  const manifest: ChannelProgramManifestV1 = {
    schema: PROGRAM_MANIFEST_SCHEMA,
    ...input,
    semanticHash: computeProgramManifestSemanticHash(input),
  };
  validateChannelProgramManifest(manifest);
  return manifest;
}

/** Validate a manifest's shape, port reservations and semantic hash. */
export function validateChannelProgramManifest(manifest: ChannelProgramManifestV1): void {
  if (manifest.schema !== PROGRAM_MANIFEST_SCHEMA) {
    throw new Error(`program-manifest: unsupported schema ${String(manifest.schema)}`);
  }
  if (!manifest.id) throw new Error('program-manifest: id is required');
  if (!Number.isInteger(manifest.version) || manifest.version < 1) {
    throw new Error('program-manifest: version must be a positive integer');
  }

  for (const field of ['semanticHash', 'scriptTemplateHash', 'stateSchemaHash', 'transitionSchemaHash'] as const) {
    if (!HEX64.test(manifest[field])) {
      throw new Error(`program-manifest: ${field} must be a 64-char lowercase hex digest`);
    }
  }
  for (const field of ['settlementProfileHash', 'authorizationPolicyHash'] as const) {
    if (manifest[field] !== '' && !HEX64.test(manifest[field])) {
      throw new Error(`program-manifest: ${field} must be empty or a 64-char lowercase hex digest`);
    }
  }

  if (manifest.portReservations.length === 0) {
    // A base program (e.g. eltoo-payment) may use only the reserved core ports
    // (100–103) and reserve none of its own. That is valid.
  }
  const sorted = sortReservations(manifest.portReservations);
  let previousEnd = -1;
  for (const reservation of sorted) {
    if (!Number.isInteger(reservation.start) || !Number.isInteger(reservation.end)) {
      throw new Error('program-manifest: port reservations must be integer ranges');
    }
    if (reservation.start < PROGRAM_STATE_PORT_MIN) {
      throw new Error(`program-manifest: port reservation start must be >= ${PROGRAM_STATE_PORT_MIN}`);
    }
    if (reservation.end < reservation.start) {
      throw new Error('program-manifest: port reservation end must be >= start');
    }
    if (reservation.start <= previousEnd) {
      throw new Error(`program-manifest: port reservations overlap at ${reservation.start}`);
    }
    previousEnd = reservation.end;
  }

  if (!Number.isInteger(manifest.maxTransitionBytes) || manifest.maxTransitionBytes <= 0) {
    throw new Error('program-manifest: maxTransitionBytes must be a positive integer');
  }
  if (!Number.isInteger(manifest.maxEvidenceRefs) || manifest.maxEvidenceRefs < 0) {
    throw new Error('program-manifest: maxEvidenceRefs must be a non-negative integer');
  }

  const expected = computeProgramManifestSemanticHash(manifest);
  if (expected !== manifest.semanticHash) {
    throw new Error('program-manifest: semanticHash does not match the declared semantics');
  }
}

/** Stable hash over a composition (excluding `compositionId`). */
export function computeProgramCompositionId(input: Omit<ProgramCompositionV1, 'schema' | 'compositionId'>): string {
  return hashCanonicalStrict(PROGRAM_COMPOSITION_DOMAIN, {
    schema: PROGRAM_COMPOSITION_SCHEMA,
    components: [...input.components].sort((a, b) => compareCodeUnits(a.instanceId, b.instanceId)),
    bindings: [...input.bindings].sort(
      (a, b) => compareCodeUnits(a.source, b.source) || compareCodeUnits(a.target, b.target),
    ),
    settlementPlanHash: input.settlementPlanHash,
    maxSteps: input.maxSteps,
  });
}

/** Build a composition, computing its `compositionId`. */
export function buildProgramComposition(
  input: Omit<ProgramCompositionV1, 'schema' | 'compositionId'>,
): ProgramCompositionV1 {
  return {
    schema: PROGRAM_COMPOSITION_SCHEMA,
    ...input,
    compositionId: computeProgramCompositionId(input),
  };
}

function assertAcyclic(
  components: readonly { instanceId: string }[],
  bindings: readonly { source: string; target: string }[],
): void {
  const adjacency = new Map<string, string[]>();
  for (const c of components) adjacency.set(c.instanceId, []);
  for (const b of bindings) adjacency.get(b.source)!.push(b.target);

  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>(components.map((c) => [c.instanceId, WHITE]));

  const visit = (id: string): void => {
    color.set(id, GRAY);
    for (const next of adjacency.get(id) ?? []) {
      if (color.get(next) === GRAY) {
        throw new Error(`program-composition: dependency cycle through "${next}"`);
      }
      if (color.get(next) === WHITE) visit(next);
    }
    color.set(id, BLACK);
  };

  for (const c of components) {
    if (color.get(c.instanceId) === WHITE) visit(c.instanceId);
  }
}

/**
 * Validate a composition against a manifest resolver (RFC-085 §2): every
 * component references a known manifest, bindings connect known instances, the
 * binding graph is acyclic, and no two components reserve overlapping ports.
 */
export function validateProgramComposition(
  composition: ProgramCompositionV1,
  resolveManifest: (manifestHash: string) => ChannelProgramManifestV1 | null,
): void {
  if (composition.schema !== PROGRAM_COMPOSITION_SCHEMA) {
    throw new Error(`program-composition: unsupported schema ${String(composition.schema)}`);
  }
  if (composition.components.length === 0) {
    throw new Error('program-composition: at least one component is required');
  }

  const instanceIds = new Set<string>();
  const manifests = new Map<string, ChannelProgramManifestV1>();
  for (const component of composition.components) {
    if (instanceIds.has(component.instanceId)) {
      throw new Error(`program-composition: duplicate instanceId "${component.instanceId}"`);
    }
    instanceIds.add(component.instanceId);
    const manifest = resolveManifest(component.manifestHash);
    if (!manifest) {
      throw new Error(`program-composition: unknown manifest ${component.manifestHash}`);
    }
    validateChannelProgramManifest(manifest);
    // OMN-163: the resolver must return the manifest the component named.
    if (manifest.semanticHash !== component.manifestHash) {
      throw new Error(
        `program-composition: resolver returned manifest ${manifest.semanticHash} `
        + `for requested hash ${component.manifestHash}`,
      );
    }
    manifests.set(component.instanceId, manifest);
  }

  for (const binding of composition.bindings) {
    if (!instanceIds.has(binding.source) || !instanceIds.has(binding.target)) {
      throw new Error('program-composition: binding references an unknown instance');
    }
  }

  assertAcyclic(composition.components, composition.bindings);

  const usedPorts = new Map<number, string>();
  for (const [instanceId, manifest] of manifests) {
    for (const reservation of manifest.portReservations) {
      for (let port = reservation.start; port <= reservation.end; port++) {
        const owner = usedPorts.get(port);
        if (owner !== undefined && owner !== instanceId) {
          throw new Error(`program-composition: port ${port} reserved by both "${owner}" and "${instanceId}"`);
        }
        usedPorts.set(port, instanceId);
      }
    }
  }

  if (!Number.isInteger(composition.maxSteps) || composition.maxSteps < 1) {
    throw new Error('program-composition: maxSteps must be a positive integer');
  }

  const expected = computeProgramCompositionId(composition);
  if (expected !== composition.compositionId) {
    throw new Error('program-composition: compositionId does not match the declared composition');
  }
}
