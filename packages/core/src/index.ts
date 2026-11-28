/**
 * @module @totemsdk/core
 * Core cryptographic primitives, adapters, and utilities for Minima blockchain.
 *
 * Cryptographic primitives are backed by Rust/WASM (@totemsdk/core-wasm).
 * Legacy JS implementations are available at @totemsdk/core/legacy.
 */

// Version information for bundle duplication detection
export * from './version.js';

// Platform-agnostic Adapters (SDK Upgrade)
export * from './adapters/index.js';

// Lease Management (SDK Upgrade) - exclude conflicting WotsIndices
export {
  LeaseStore,
  WatermarkStore,
  LeaseMonitor,
  prepareLease,
  finalizeLease,
  flatIndexFromLanes,
  type StoredLease,
  type LeaseStatus,
  type LeaseStoreConfig,
  type LeaseWotsIndices,
  type WatermarkState,
  type SyncResult,
  type WatermarkStoreConfig,
  type LeaseExpiryEvent,
  type LeaseExpiryCallback,
  type LeaseMonitorConfig,
  type PrepareArgs,
  type PrepareResp,
} from './lease/index.js';

// Transaction Management (SDK Upgrade) - exclude conflicting WotsIndices
export {
  TransactionService,
  TransactionLifecycle,
  TransactionLifecycleError,
  WatermarkExhaustedError,
  TransactionReceiptStore,
  type TransactionServiceConfig,
  type WotsSigningDependencies,
  type TransactionLifecycleConfig,
  type WatermarkSyncFunction,
  type PrepareResult,
  type TransactionReceiptStoreConfig,
  type PrepareRequest,
  type PrepareResponse,
  type SignRequest,
  type SignResult,
  type HierarchicalWitnessBundle,
  type WitnessBundle,
  type FinalizeRequest,
  type FinalizeResponse,
  type TransactionMetadata,
  type TransactionReceipt,
  type TransactionError,
} from './tx/index.js';

// Canonical WotsIndices type (use from tx/types)
export type { WotsIndices } from './tx/index.js';

// ---------------------------------------------------------------------------
// Cryptographic primitives — backed by Rust/WASM (@totemsdk/core-wasm)
// ---------------------------------------------------------------------------

// Utilities
export { bytesToHex, hexToBytes, concatBytes } from './bytes.js';
import { bytesToHex } from './bytes.js';
import { parseMxAddress } from './wasm-sync.js';

// SHA3-256
export { sha3_256 } from './wasm-sync.js';

// WOTS Signatures
export {
  expandPrivateKey,
  hashChain,
  derivePKdigest,
  deriveFullPublicKey,
  wotsSign,
  wotsVerify,
  wotsVerifyDigest,
  wotsPkFromSig,
  wotsPublicKeyFromSeed,
  wotsKeypairFromSeed,
} from './wasm-sync.js';

// WOTS Params (from params.ts — constants, no crypto)
export * from './params.js';

// Java-Compatible Serialization
export {
  deriveChainSeedJava,
  derivePerAddressSeed,
  deriveRootPrivSeed,
  writeMiniNumber,
  writeMiniData,
  writeMiniString,
  init,
  initSync,
} from './wasm-sync.js';

// TreeKey/TreeKeyNode — WASM-backed
// createUnifiedChildTreeKey / createUnifiedRootTreeKey come from the TS
// implementation (returning a full TreeKey object with setUses/sign/getPublicKey)
// to match the object API that downstream consumers (server, root-identity)
// rely on. The WASM binding only returns the root public key bytes.
export {
  createUnifiedChildTreeKey,
  createUnifiedRootTreeKey,
  deriveUnifiedAddressPublicKey,
  verifyTreeSignature,
} from './treekey.js';

export {
  mmrRootFromPublicKeys,
  verifyMMRProof,
} from './wasm-sync.js';

// BIP39 Seed Phrase Handling
// The WASM binding (wasm-sync.ts) shares the canonical 2048-word BIP39 list
// and Minima-compatible uppercase canonicalization with the TS implementation
// (packages/core-wasm/src/bip39.rs -- regenerated from bip39.ts). We still
// route the public API through the TS implementation (bip39.ts): it is the
// canonical source of truth and avoids double-entering the list.
export {
  phraseToSeed,
  generateWordList,
  validatePhrase,
  cleanSeedPhrase,
} from './bip39.js';

// Address Derivation
export {
  makeMxAddress,
  parseMxAddress,
  wotsAddressFromKeypair,
} from './wasm-sync.js';

// Transaction Serialization & Digest
// Public names route through the TypeScript implementation. The WASM bindings
// remain available explicitly for parity tests and legacy callers that
// intentionally want the byte-level WASM surface.
export {
  serializeTransaction,
  precomputeTransactionCoinID,
  rollCoinId,
  minimaTransactionFromJson,
} from './transaction-json.js';
export {
  serializeTransaction as serializeTransactionWasm,
  precomputeTransactionCoinID as precomputeTransactionCoinIDWasm,
  computeTransactionDigest,
} from './wasm-sync.js';

// Transaction deserialization (byte-exact inverse of the TS serializer)
export { deserializeTransaction } from './transaction.js';

// Verification
export {
  timingSafeEqual,
  createChallenge,
  validateChallenge,
} from './wasm-sync.js';

// ---------------------------------------------------------------------------
// TypeScript-only modules (no crypto — keep as-is)
// ---------------------------------------------------------------------------

// Script helpers (for address derivation)
export { scriptFromWotsPk } from './script.js';

// Base32 Encoding (Minima-compatible) — re-export from WASM
export { makeMxAddress as encodeMx, parseMxAddress as decodeMx } from './wasm-sync.js';

/** Convert an Mx (radix-32) or hex Minima address to lowercase hex. */
export function mxToHex(address: string): string {
  const upper = address.startsWith('0x') || address.startsWith('0X') ? address.slice(2) : address;
  return upper.toUpperCase().startsWith('MX')
    ? bytesToHex(parseMxAddress(address))
    : upper.replace(/^0x/i, '');
}

// Merkle Mountain Range (original JS — types and helpers)
export * from './mmr.js';
export { confirmationDepth } from './confirmation.js';

// Script Types, Witness Serializer, Contract Helpers
export * from './scripts/index.js';
export { toNodeScript } from './scripts/canonical.js';

// Address Derivation (original)
export { scriptToAddress, addressToRoot } from './derive.js';

// BIP39 — re-export word list and legacy helpers from JS
export {
  WORD_LIST,
  convertStringToSeed,
  convertWordListToSeed,
  generateSeedPhrase,
} from './bip39.js';

// MiniNumber class (matches Java MiniNumber/BigDecimal semantics)
export { MiniNumber } from './MiniNumber.js';

// Amount units: decimal MINIMA text (node JSON) <-> atoms (integer base units)
export {
  MINIMA_DECIMALS,
  amountToAtoms,
  atomsToAmount,
  atomsToMiniNumber,
  unscaledToAmount,
  coinAmountAtoms,
} from './amount.js';

// Transaction types (from JS)
export {
  type MinimaTransaction,
  type MinimaCoin,
  type ParsedMiniNumber,
  type MinimaToken,
  type StateVariable,
  type RawStateVariable,
  type CoinProofData,
  type SpendableCoinInput,
  type TransactionBuildResult,
  parseDecimalToMiniNumber,
  serializeCoin,
  serializeTransaction as serializeTransactionObject,
  computeTokenId,
  serializeTokenDescriptor,
  createDefaultTransaction,
  buildMinimaCoin,
} from './transaction.js';

// High-level Verification API (convenience functions for integrators)
export {
  verifySignature,
  verifySignatureDetailed,
  verifyTreeSignatureDetailed,
  deriveAddressFromPublicKey,
  normalizeHex,
  type VerificationResult,
} from './verify.js';

// Deterministic address derivation (CAN-005)
export {
  deriveDeterministicAddress,
  deriveUnifiedAddress,
  deriveAddress,
  verifyDeterministicAddress,
  type AddressScheme,
  type DerivedAddress,
} from './address-derivation.js';

// Streamable primitives (low-level serialization building blocks)
export {
  writeMiniByte,
  writeMMREntryNumber,
  writeSignature,
  writeSignatureProof,
  concat,
  bigIntToByteArray,
  type Bytes,
} from './Streamable.js';

// Java-Compatible Serialization Helpers (non-crypto)
export {
  serializeMiniNumber,
  serializeMiniData,
  hashAllObjects,
  deriveChildTreeSeedJava,
  hashObject,
  serializeMiniNumberZERO,
  serializeMiniNumberONE,
  writeHashToStream,
  javaHashAllObjects,
  indexToMiniDataBytes,
  deriveUnifiedChildSeed,
  createMMREntryNumber,
  serializeMMREntryNumber,
  serializeMMRData,
  serializeMMREntry,
  type MMREntryNumber as JavaMMREntryNumber,
  type MMRData as JavaMMRData,
  type MMREntry as JavaMMREntry,
} from './javaStreamables.js';

// TreeKey/TreeKeyNode — JS types and helpers
export {
  TreeKey,
  TreeKeyNode,
  serializeTreeSignature,
  deserializeTreeSignature,
  getRootPublicKey,
  DEFAULT_KEYS_PER_LEVEL,
  DEFAULT_LEVELS,
  createUnifiedChildTreeKeyAsync,
  createPerAddressTreeKey,
  createPerAddressTreeKeyAsync,
  setTreeKeyLogger,
  disableTreeKeyLogger,
  type KeyGenProgress,
  type ProgressCallback,
  type SignatureProof,
  type TreeSignature,
} from './treekey.js';

// WOTS legacy types + helpers (declared in index.d.ts)
export type { WotsKeypair, WotsSignature } from './wots.js';
export {
  F,
  hex,
  fromHex,
  setWotsLogger,
  disableWotsLogger,
  u16be,
  u32be,
  assert32,
  h,
  prfChainSeed,
  toWinternitzDigits,
  baseWWithChecksum,
  wotsSignLegacy,
} from './wots.js';

// Canonical helpers (deterministic JSON + hashing)
export { toHex, canonicalJson, canonicalJsonStrict } from './canonical.js';
export { hashCanonical, hashCanonicalStrict } from './canonical-hash.js';

// Byte/string utilities
export { utf8ToBytes, bytesToUtf8 } from './utils.js';

// Constants
export const MINIMA_CONSTANTS = {
  WOTS_W: 8,
  WOTS_N: 32,
  MAX_SIGNATURES: 262144,
  SIGNATURE_LEVELS: 3,
  ADDRESS_PREFIX: 'Mx',
  NETWORK_ID: 1
} as const;
