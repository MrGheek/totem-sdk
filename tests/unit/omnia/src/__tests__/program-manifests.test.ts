/**
 * RFC-085 built-in program manifests.
 *
 * Pins that all 8 built-ins produce a valid manifest, are distinct, carry the
 * expected state-port allocations, and compose without port collisions.
 */

import {
  PROGRAM_MANIFESTS,
  METER_MANIFEST,
  TREASURY_MANIFEST,
  ELTOO_MANIFEST,
  verifyProgramScriptTemplate,
  scriptTemplateHashFor,
} from '../program-manifests.js';
import { validateChannelProgramManifest, buildProgramComposition, validateProgramComposition } from '../program-manifest.js';
import {
  AssetProgram,
  CounterProgram,
  HTLCPaymentProgram,
  MembershipProgram,
  MeterProgram,
  TreasuryProgram,
  VaultProgram,
  DefaultEltooPaymentProgram,
} from '../program.js';

describe('built-in program manifests', () => {
  it('provides a valid manifest for all 8 built-in programs', () => {
    expect(PROGRAM_MANIFESTS.size).toBe(8);
    for (const manifest of PROGRAM_MANIFESTS.values()) {
      expect(() => validateChannelProgramManifest(manifest)).not.toThrow();
      expect(manifest.semanticHash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('is keyed by id@version', () => {
    expect(PROGRAM_MANIFESTS.has('meter@1')).toBe(true);
    expect(PROGRAM_MANIFESTS.has('treasury@1')).toBe(true);
    expect(PROGRAM_MANIFESTS.get('meter@1')).toBe(METER_MANIFEST);
  });

  it('carries the expected state-port allocations', () => {
    expect(METER_MANIFEST.portReservations).toEqual([{ start: 130, end: 133, meaning: 'meter reading/usage/price/payment' }]);
    expect(TREASURY_MANIFEST.portReservations).toEqual([{ start: 160, end: 164, meaning: 'treasury snapshot/tally/cap/spent/proof' }]);
    expect(ELTOO_MANIFEST.portReservations).toEqual([]);
  });

  it('produces distinct semantics hashes per program', () => {
    const hashes = new Set([...PROGRAM_MANIFESTS.values()].map((m) => m.semanticHash));
    expect(hashes.size).toBe(8);
  });

  // R2-SIGN-12: the scriptTemplateHash is not decorative — it is the hash of the
  // program's actual script template, and every built-in manifest verifies
  // against the program it names.
  it('binds every scriptTemplateHash to its program (R2-SIGN-12)', () => {
    const programs = [
      DefaultEltooPaymentProgram,
      CounterProgram,
      MeterProgram,
      HTLCPaymentProgram,
      VaultProgram,
      TreasuryProgram,
      MembershipProgram,
      AssetProgram,
    ];
    for (const program of programs) {
      const manifest = PROGRAM_MANIFESTS.get(`${program.id}@${program.version}`);
      expect(manifest).toBeDefined();
      expect(manifest!.scriptTemplateHash).toBe(scriptTemplateHashFor(program));
      expect(() => verifyProgramScriptTemplate(program, manifest!)).not.toThrow();
    }
    // A manifest of one program does not verify against another program.
    expect(() => verifyProgramScriptTemplate(MembershipProgram, METER_MANIFEST))
      .toThrow(/is not membership@1/);
  });

  it('composes meter + treasury without port collisions', () => {
    const resolve = (hash: string) => ([METER_MANIFEST.semanticHash, TREASURY_MANIFEST.semanticHash].includes(hash)
      ? (hash === METER_MANIFEST.semanticHash ? METER_MANIFEST : TREASURY_MANIFEST)
      : null);
    const composition = buildProgramComposition({
      components: [
        { instanceId: 'm', manifestHash: METER_MANIFEST.semanticHash },
        { instanceId: 't', manifestHash: TREASURY_MANIFEST.semanticHash },
      ],
      bindings: [{ source: 'm', target: 't', ruleHash: 'ef'.repeat(32) }],
      settlementPlanHash: 'ab'.repeat(32),
      maxSteps: 3,
    });
    expect(() => validateProgramComposition(composition, resolve)).not.toThrow();
  });
});
