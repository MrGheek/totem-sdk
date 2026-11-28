/**
 * RFC-085 channel program manifest + composition tests.
 *
 * Golden-free (the manifest hash is computed and then re-verified); these pin
 * the validator's rejections: wrong semantic hash, overlapping/under-range
 * ports, unknown manifests, cycles, duplicate instances and port collisions.
 */

import {
  buildChannelProgramManifest,
  validateChannelProgramManifest,
  buildProgramComposition,
  validateProgramComposition,
} from '../program-manifest.js';
import type {
  ChannelProgramManifestV1,
  ProgramCompositionV1,
} from '../program-manifest.js';

const H = (c: string) => c.repeat(64);

function makeManifest(overrides: Partial<ChannelProgramManifestV1> = {}): ChannelProgramManifestV1 {
  return buildChannelProgramManifest({
    id: 'meter',
    version: 1,
    scriptTemplateHash: H('a'),
    stateSchemaHash: H('b'),
    transitionSchemaHash: H('c'),
    settlementProfileHash: '',
    authorizationPolicyHash: '',
    allowedAssetProfile: 'native',
    portReservations: [{ start: 120, end: 122, meaning: 'meter' }],
    maxTransitionBytes: 4096,
    maxEvidenceRefs: 8,
    capabilities: ['meter', 'treasury'],
    ...overrides,
  });
}

describe('ChannelProgramManifestV1', () => {
  it('builds and validates a well-formed manifest', () => {
    const m = makeManifest();
    expect(m.semanticHash).toMatch(/^[0-9a-f]{64}$/);
    expect(() => validateChannelProgramManifest(m)).not.toThrow();
  });

  it('is order-independent for port reservations and capabilities', () => {
    const a = makeManifest({ portReservations: [{ start: 120, end: 121, meaning: 'a' }, { start: 130, end: 131, meaning: 'b' }], capabilities: ['z', 'a'] });
    const b = makeManifest({ portReservations: [{ start: 130, end: 131, meaning: 'b' }, { start: 120, end: 121, meaning: 'a' }], capabilities: ['a', 'z'] });
    expect(a.semanticHash).toBe(b.semanticHash);
  });

  it('rejects a tampered semanticHash', () => {
    const m = makeManifest();
    expect(() => validateChannelProgramManifest({ ...m, semanticHash: H('f') })).toThrow(/semanticHash/);
  });

  it('rejects overlapping port reservations', () => {
    expect(() => makeManifest({ portReservations: [{ start: 120, end: 125, meaning: 'a' }, { start: 125, end: 130, meaning: 'b' }] })).toThrow(/overlap/);
  });

  it('rejects ports below the program floor', () => {
    expect(() => makeManifest({ portReservations: [{ start: 119, end: 120, meaning: 'x' }] })).toThrow(/>= 120/);
  });

  it('rejects malformed hashes', () => {
    expect(() => makeManifest({ scriptTemplateHash: 'nothex' })).toThrow(/scriptTemplateHash/);
  });
});

function registryPair() {
  const meter = makeManifest({ id: 'meter', portReservations: [{ start: 120, end: 121, meaning: 'meter' }] });
  const treasury = makeManifest({ id: 'treasury', portReservations: [{ start: 130, end: 132, meaning: 'treasury' }] });
  const manifests = new Map<string, ChannelProgramManifestV1>([
    [meter.semanticHash, meter],
    [treasury.semanticHash, treasury],
  ]);
  const resolve = (hash: string) => manifests.get(hash) ?? null;
  return { meter, treasury, resolve };
}

function makeComposition(): ProgramCompositionV1 {
  const { meter, treasury } = registryPair();
  return buildProgramComposition({
    components: [
      { instanceId: 'm1', manifestHash: meter.semanticHash },
      { instanceId: 't1', manifestHash: treasury.semanticHash },
    ],
    bindings: [{ source: 'm1', target: 't1', ruleHash: H('d') }],
    settlementPlanHash: H('e'),
    maxSteps: 5,
  });
}

describe('ProgramCompositionV1', () => {
  it('validates a well-formed acyclic composition', () => {
    const { resolve } = registryPair();
    expect(() => validateProgramComposition(makeComposition(), resolve)).not.toThrow();
  });

  it('rejects an unknown manifest reference', () => {
    const { resolve } = registryPair();
    const c = buildProgramComposition({
      components: [{ instanceId: 'x', manifestHash: H('f') }],
      bindings: [],
      settlementPlanHash: H('e'),
      maxSteps: 1,
    });
    expect(() => validateProgramComposition(c, resolve)).toThrow(/unknown manifest/);
  });

  it('rejects a dependency cycle', () => {
    const { meter, treasury, resolve } = registryPair();
    const c = buildProgramComposition({
      components: [
        { instanceId: 'm1', manifestHash: meter.semanticHash },
        { instanceId: 't1', manifestHash: treasury.semanticHash },
      ],
      bindings: [
        { source: 'm1', target: 't1', ruleHash: H('d') },
        { source: 't1', target: 'm1', ruleHash: H('d') },
      ],
      settlementPlanHash: H('e'),
      maxSteps: 5,
    });
    expect(() => validateProgramComposition(c, resolve)).toThrow(/cycle/);
  });

  it('rejects duplicate instance ids', () => {
    const { meter, resolve } = registryPair();
    const c = buildProgramComposition({
      components: [
        { instanceId: 'm1', manifestHash: meter.semanticHash },
        { instanceId: 'm1', manifestHash: meter.semanticHash },
      ],
      bindings: [],
      settlementPlanHash: H('e'),
      maxSteps: 1,
    });
    expect(() => validateProgramComposition(c, resolve)).toThrow(/duplicate instanceId/);
  });

  it('rejects port collisions across components', () => {
    const meter = makeManifest({ id: 'meter', portReservations: [{ start: 120, end: 121, meaning: 'meter' }] });
    const clash = makeManifest({ id: 'clash', portReservations: [{ start: 121, end: 123, meaning: 'clash' }] });
    const resolve = (hash: string) => ([meter.semanticHash, clash.semanticHash].includes(hash) ? (hash === meter.semanticHash ? meter : clash) : null);
    const c = buildProgramComposition({
      components: [
        { instanceId: 'm1', manifestHash: meter.semanticHash },
        { instanceId: 'c1', manifestHash: clash.semanticHash },
      ],
      bindings: [],
      settlementPlanHash: H('e'),
      maxSteps: 1,
    });
    expect(() => validateProgramComposition(c, resolve)).toThrow(/port 121/);
  });

  it('rejects a tampered compositionId', () => {
    const { resolve } = registryPair();
    const c = makeComposition();
    expect(() => validateProgramComposition({ ...c, compositionId: H('f') }, resolve)).toThrow(/compositionId/);
  });
});
