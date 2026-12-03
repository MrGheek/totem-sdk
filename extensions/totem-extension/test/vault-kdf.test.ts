import { webcrypto } from 'node:crypto';
import {
  LEGACY_VAULT_KDF,
  VAULT_KDF_ITERATIONS,
  createVaultKdf,
  decryptVaultBytes,
  decryptVaultText,
  deriveVaultKeyBits,
  encryptVaultBytes,
  encryptVaultText,
  isCurrentVaultKdf,
  vaultKdfFromStorage,
} from '../src/core/wallet/vaultKdf';

jest.setTimeout(30_000);

beforeAll(() => {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
});

const PASSWORD = 'correct horse battery staple';
const SEED = new Uint8Array(32).fill(7);
const MNEMONIC = 'abandon abandon abandon about';

function sameBytes(a: Uint8Array | null, b: Uint8Array): boolean {
  if (!a || a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

describe('vault KDF', () => {
  it('still decrypts ciphertext written with the legacy static salt', async () => {
    const payload = await encryptVaultBytes(SEED, PASSWORD, LEGACY_VAULT_KDF);
    const plaintext = await decryptVaultBytes(payload, PASSWORD, LEGACY_VAULT_KDF);

    expect(sameBytes(plaintext, SEED)).toBe(true);
  });

  it('round-trips the seed and mnemonic with a per-wallet salt', async () => {
    const kdf = createVaultKdf();

    expect(kdf.version).toBe(1);
    expect(kdf.iterations).toBe(VAULT_KDF_ITERATIONS);
    expect(kdf.salt).toHaveLength(32);
    expect(isCurrentVaultKdf(kdf)).toBe(true);

    const seedPayload = await encryptVaultBytes(SEED, PASSWORD, kdf);
    const mnemonicPayload = await encryptVaultText(MNEMONIC, PASSWORD, kdf);

    expect(sameBytes(await decryptVaultBytes(seedPayload, PASSWORD, kdf), SEED)).toBe(true);
    expect(await decryptVaultText(mnemonicPayload, PASSWORD, kdf)).toBe(MNEMONIC);
  });

  it('cannot decrypt a new-format payload with the legacy key', async () => {
    const payload = await encryptVaultBytes(SEED, PASSWORD, createVaultKdf());
    expect(await decryptVaultBytes(payload, PASSWORD, LEGACY_VAULT_KDF)).toBeNull();
  });

  it('migrates a legacy payload to a new salt without changing the plaintext', async () => {
    const legacySeed = await encryptVaultBytes(SEED, PASSWORD, LEGACY_VAULT_KDF);
    const legacyMnemonic = await encryptVaultText(MNEMONIC, PASSWORD, LEGACY_VAULT_KDF);

    const recoveredSeed = await decryptVaultBytes(legacySeed, PASSWORD, LEGACY_VAULT_KDF);
    const recoveredMnemonic = await decryptVaultText(legacyMnemonic, PASSWORD, LEGACY_VAULT_KDF);
    expect(sameBytes(recoveredSeed, SEED)).toBe(true);
    expect(recoveredMnemonic).toBe(MNEMONIC);

    const kdf = createVaultKdf();
    const migratedSeed = await encryptVaultBytes(recoveredSeed!, PASSWORD, kdf);
    const migratedMnemonic = await encryptVaultText(recoveredMnemonic!, PASSWORD, kdf);

    expect(sameBytes(await decryptVaultBytes(migratedSeed, PASSWORD, kdf), SEED)).toBe(true);
    expect(await decryptVaultText(migratedMnemonic, PASSWORD, kdf)).toBe(MNEMONIC);
  });

  it('produces a different salt and key for every vault', async () => {
    const a = createVaultKdf();
    const b = createVaultKdf();
    expect(a.salt).not.toBe(b.salt);

    const keyA = await deriveVaultKeyBits(PASSWORD, a);
    const keyB = await deriveVaultKeyBits(PASSWORD, b);
    expect(Buffer.from(keyA).equals(Buffer.from(keyB))).toBe(false);
  });

  it('falls back to the legacy KDF when metadata is missing or malformed', () => {
    expect(vaultKdfFromStorage(undefined)).toBe(LEGACY_VAULT_KDF);
    expect(vaultKdfFromStorage({})).toBe(LEGACY_VAULT_KDF);
    expect(vaultKdfFromStorage({ version: 1, salt: 'short', iterations: 600_000, hash: 'SHA-256' }))
      .toBe(LEGACY_VAULT_KDF);
    expect(vaultKdfFromStorage({ version: 1, salt: 'x'.repeat(32), iterations: 'many', hash: 'SHA-256' }))
      .toBe(LEGACY_VAULT_KDF);
  });

  it('rejects a current-format KDF that weakens the iteration count', () => {
    const kdf = createVaultKdf();
    expect(isCurrentVaultKdf({ ...kdf, iterations: 200_000 })).toBe(false);
  });
});
