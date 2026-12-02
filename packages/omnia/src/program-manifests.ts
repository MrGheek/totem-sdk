/**
 * omnia/program-manifests.ts — RFC-085 manifests for the built-in programs.
 *
 * The manifest hashes are derived from each program's *actual* behaviour on a
 * canonical 2-party instantiation (script template + state-variable schema),
 * plus a structural transition-surface hash. This is a reference derivation —
 * a production program author may instead publish an explicit, hand-frozen
 * manifest.
 */

import { hashCanonicalStrict } from '@totemsdk/core';
import {
  PROGRAM_MANIFEST_DOMAIN,
  buildChannelProgramManifest,
} from './program-manifest.js';
import type { ChannelProgramManifestV1, PortReservationV1 } from './program-manifest.js';
import type { ChannelParticipant, ChannelProgram, ChannelProgramBuildStateInput, OmniaChannel } from './types.js';
import {
  DefaultEltooPaymentProgram,
  CounterProgram,
  MeterProgram,
  HTLCPaymentProgram,
  VaultProgram,
  TreasuryProgram,
  MembershipProgram,
  AssetProgram,
  ELTOO_PAYMENT_PROGRAM_ID,
  resolveChannelProgram,
} from './program.js';

const CANONICAL_PARTIES: ChannelParticipant[] = [
  { partyId: 'a', publicKeyDigest: 'aa'.repeat(32), addressIndex: 0 },
  { partyId: 'b', publicKeyDigest: 'bb'.repeat(32), addressIndex: 1 },
];

const CANONICAL_CHANNEL = {
  channelId: '0xcanonical0000001',
  fundingTxId: '0xcanonicalfunding',
  fundingCoinId: '0x' + 'cc'.repeat(32),
  fundingScript: 'RETURN TRUE',
  programId: ELTOO_PAYMENT_PROGRAM_ID,
  programVersion: 1,
  fundingAddress: '0x' + 'dd'.repeat(32),
  tokenId: '0x00',
  tokenScale: 0,
  totalValue: 2000n,
  parties: CANONICAL_PARTIES,
  balances: { a: 1000n, b: 1000n },
  pendingHTLCs: [],
  currentSequence: 0,
  latestState: null,
  stateLog: [],
  status: 'active',
  channelType: 'direct',
  createdAt: 0,
  updatedAt: 0,
} as unknown as OmniaChannel;

const CANONICAL_INPUT: ChannelProgramBuildStateInput = {
  channel: CANONICAL_CHANNEL,
  sequence: 1,
  balances: { a: 1000n, b: 1000n },
  pendingHTLCs: [],
  settlement: false,
};

const DEFAULT_MAX_TRANSITION_BYTES = 4096;
const DEFAULT_MAX_EVIDENCE_REFS = 8;

/**
 * Derive a manifest for a built-in program from its actual script/state
 * behaviour on the canonical instantiation.
 */
export function describeProgramManifest(
  program: ChannelProgram,
  portReservations: PortReservationV1[],
  capabilities: string[],
): ChannelProgramManifestV1 {
  const script = program.buildScript(CANONICAL_PARTIES);
  const scriptTemplateHash = hashCanonicalStrict(PROGRAM_MANIFEST_DOMAIN, { script });

  const stateVariables = program.buildStateVariables(CANONICAL_INPUT)
    .map((v) => ({ port: v.port, type: v.type }))
    .sort((a, b) => a.port - b.port);
  const stateSchemaHash = hashCanonicalStrict(PROGRAM_MANIFEST_DOMAIN, { stateVariables });

  const transitionSchemaHash = hashCanonicalStrict(PROGRAM_MANIFEST_DOMAIN, {
    id: program.id,
    version: program.version,
    ports: [...portReservations].sort((a, b) => a.start - b.start).map((p) => ({ start: p.start, end: p.end })),
    hasValidateTransition: typeof program.validateTransition === 'function',
  });

  return buildChannelProgramManifest({
    id: program.id,
    version: program.version,
    scriptTemplateHash,
    stateSchemaHash,
    transitionSchemaHash,
    settlementProfileHash: '',
    authorizationPolicyHash: '',
    allowedAssetProfile: 'native',
    portReservations,
    maxTransitionBytes: DEFAULT_MAX_TRANSITION_BYTES,
    maxEvidenceRefs: DEFAULT_MAX_EVIDENCE_REFS,
    capabilities,
  });
}

export const ELTOO_MANIFEST = describeProgramManifest(
  DefaultEltooPaymentProgram,
  [],
  ['bilateral', 'eltoo', 'settlement'],
);

export const COUNTER_MANIFEST = describeProgramManifest(
  CounterProgram,
  [{ start: 120, end: 122, meaning: 'counter state/action/operand' }],
  ['counter'],
);

export const METER_MANIFEST = describeProgramManifest(
  MeterProgram,
  [{ start: 130, end: 133, meaning: 'meter reading/usage/price/payment' }],
  ['meter', 'metered-charge'],
);

export const HTLC_MANIFEST = describeProgramManifest(
  HTLCPaymentProgram,
  [{ start: 140, end: 144, meaning: 'htlc hashlock/locked/timeout/claimed/preimage' }],
  ['htlc'],
);

export const VAULT_MANIFEST = describeProgramManifest(
  VaultProgram,
  [{ start: 150, end: 152, meaning: 'vault locked/release/swept' }],
  ['vault'],
);

export const TREASURY_MANIFEST = describeProgramManifest(
  TreasuryProgram,
  [{ start: 160, end: 164, meaning: 'treasury snapshot/tally/cap/spent/proof' }],
  ['treasury', 'spend-cap'],
);

export const MEMBERSHIP_MANIFEST = describeProgramManifest(
  MembershipProgram,
  [{ start: 170, end: 172, meaning: 'membership root/pool/sequence' }],
  ['membership'],
);

export const ASSET_MANIFEST = describeProgramManifest(
  AssetProgram,
  [{ start: 180, end: 183, meaning: 'asset token/holderA/holderB/total' }],
  ['asset'],
);

const ALL = [
  ELTOO_MANIFEST,
  COUNTER_MANIFEST,
  METER_MANIFEST,
  HTLC_MANIFEST,
  VAULT_MANIFEST,
  TREASURY_MANIFEST,
  MEMBERSHIP_MANIFEST,
  ASSET_MANIFEST,
];

/** Built-in manifests keyed by `<id>@<version>`. */
export const PROGRAM_MANIFESTS: ReadonlyMap<string, ChannelProgramManifestV1> = new Map(
  ALL.map((m) => [`${m.id}@${m.version}`, m]),
);

/**
 * R2-SIGN-12 / OMN-163 (first half): the manifest's `scriptTemplateHash` must be
 * bound to a program, not just computed once.
 *
 * The hash is over the program's script on the canonical two-party
 * instantiation (see `describeProgramManifest`). Recomputing it from the program
 * proves that a manifest is the manifest *of that program*; nothing checked it
 * before, so a manifest could carry any `scriptTemplateHash` at all.
 */
export function scriptTemplateHashFor(program: ChannelProgram): string {
  return hashCanonicalStrict(PROGRAM_MANIFEST_DOMAIN, {
    script: program.buildScript(CANONICAL_PARTIES),
  });
}

/** Throw unless `manifest.scriptTemplateHash` is the script template of `program`. */
export function verifyProgramScriptTemplate(
  program: ChannelProgram,
  manifest: ChannelProgramManifestV1,
): void {
  if (manifest.id !== program.id || manifest.version !== program.version) {
    throw new Error(
      `program-manifest: manifest ${manifest.id}@${manifest.version} is not `
      + `${program.id}@${program.version}`,
    );
  }
  const expected = scriptTemplateHashFor(program);
  if (manifest.scriptTemplateHash !== expected) {
    throw new Error(
      `program-manifest: scriptTemplateHash is not bound to ${program.id}@${program.version} `
      + `(manifest ${manifest.scriptTemplateHash}, program ${expected})`,
    );
  }
}

/**
 * R2-SIGN-12: resolve a channel program and, when its identity belongs to a
 * built-in manifest, verify the program is the one that manifest describes.
 *
 * `registerChannelProgram` can register any implementation under any
 * `id@version`, including a built-in identity. Without this check a locally
 * registered (or maliciously injected) program could shadow `meter@1` while the
 * published manifest — and every peer that trusts it — still describes a
 * different script template.
 */
export function resolveVerifiedChannelProgram(
  program?: ChannelProgram | { id?: string; version?: number },
): ChannelProgram {
  const resolved = resolveChannelProgram(program);
  const manifest = PROGRAM_MANIFESTS.get(`${resolved.id}@${resolved.version}`);
  if (manifest) verifyProgramScriptTemplate(resolved, manifest);
  return resolved;
}
