import type { PushFileRequest, SyncChangesResponse } from "@nexus/protocol";
import { decryptBlob, deriveVaultKey, encryptBlob, isEncryptedBlob, sha256Hex } from "@nexus/shared";
import type { PushOutcome, SyncTransport } from "../transport/http-client";

/**
 * Transparent E2EE transport decorator:
 * When enabled with a vault passphrase, encrypts blobs with AES-256-GCM before upload
 * and decrypts NXE1 blobs after download. Server never sees plaintext note content.
 */
export class E2EESyncTransport implements SyncTransport {
  private cachedKey: { passphrase: string; vaultId: string; key: CryptoKey } | null = null;
  private readonly plainToCipherSha = new Map<string, string>();

  constructor(
    private readonly inner: SyncTransport,
    private readonly getPassphrase: () => string
  ) {}

  private async getKey(vaultId: string): Promise<CryptoKey | null> {
    const passphrase = this.getPassphrase().trim();
    if (!passphrase) return null;
    if (
      this.cachedKey &&
      this.cachedKey.passphrase === passphrase &&
      this.cachedKey.vaultId === vaultId
    ) {
      return this.cachedKey.key;
    }
    const key = await deriveVaultKey(passphrase, vaultId);
    this.cachedKey = { passphrase, vaultId, key };
    return key;
  }

  async putBlob(vaultId: string, plainSha256: string, data: ArrayBuffer): Promise<void> {
    const key = await this.getKey(vaultId);
    if (!key) {
      return this.inner.putBlob(vaultId, plainSha256, data);
    }
    const encrypted = await encryptBlob(key, data);
    const cipherSha = await sha256Hex(encrypted);
    this.plainToCipherSha.set(plainSha256, cipherSha);
    await this.inner.putBlob(vaultId, cipherSha, encrypted);
  }

  async getBlob(vaultId: string, sha256: string): Promise<ArrayBuffer> {
    const raw = await this.inner.getBlob(vaultId, sha256);
    const actualSha = await sha256Hex(raw);
    if (actualSha !== sha256.toLowerCase()) {
      throw new Error(`Blob integrity check failed for ${sha256}`);
    }
    const key = await this.getKey(vaultId);
    if (key && isEncryptedBlob(raw)) {
      return decryptBlob(key, raw);
    }
    return raw;
  }

  async pushFile(vaultId: string, payload: PushFileRequest): Promise<PushOutcome> {
    const key = await this.getKey(vaultId);
    if (!key || payload.deleted) {
      return this.inner.pushFile(vaultId, payload);
    }
    const cipherSha = this.plainToCipherSha.get(payload.sha256) ?? payload.sha256;
    return this.inner.pushFile(vaultId, {
      ...payload,
      sha256: cipherSha
    });
  }

  async listChanges(vaultId: string, sinceSeq: number): Promise<SyncChangesResponse> {
    return this.inner.listChanges(vaultId, sinceSeq);
  }
}
