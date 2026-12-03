/**
 * Vault key derivation for the encrypted seed/mnemonic.
 *
 * Version 0 is the legacy format: a single hard-coded salt
 * (`Totem.salt.v1`) and 200k PBKDF2-SHA256 iterations. Every wallet that
 * existed before 1.0.33 uses it.
 *
 * Version 1 uses a random 16-byte salt per wallet and a higher iteration
 * count. The salt and iteration count are stored next to the ciphertext as
 * `vaultKdf`; the legacy default is assumed when that key is absent, so
 * existing wallets keep unlocking and are migrated on first unlock.
 */

export interface VaultKdf {
  /** 0 = legacy static salt, 1 = per-wallet random salt. */
  version: number;
  /** Hex-encoded salt for v1+; the literal seed string for v0. */
  salt: string;
  iterations: number;
  hash: 'SHA-256';
}

export interface EncryptedPayload {
  iv: string;
  ct: string;
}

export const VAULT_KDF_VERSION = 1;
export const VAULT_KDF_ITERATIONS = 600_000;
export const VAULT_KDF_SALT_BYTES = 16;

export const LEGACY_VAULT_KDF: VaultKdf = Object.freeze({
  version: 0,
  salt: 'Totem.salt.v1',
  iterations: 200_000,
  hash: 'SHA-256',
});

const SALT_HEX_LENGTH = VAULT_KDF_SALT_BYTES * 2;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function createVaultKdf(
  random: Uint8Array = crypto.getRandomValues(new Uint8Array(VAULT_KDF_SALT_BYTES)),
): VaultKdf {
  if (random.length < VAULT_KDF_SALT_BYTES) {
    throw new Error(`Vault salt must be at least ${VAULT_KDF_SALT_BYTES} bytes`);
  }
  return {
    version: VAULT_KDF_VERSION,
    salt: toHex(random.slice(0, VAULT_KDF_SALT_BYTES)),
    iterations: VAULT_KDF_ITERATIONS,
    hash: 'SHA-256',
  };
}

export function isCurrentVaultKdf(value: Partial<VaultKdf> | null | undefined): boolean {
  return (
    !!value &&
    value.version === VAULT_KDF_VERSION &&
    typeof value.salt === 'string' &&
    value.salt.length === SALT_HEX_LENGTH &&
    /^[0-9a-fA-F]+$/.test(value.salt) &&
    typeof value.iterations === 'number' &&
    Number.isFinite(value.iterations) &&
    value.iterations >= VAULT_KDF_ITERATIONS &&
    value.hash === 'SHA-256'
  );
}

/**
 * Read the KDF metadata from storage. Missing or malformed metadata means a
 * legacy vault, never a hard failure: locking users out of an existing wallet
 * because a field is absent would be worse than using the old KDF.
 */
export function vaultKdfFromStorage(value: unknown): VaultKdf {
  if (!value || typeof value !== 'object') return LEGACY_VAULT_KDF;
  const candidate = value as Partial<VaultKdf>;
  if (
    typeof candidate.version === 'number' &&
    candidate.version >= VAULT_KDF_VERSION &&
    typeof candidate.salt === 'string' &&
    candidate.salt.length === SALT_HEX_LENGTH &&
    /^[0-9a-fA-F]+$/.test(candidate.salt) &&
    typeof candidate.iterations === 'number' &&
    Number.isFinite(candidate.iterations) &&
    candidate.iterations > 0 &&
    candidate.hash === 'SHA-256'
  ) {
    return {
      version: candidate.version,
      salt: candidate.salt,
      iterations: candidate.iterations,
      hash: 'SHA-256',
    };
  }
  return LEGACY_VAULT_KDF;
}

export function vaultKdfSalt(kdf: VaultKdf): Uint8Array {
  return kdf.version >= VAULT_KDF_VERSION
    ? fromHex(kdf.salt)
    : new TextEncoder().encode(kdf.salt);
}

async function deriveBaseKey(password: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey', 'deriveBits'],
  );
}

export async function deriveVaultKey(password: string, kdf: VaultKdf): Promise<CryptoKey> {
  const baseKey = await deriveBaseKey(password);
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: vaultKdfSalt(kdf) as BufferSource,
      iterations: kdf.iterations,
      hash: kdf.hash,
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function deriveVaultKeyBits(password: string, kdf: VaultKdf): Promise<Uint8Array> {
  const baseKey = await deriveBaseKey(password);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: vaultKdfSalt(kdf) as BufferSource,
      iterations: kdf.iterations,
      hash: kdf.hash,
    },
    baseKey,
    256,
  );
  return new Uint8Array(bits);
}

export async function encryptVaultBytes(
  plaintext: Uint8Array,
  password: string,
  kdf: VaultKdf,
): Promise<EncryptedPayload> {
  const key = await deriveVaultKey(password, kdf);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    plaintext as BufferSource,
  );
  return { iv: toHex(iv), ct: toHex(new Uint8Array(ciphertext)) };
}

export async function decryptVaultBytes(
  payload: EncryptedPayload,
  password: string,
  kdf: VaultKdf,
): Promise<Uint8Array | null> {
  try {
    const key = await deriveVaultKey(password, kdf);
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromHex(payload.iv) as BufferSource },
      key,
      fromHex(payload.ct) as BufferSource,
    );
    return new Uint8Array(plaintext);
  } catch {
    return null;
  }
}

export async function encryptVaultText(
  plaintext: string,
  password: string,
  kdf: VaultKdf,
): Promise<EncryptedPayload> {
  return encryptVaultBytes(new TextEncoder().encode(plaintext), password, kdf);
}

export async function decryptVaultText(
  payload: EncryptedPayload,
  password: string,
  kdf: VaultKdf,
): Promise<string | null> {
  const bytes = await decryptVaultBytes(payload, password, kdf);
  return bytes ? new TextDecoder().decode(bytes) : null;
}
