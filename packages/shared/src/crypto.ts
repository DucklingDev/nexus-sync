/**
 * Canonical signing payload shared between Nexus CLI/Publisher, Go Server, and Obsidian Plugin.
 */
export interface PluginSignatureInput {
  pluginId: string;
  version: string;
  channel: string;
  mainJsSha256: string;
  manifestSha256: string;
  stylesCssSha256?: string;
}

export function buildPluginSigningPayload(input: PluginSignatureInput): Uint8Array {
  const canonical = [
    "nexus-plugin-v1",
    input.pluginId,
    input.version,
    input.channel,
    input.mainJsSha256,
    input.manifestSha256,
    input.stylesCssSha256 ?? ""
  ].join("\n");
  return new TextEncoder().encode(canonical);
}

/**
 * Verify a raw Ed25519 signature (hex-encoded 64 bytes) against a raw 32-byte Ed25519 public key (hex-encoded)
 * using Web Crypto API (supported on modern Electron/Chromium/WebKit & Node 20+).
 */
export async function verifyEd25519Hex(
  publicKeyHex: string,
  signatureHex: string,
  message: Uint8Array
): Promise<boolean> {
  const pubBytes = hexToBytes(publicKeyHex);
  const sigBytes = hexToBytes(signatureHex);
  if (pubBytes.length !== 32 || sigBytes.length !== 64) {
    return false;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(pubBytes),
    { name: "Ed25519" },
    false,
    ["verify"]
  );

  return crypto.subtle.verify(
    { name: "Ed25519" },
    key,
    new Uint8Array(sigBytes),
    new Uint8Array(message)
  );
}

/**
 * Compare two SemVer strings (e.g. "1.2.3" vs "1.10.0").
 * Returns -1 if a < b, 0 if a === b, 1 if a > b.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const parse = (v: string) =>
    v
      .replace(/^v/, "")
      .split("-")[0]!
      .split(".")
      .map((n) => parseInt(n, 10) || 0);

  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const na = pa[i] ?? 0;
    const nb = pb[i] ?? 0;
    if (na < nb) return -1;
    if (na > nb) return 1;
  }
  return 0;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/.test(clean)) {
    return new Uint8Array(0);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}
