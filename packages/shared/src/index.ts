export * from "./crypto.js";
export * from "./e2ee.js";
export * from "./merge.js";

/**
 * Cross-platform vault path normalization (always POSIX forward slashes, no leading slash).
 */
export function normalizeVaultPath(rawPath: string): string {
  const replaced = rawPath.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  const parts = replaced.split("/").filter((part) => part.length > 0 && part !== ".");
  for (const part of parts) {
    if (part === "..") {
      throw new Error(`Invalid vault path traversal: ${rawPath}`);
    }
  }
  return parts.join("/");
}

/**
 * Compute lowercase hex SHA-256 using Web Crypto API (works on Desktop & Mobile Obsidian).
 */
export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const bytes = new Uint8Array(data instanceof Uint8Array ? data : new Uint8Array(data));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.length; i++) {
    hex += view[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Exponential backoff with jitter for WebSocket reconnection.
 */
export function computeBackoffMs(attempt: number, baseMs = 1000, maxMs = 30_000): number {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt)));
  const jitter = Math.floor(Math.random() * Math.min(500, exp * 0.2));
  return Math.min(maxMs, exp + jitter);
}
