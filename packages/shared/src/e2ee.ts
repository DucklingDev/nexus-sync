const MAGIC = new Uint8Array([0x4e, 0x58, 0x45, 0x31]); // "NXE1"
const IV_LENGTH = 12;
const PBKDF2_ITERATIONS = 100_000;

/**
 * Derive a 256-bit AES-GCM key from a user passphrase and vault-specific salt using Web Crypto API.
 * Works identically on Desktop & Mobile Obsidian (zero Node.js dependencies).
 */
export async function deriveVaultKey(passphrase: string, vaultSalt: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(passphrase),
    { name: "PBKDF2" },
    false,
    ["deriveKey"]
  );

  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: enc.encode(`nexus-e2ee-v1:${vaultSalt}`),
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256"
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

/**
 * Encrypt arbitrary binary data with AES-256-GCM.
 * Output format: [4-byte "NXE1" magic][12-byte random IV][ciphertext + 16-byte auth tag]
 */
export async function encryptBlob(key: CryptoKey, plaintext: ArrayBuffer | Uint8Array): Promise<ArrayBuffer> {
  const iv = new Uint8Array(IV_LENGTH);
  crypto.getRandomValues(iv);
  const input = new Uint8Array(plaintext instanceof Uint8Array ? plaintext : new Uint8Array(plaintext));

  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, input)
  );

  const out = new Uint8Array(MAGIC.length + IV_LENGTH + encrypted.length);
  out.set(MAGIC, 0);
  out.set(iv, MAGIC.length);
  out.set(encrypted, MAGIC.length + IV_LENGTH);
  return out.buffer;
}

export function isEncryptedBlob(data: ArrayBuffer | Uint8Array): boolean {
  const view = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (view.length < MAGIC.length + IV_LENGTH + 16) return false;
  for (let i = 0; i < MAGIC.length; i++) {
    if (view[i] !== MAGIC[i]) return false;
  }
  return true;
}

/**
 * Decrypt an NXE1 AES-256-GCM envelope. Throws if wrong key or tampered bytes.
 */
export async function decryptBlob(key: CryptoKey, envelope: ArrayBuffer | Uint8Array): Promise<ArrayBuffer> {
  const view = new Uint8Array(envelope instanceof Uint8Array ? envelope : new Uint8Array(envelope));
  if (!isEncryptedBlob(view)) {
    throw new Error("Invalid NXE1 encrypted blob header");
  }
  const iv = view.slice(MAGIC.length, MAGIC.length + IV_LENGTH);
  const ciphertext = view.slice(MAGIC.length + IV_LENGTH);

  return crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
}
