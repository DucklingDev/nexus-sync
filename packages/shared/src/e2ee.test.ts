import { describe, expect, it } from "vitest";
import { decryptBlob, deriveVaultKey, encryptBlob, isEncryptedBlob } from "./e2ee.js";

describe("@nexus/shared E2EE (AES-256-GCM)", () => {
  it("encrypts and decrypts binary notes round-trip and rejects wrong key or tampering", async () => {
    const key = await deriveVaultKey("my-strong-passphrase", "Nexus");
    const wrongKey = await deriveVaultKey("wrong-passphrase", "Nexus");
    const plaintext = new TextEncoder().encode("机密交易复盘：NQ 21500 多单");

    const encrypted = await encryptBlob(key, plaintext);
    expect(isEncryptedBlob(encrypted)).toBe(true);

    // Ciphertext must not contain plaintext
    expect(new TextDecoder().decode(encrypted)).not.toContain("21500");

    // Round-trip decrypt
    const decrypted = await decryptBlob(key, encrypted);
    expect(new TextDecoder().decode(decrypted)).toBe("机密交易复盘：NQ 21500 多单");

    // Wrong key fails
    await expect(decryptBlob(wrongKey, encrypted)).rejects.toThrow();

    // Tampered ciphertext fails GCM authentication
    const tampered = new Uint8Array(encrypted.slice(0));
    const lastIdx = tampered.length - 1;
    tampered[lastIdx] = (tampered[lastIdx] ?? 0) ^ 0xff;
    await expect(decryptBlob(key, tampered)).rejects.toThrow();
  });
});
