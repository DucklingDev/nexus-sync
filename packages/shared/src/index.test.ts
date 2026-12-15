import { describe, expect, it } from "vitest";
import { computeBackoffMs, normalizeVaultPath, sha256Hex } from "./index.js";

describe("@nexus/shared", () => {
  it("normalizes cross-platform vault paths", () => {
    expect(normalizeVaultPath("notes\\daily//2026-12-16.md")).toBe("notes/daily/2026-12-16.md");
    expect(normalizeVaultPath("/./inbox/test.md/")).toBe("inbox/test.md");
    expect(() => normalizeVaultPath("../secrets.txt")).toThrow("Invalid vault path traversal");
  });

  it("computes SHA-256 hex digest using Web Crypto", async () => {
    const bytes = new TextEncoder().encode("abc");
    const digest = await sha256Hex(bytes);
    expect(digest).toHaveLength(64);
    expect(digest).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("caps reconnect backoff", () => {
    const delay = computeBackoffMs(10, 1000, 30_000);
    expect(delay).toBeLessThanOrEqual(30_000);
    expect(delay).toBeGreaterThanOrEqual(1000);
  });
});
