import { MINIMA_DECIMALS, atomsToAmount, canonicalJsonStrict, sha3_256 } from '@totemsdk/core';
import { serializeTxBody } from '@totemsdk/txpow';
import type { OmniaChannel, OmniaTxDraft, StateValue, TxOutputDraft, HTLCRecord, SignedChannelState } from './types.js';
import { COINID_ELTOO, deriveChannelDomain } from './script.js';
import {
  computeDraftDigest,
  computeDraftJsonDigest,
  deserializeDraft,
  draftOutputCoinIds,
  draftToCanonicalMinimaBytes,
  draftToMinimaBytes,
  serializeDraft,
} from '@totemsdk/tx-builder';

// ── @totemsdk/tx-builder compatible types ───────────────────────────────────
// Mirror of EnhancedBuildParams / EnhancedCoinInput / EnhancedCoinOutput from
// @totemsdk/tx-builder (packages/tx-builder/src/enhanced-types.ts).
// Kept local to avoid a build-time dependency on tx-builder's compiled dist.
// When integrating with the full Minima chain, import these from @totemsdk/tx-builder
// directly and pass the result to @totemsdk/core's serializeTransaction().

interface TxBuilderInput {
  coinId: string;
  address: string;
  /** Decimal string — EnhancedCoinInput.amount is a string, not bigint. */
  amount: string;
  tokenId?: string;
  /**
   * Structural subset of `@totemsdk/core/scripts` `ScriptDescriptor`. R2-WIT-9:
   * this used to be `{ type: 'RETURN_TRUE' }`, which discarded the spending
   * script entirely, and the script was smuggled through `coinProofHex`.
   */
  scriptDescriptor: {
    address: string;
    scriptType: string;
    script: string;
    storeState?: boolean;
    stateVariables?: StateValue[];
  };
  /** Serialized CoinProof bytes. Never a KISSVM script (R2-WIT-9). */
  coinProofHex?: string;
}

interface TxBuilderOutput {
  address: string;
  amount: string;
  tokenId?: string;
  storeState?: boolean;
  state?: StateValue[];
}

export interface EnhancedBuildParams {
  inputs: TxBuilderInput[];
  outputs: TxBuilderOutput[];
  transactionState?: StateValue[];
  linkHash?: Uint8Array;
}

const TOKENID_MINIMA = '0x00';
export const COINID_OUTPUT = '0x00';
/**
 * Deterministic string ordering by UTF-16 code unit.
 *
 * `localeCompare` depends on the ICU build; two peers on different runtimes can
 * order the same map differently and compute different commitments.
 */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export const STATE_SETTLEMENT_PORT = 100;
export const STATE_SEQUENCE_PORT = 101;
export const STATE_COMMITMENT_V2_PORT = 102;
/** OMN-097: immutable channel domain, enforced by a v2 eltoo script. */
export const STATE_DOMAIN_PORT = 103;

function channelStateVars(settlement: boolean, sequence: number, domainId?: string): StateValue[] {
  return [
    { port: STATE_SETTLEMENT_PORT, value: settlement, type: 'bool' },
    { port: STATE_SEQUENCE_PORT, value: BigInt(sequence), type: 'number' },
    ...(domainId === undefined ? [] : [{ port: STATE_DOMAIN_PORT, value: domainId, type: 'hex' as const }]),
  ];
}

/**
 * OMN-097: the domain id a channel's script enforces, or undefined for a legacy
 * v1 script. Only v2 scripts carry the domain state port.
 */
export function channelDomainId(channel: Pick<OmniaChannel, 'channelId' | 'fundingScript'>): string | undefined {
  return new RegExp(`STATE\\(${STATE_DOMAIN_PORT}\\)`, 'i').test(channel.fundingScript)
    ? deriveChannelDomain(channel.channelId)
    : undefined;
}

function strip0x(hex: string): string {
  return hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
}

function hexToBytesLocal(hex: string): Uint8Array {
  const raw = strip0x(hex);
  if (raw.length === 0) return new Uint8Array();
  if (raw.length % 2 !== 0) throw new Error(`Invalid hex string: odd length (${raw.length})`);
  if (!/^[0-9a-fA-F]+$/.test(raw)) throw new Error(`Invalid hex string: ${hex}`);
  const out = new Uint8Array(raw.length / 2);
  for (let i = 0; i < raw.length; i += 2) out[i / 2] = Number.parseInt(raw.slice(i, i + 2), 16);
  return out;
}

function bytesToHexLocal(bytes: Uint8Array): string {
  return '0x' + Buffer.from(bytes).toString('hex');
}

function concatBytesLocal(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function bigintToJavaBytes(value: bigint): Uint8Array {
  if (value < 0n) throw new Error(`Negative MiniNumber values are not supported: ${value}`);
  if (value === 0n) return new Uint8Array([0]);
  let hex = value.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  let bytes = hexToBytesLocal(hex);
  if ((bytes[0] & 0x80) !== 0) {
    const padded = new Uint8Array(bytes.length + 1);
    padded.set(bytes, 1);
    bytes = padded;
  }
  return bytes;
}

function writeMiniNumberLocal(value: bigint, scale = 0): Uint8Array {
  const unscaled = bigintToJavaBytes(value);
  if (unscaled.length > 255) throw new Error(`MiniNumber data too large: ${unscaled.length}`);
  const out = new Uint8Array(2 + unscaled.length);
  out[0] = scale & 0xff;
  out[1] = unscaled.length;
  out.set(unscaled, 2);
  return out;
}

function writeMiniDataLocal(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  out.set(data, 4);
  return out;
}

function writeHashToStreamLocal(hex: string): Uint8Array {
  return writeMiniDataLocal(hexToBytesLocal(hex));
}

function writeMiniByteLocal(value: boolean | number): Uint8Array {
  if (typeof value === 'boolean') return new Uint8Array([value ? 1 : 0]);
  if (!Number.isInteger(value) || value < 0 || value > 255) throw new Error(`MiniByte value must be 0-255, got ${value}`);
  return new Uint8Array([value]);
}

function writeMMREntryNumberLocal(value: bigint): Uint8Array {
  return concatBytesLocal([
    writeMiniNumberLocal(0n),
    writeMiniDataLocal(bigintToJavaBytes(value)),
  ]);
}

function writeStateValueLocal(sv: StateValue): Uint8Array {
  const port = writeMiniByteLocal(sv.port);
  let type: number;
  let data: Uint8Array;
  switch (sv.type) {
    case 'bool':
      type = 8;
      data = writeMiniByteLocal(sv.value === true || String(sv.value).toUpperCase() === 'TRUE');
      break;
    case 'number':
      type = 2;
      data = writeMiniNumberLocal(
        typeof sv.value === 'bigint' ? sv.value : BigInt(String(sv.value)),
        sv.scale ?? 0,
      );
      break;
    case 'hex':
      type = 1;
      data = writeMiniDataLocal(hexToBytesLocal(String(sv.value)));
      break;
    case 'string': {
      type = 4;
      const raw = String(sv.value);
      const bracketed = raw.startsWith('[') && raw.endsWith(']') ? raw : `[${raw}]`;
      data = writeMiniDataLocal(new TextEncoder().encode(bracketed));
      break;
    }
    default:
      throw new Error(`Unknown StateValue type: ${(sv as StateValue).type}`);
  }
  return concatBytesLocal([port, writeMiniByteLocal(type), data]);
}

interface NormalizedStateValueForCommitment {
  port: number;
  type: StateValue['type'];
  value: string;
  /** MiniNumber scale, bound for number values so it cannot be re-encoded. */
  scale?: number;
}

function normalizeStateValueForCommitment(sv: StateValue): NormalizedStateValueForCommitment {
  const base = {
    port: sv.port,
    type: sv.type,
    value: typeof sv.value === 'bigint' ? sv.value.toString() : String(sv.value),
  };
  // Bind the wire scale for numbers: without it a signed state could be
  // re-encoded with a different scale (e.g. 0 instead of 44) and change the
  // on-chain value while keeping the signature valid.
  return sv.type === 'number' ? { ...base, scale: sv.scale ?? 0 } : base;
}

export function computeStateCommitmentV2(
  channel: OmniaChannel,
  sequence: number,
  balances: Record<string, bigint>,
  pendingHTLCs: HTLCRecord[],
  opts?: { settlement?: boolean; programStateVariables?: StateValue[] },
): Uint8Array {
  const programStateVariables = (opts?.programStateVariables ?? [])
    .filter(sv => ![STATE_SETTLEMENT_PORT, STATE_SEQUENCE_PORT, STATE_COMMITMENT_V2_PORT, STATE_DOMAIN_PORT].includes(sv.port))
    .map(normalizeStateValueForCommitment)
    .sort((a, b) => a.port - b.port);

  const payload = {
    version: 2,
    channelId: channel.channelId,
    fundingAddress: channel.fundingAddress,
    fundingScriptHash: Buffer.from(sha3_256(new TextEncoder().encode(channel.fundingScript.trim().toUpperCase()))).toString('hex'),
    tokenId: channel.tokenId,
    tokenScale: channel.tokenScale ?? 0,
    totalValue: channel.totalValue.toString(),
    sequence,
    settlement: opts?.settlement ?? false,
    balances: Object.fromEntries(
      Object.entries(balances)
        .sort(([a], [b]) => compareCodeUnits(a, b))
        .map(([party, balance]) => [party, balance.toString()]),
    ),
    htlcs: pendingHTLCs
      .filter(h => h.status === 'pending')
      .map(h => ({
        htlcId: h.htlcId,
        amount: h.amount.toString(),
        hashlock: h.hashlock,
        timeoutBlock: h.timeoutBlock.toString(),
        direction: h.direction,
        htlcAddress: h.htlcAddress,
        senderPublicKeyDigest: h.senderPublicKeyDigest,
        recipientPublicKeyDigest: h.recipientPublicKeyDigest,
      }))
      .sort((a, b) => compareCodeUnits(a.htlcId, b.htlcId)),
    programStateVariables,
  };

  return sha3_256(new TextEncoder().encode('totem.omnia.state.v2' + canonicalJsonStrict(payload)));
}

function channelStateVarsV2(
  channel: OmniaChannel,
  settlement: boolean,
  sequence: number,
  balances: Record<string, bigint>,
  pendingHTLCs: HTLCRecord[],
  programStateVariables: StateValue[] = [],
): StateValue[] {
  const base = channelStateVars(settlement, sequence, channelDomainId(channel));
  const commitment = computeStateCommitmentV2(channel, sequence, balances, pendingHTLCs, {
    settlement,
    programStateVariables,
  });
  return [
    ...base,
    ...programStateVariables.filter(
      sv => ![STATE_SETTLEMENT_PORT, STATE_SEQUENCE_PORT, STATE_COMMITMENT_V2_PORT, STATE_DOMAIN_PORT].includes(sv.port),
    ),
    { port: STATE_COMMITMENT_V2_PORT, value: bytesToHexLocal(commitment), type: 'hex' },
  ];
}

export function stateCommitmentV2Matches(channel: OmniaChannel, state: SignedChannelState, settlement = false): boolean {
  const sv = state.stateVariables.find(v => v.port === STATE_COMMITMENT_V2_PORT);
  if (!sv || sv.type !== 'hex') return false;
  const expected = bytesToHexLocal(computeStateCommitmentV2(channel, state.sequence, state.balances, state.pendingHTLCs, {
    settlement,
    programStateVariables: state.stateVariables,
  })).toLowerCase();
  return String(sv.value).toLowerCase() === expected;
}

/**
 * Compare two state-variable sets in the canonical form used by the commitment.
 *
 * The signed payload is the update transaction, whose state variables are derived
 * deterministically from the state fields. A `SignedChannelState` also carries a
 * copy of them; if that copy is not compared, a validly signed state can be
 * re-labelled with arbitrary state variables (and arbitrary `transactionHex`)
 * while its signature still verifies.
 */
export function stateVariablesEqual(
  actual: StateValue[] | undefined,
  expected: StateValue[] | undefined,
): boolean {
  // R2-WIT-6: a number's MiniNumber scale is part of its wire encoding. Two
  // variables with the same port/value/type but different scales (0 vs 44)
  // serialize to different bytes, so they are not the same state variable. The
  // v2 commitment already binds the scale, but the equality helper used by
  // signature verification did not — a re-labelled state could compare equal
  // here and only fail later (or not at all, on a path that trusts this).
  const norm = (list: StateValue[] | undefined) =>
    (list ?? []).map((sv) => ({
      port: sv.port,
      type: sv.type,
      value: typeof sv.value === 'bigint' ? sv.value.toString() : String(sv.value),
      ...(sv.type === 'number' ? { scale: sv.scale ?? 0 } : {}),
    }));
  const a = norm(actual);
  const b = norm(expected);
  if (a.length !== b.length) return false;
  return a.every((sv, i) =>
    sv.port === b[i].port
      && sv.type === b[i].type
      && sv.value === b[i].value
      && sv.scale === b[i].scale,
  );
}

/**
 * Convert a scaled token amount back to raw Minima units.
 * `rawAmount = scaledAmount / 10^tokenScale`
 * For native Minima (tokenScale=0), no conversion is needed.
 */
export function toRawMinima(scaledAmount: bigint, tokenScale: number): bigint {
  if (!Number.isInteger(tokenScale) || tokenScale < 0) {
    throw new Error(`tokenScale must be a non-negative integer, received ${tokenScale}`);
  }
  if (scaledAmount < 0n) throw new Error(`scaledAmount must be non-negative, received ${scaledAmount}`);
  if (tokenScale === 0) return scaledAmount;
  const divisor = 10n ** BigInt(tokenScale);
  if (scaledAmount % divisor !== 0n) {
    throw new Error(`scaledAmount ${scaledAmount} is not divisible by tokenScale divisor ${divisor}`);
  }
  return scaledAmount / divisor;
}

export function buildFundingTx(
  fundingScript: string,
  fundingScriptAddress: string,
  totalValue: bigint,
  tokenId: string,
  tokenScale: number,
  inputCoinIds: string[],
  inputAmounts: bigint[],
  inputAddresses: string[],
  extraStateVariables: StateValue[] = [],
  inputStates?: Array<{ storeState?: boolean; stateVariables?: StateValue[] }>,
): OmniaTxDraft {
  // All TX amounts must be in raw Minima units.
  // Callers supply inputAmounts in the same scaled token units as totalValue;
  // convert them here so that inputs and output are consistent.
  const inputs = inputCoinIds.map((coinId, i) => ({
    coinId,
    address: inputAddresses[i] ?? '',
    amount: toRawMinima(inputAmounts[i] ?? 0n, tokenScale),
    tokenId,
    scriptHex: '',
    storeState: inputStates?.[i]?.storeState ?? false,
    stateVariables: inputStates?.[i]?.stateVariables ?? [],
  }));

  const rawTotal = toRawMinima(totalValue, tokenScale);
  // toRawMinima already rejects negative values for the total and every input.
  const rawInputs = inputs.reduce((sum, input) => sum + input.amount, 0n);
  // A funding transaction is a spend, not a drain: the inputs must cover the
  // channel coin, and anything left over belongs to the funding coin's owner.
  if (rawInputs < rawTotal) {
    throw new Error(
      `funding inputs (${rawInputs}) are less than totalValue (${rawTotal}); ` +
      'select inputs that cover the channel value',
    );
  }
  const stateVariables = [...channelStateVars(false, 0), ...extraStateVariables];
  const output: TxOutputDraft = {
    address: fundingScriptAddress,
    amount: rawTotal,
    tokenId,
    storeState: true,
    stateVariables,
  };
  const outputs: TxOutputDraft[] = [output];
  const change = rawInputs - rawTotal;
  if (change > 0n) {
    // CAN-017: change can only go back to one owner. Paying it to the first
    // input's address silently moves another owner's value, and the draft then
    // cannot be signed by that owner anyway.
    const owners = new Set(inputs.map((input) => input.address.toLowerCase()).filter(Boolean));
    if (owners.size > 1) {
      throw new Error(
        `funding inputs span ${owners.size} addresses; change cannot be returned to a single owner. `
        + 'Fund the channel from one address per draft.',
      );
    }
    const changeAddress = inputAddresses[0];
    if (!changeAddress) {
      throw new Error('funding inputs exceed totalValue but no input address is available for change');
    }
    outputs.push({
      address: changeAddress,
      amount: change,
      tokenId,
      storeState: false,
      stateVariables: [],
    });
  }

  return {
    type: 'funding',
    inputs,
    outputs,
    storeState: true,
    stateVariables,
  };
}

export function buildUpdateTx(
  channel: OmniaChannel,
  newSequence: number,
  newBalances: Record<string, bigint>,
  pendingHTLCs: HTLCRecord[],
  programStateVariables: StateValue[] = [],
): OmniaTxDraft {
  const stateVars = channelStateVarsV2(channel, false, newSequence, newBalances, pendingHTLCs, programStateVariables);
  const rawTotal = toRawMinima(channel.totalValue, channel.tokenScale ?? 0);
  if (!channel.fundingAddress) {
    throw new Error(`channel.fundingAddress is required but not set on channel ${channel.channelId}`);
  }
  const scriptAddress = channel.fundingAddress;

  const input = {
    coinId: COINID_ELTOO,
    address: scriptAddress,
    amount: rawTotal,
    tokenId: channel.tokenId,
    scriptHex: channel.fundingScript,
  };

  const channelOutput: TxOutputDraft = {
    address: scriptAddress,
    amount: rawTotal,
    tokenId: channel.tokenId,
    storeState: true,
    stateVariables: stateVars,
  };

  return {
    type: 'update',
    inputs: [input],
    outputs: [channelOutput],
    storeState: true,
    stateVariables: stateVars,
  };
}

export function buildSettlementTx(
  channel: OmniaChannel,
  state: SignedChannelState,
  partyAddresses: Record<string, string>,
  opts?: { floatingInput?: boolean; programStateVariables?: StateValue[] },
): OmniaTxDraft {
  const stateVars = channelStateVarsV2(channel, true, state.sequence, state.balances, state.pendingHTLCs, opts?.programStateVariables);

  const rawTotal = toRawMinima(channel.totalValue, channel.tokenScale ?? 0);
  if (!channel.fundingAddress) {
    throw new Error(`channel.fundingAddress is required but not set on channel ${channel.channelId}`);
  }
  const scriptAddress = channel.fundingAddress;

  const input = {
    coinId: opts?.floatingInput ? COINID_ELTOO : channel.latestCoinId ?? channel.fundingCoinId,
    address: scriptAddress,
    amount: rawTotal,
    tokenId: channel.tokenId,
    scriptHex: channel.fundingScript,
  };

  const outputs: TxOutputDraft[] = [];

  // A settlement must distribute exactly the channel participant set. A missing
  // key previously produced no output (funds burned); an extra key was ignored.
  const partyIds = new Set(channel.parties.map(p => p.partyId));
  const balanceKeys = Object.keys(state.balances);
  if (balanceKeys.length !== partyIds.size || balanceKeys.some(k => !partyIds.has(k))) {
    throw new Error('Settlement balances must match the channel participant set exactly');
  }
  for (const [partyId, balance] of Object.entries(state.balances)) {
    if (balance < 0n) throw new Error(`Negative balance for party ${partyId}: ${balance}`);
  }

  for (const party of channel.parties) {
    const scaledBalance = state.balances[party.partyId];
    const rawBalance = toRawMinima(scaledBalance, channel.tokenScale ?? 0);
    const addr = partyAddresses[party.partyId];
    if (!addr) throw new Error(`Missing settlement address for party ${party.partyId}`);
    if (rawBalance > 0n) {
      outputs.push({
        address: addr,
        amount: rawBalance,
        tokenId: channel.tokenId,
        storeState: false,
        stateVariables: [],
      });
    }
  }

  for (const htlc of state.pendingHTLCs) {
    if (htlc.status === 'pending') {
      const rawHtlcAmount = toRawMinima(htlc.amount, channel.tokenScale ?? 0);
      outputs.push({
        address: htlc.htlcAddress,
        amount: rawHtlcAmount,
        tokenId: channel.tokenId,
        storeState: false,
        stateVariables: [],
      });
    }
  }

  return {
    type: 'settlement',
    inputs: [input],
    outputs,
    storeState: true,
    stateVariables: stateVars,
  };
}

function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? `__bigint__${value.toString()}` : value;
}

function bigintReviver(_key: string, value: unknown): unknown {
  if (typeof value === 'string' && value.startsWith('__bigint__')) {
    return BigInt(value.slice(10));
  }
  return value;
}

export function serializeTxDraft(draft: OmniaTxDraft): string {
  return serializeDraft(draft);
}

export function deserializeTxDraft(hex: string): OmniaTxDraft {
  return deserializeDraft(hex) as OmniaTxDraft;
}

export function computeTxDraftDigest(draft: OmniaTxDraft): Uint8Array {
  return computeDraftJsonDigest(draft);
}

/** Legacy/test-only JSON draft digest. Production signatures must use computeOmniaTxDigest(). */
export const computeLegacyTxDraftDigest = computeTxDraftDigest;

/**
 * Canonical state commitment — the 32-byte digest that is WOTS-signed and
 * WOTS-verified for every channel update.
 *
 * Covers the FULL off-chain state: sequence number, per-party balance split,
 * and all pending HTLCs. This ensures signatures are cryptographically bound
 * to balances and HTLC content and cannot be repurposed for a tampered state.
 *
 * NOTE: `buildUpdateTx` intentionally encodes only the UTXO total on-chain
 * (eltoo design). The per-party split is off-chain. Without this commitment,
 * a signer could sign a state and an adversary could swap the balances while
 * keeping the WOTS signature valid — breaking the dispute trust model.
 *
 * Sorted lexicographically by key to ensure determinism regardless of the
 * order in which balance/HTLC entries appear in the caller's object.
 */
export function computeStateCommitment(
  sequence: number,
  balances: Record<string, bigint>,
  pendingHTLCs: HTLCRecord[],
): Uint8Array {
  const canonical = {
    sequence,
    balances: Object.fromEntries(
      Object.entries(balances)
        .sort(([a], [b]) => compareCodeUnits(a, b))
        .map(([k, v]) => [k, v.toString()]),
    ),
    htlcs: pendingHTLCs
      .filter(h => h.status === 'pending')
      .map(h => ({
        htlcId: h.htlcId,
        amount: h.amount.toString(),
        hashlock: h.hashlock,
        timeoutBlock: h.timeoutBlock.toString(),
        direction: h.direction,
      }))
      .sort((a, b) => compareCodeUnits(a.htlcId, b.htlcId)),
  };
  return sha3_256(new TextEncoder().encode('totem.omnia.state.v1' + canonicalJsonStrict(canonical)));
}

/**
 * Convert an `OmniaTxDraft` to `@totemsdk/tx-builder`'s `EnhancedBuildParams`.
 *
 * This is the bridge between the Omnia state-machine draft format and the
 * canonical Minima TX representation used by the tx-builder. Amounts are
 * converted from `bigint` to decimal string as required by `EnhancedCoinInput`
 * and `EnhancedCoinOutput`.
 *
 * To produce real Minima binary TX bytes, pass the returned `EnhancedBuildParams`
 * to `@totemsdk/core`'s `serializeTransaction()`, then use `buildTxPoWPayload()`
 * to wrap the result in a TxPoW body for mining and broadcast.
 */
export function toEnhancedBuildParams(draft: OmniaTxDraft): EnhancedBuildParams {
  const stateValues = (values: StateValue[]) => values.map(sv => ({
    port: sv.port,
    value: sv.value,
    type: sv.type,
    ...(sv.scale !== undefined ? { scale: sv.scale } : {}),
  }));
  const inputs: TxBuilderInput[] = draft.inputs.map(inp => ({
    coinId: inp.coinId,
    address: inp.address,
    // tx-builder/core take decimal MINIMA text; drafts hold atoms.
    amount: atomsToAmount(inp.amount),
    tokenId: inp.tokenId,
    // R2-WIT-9: the spending script belongs in the descriptor — its hash *is*
    // the input address. `coinProofHex` is serialized CoinProof bytes for the
    // witness; putting the script there made every consumer treat script bytes
    // as a proof. The input's own state (not the draft's output state) is what
    // the coin carries.
    scriptDescriptor: {
      address: inp.address,
      scriptType: 'custom',
      script: inp.scriptHex,
      ...(inp.storeState !== undefined ? { storeState: inp.storeState } : {}),
      ...(inp.stateVariables?.length ? { stateVariables: stateValues(inp.stateVariables) } : {}),
    },
  }));

  const outputs: TxBuilderOutput[] = draft.outputs.map(out => ({
    address: out.address,
    amount: atomsToAmount(out.amount),
    tokenId: out.tokenId,
    storeState: out.storeState,
    state: out.storeState ? stateValues(draft.stateVariables) : undefined,
  }));

  return {
    inputs,
    outputs,
    transactionState: stateValues(draft.stateVariables),
  };
}

/**
 * Convert an `OmniaTxDraft` to canonical Minima binary TX bytes using
 * `@totemsdk/core`'s `serializeTransaction`.
 *
 * This replaces JSON-encoded draft bytes in the TxPoW mining/broadcast path,
 * ensuring settlement transactions are byte-exact Minima protocol messages
 * rather than an internal representation.
 *
 * Call site pattern:
 * ```
 * const txBytes   = omniaDraftToMinimaBytes(draft);
 * const txBody    = serializeTxBody(txBytes, witnessBytes);
 * const mined     = await mineTxPoW(txBody, difficulty);
 * const fullTxPoW = concatBytes(mined.minedHeaderBytes, new Uint8Array([0x01]), txBody);
 * await chainProvider.broadcastTxPoW(Buffer.from(fullTxPoW).toString('hex'));
 * ```
 */
export function omniaDraftToMinimaBytes(draft: OmniaTxDraft): Uint8Array {
  return draftToMinimaBytes(draft);
}

export function minimaOutputCoinIdsForDraft(draft: OmniaTxDraft): string[] {
  return draftOutputCoinIds(draft);
}

export function omniaDraftToCanonicalMinimaBytes(draft: OmniaTxDraft): Uint8Array {
  return draftToCanonicalMinimaBytes(draft);
}

export function computeOmniaTxDigest(draft: OmniaTxDraft): Uint8Array {
  return computeDraftDigest(draft);
}

/**
 * Wrap pre-serialized Minima TX + witness bytes in a `@totemsdk/txpow` body
 * ready for PoW mining and chain broadcast.
 *
 * Architecture:
 * ```
 * OmniaTxDraft
 *   → toEnhancedBuildParams()          (@totemsdk/tx-builder types)
 *   → @totemsdk/core serializeTransaction()  (Minima binary TX bytes)
 *   → buildTxPoWPayload(txBytes, witnessBytes) → serializeTxBody()
 *   → mineTxPoW() / broadcastTxPoW()
 * ```
 *
 * @param txBytes      - Pre-serialized Minima Transaction bytes from `@totemsdk/core`.
 * @param witnessBytes - Pre-serialized Minima Witness bytes (WOTS signatures).
 * @returns TxPoW body bytes ready for PoW mining.
 */
export function buildTxPoWPayload(txBytes: Uint8Array, witnessBytes: Uint8Array): Uint8Array {
  return serializeTxBody(txBytes, witnessBytes);
}
