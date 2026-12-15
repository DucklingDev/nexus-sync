import { describe, expect, it } from "vitest";
import { buildPluginSigningPayload, bytesToHex, compareSemver, verifyEd25519Hex } from "./crypto.js";

describe("@nexus/shared crypto & semver", () => {
  it("compares SemVer versions accurately", () => {
    expect(compareSemver("0.1.0", "0.2.0")).toBe(-1);
    expect(compareSemver("1.10.0", "1.2.9")).toBe(1);
    expect(compareSemver("v1.0.0", "1.0.0")).toBe(0);
  });

  it("verifies valid and rejects tampered Ed25519 plugin signatures via Web Crypto", async () => {
    const keyPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify"
    ])) as CryptoKeyPair;

    const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
    const pubHex = bytesToHex(rawPub);

    const payload = buildPluginSigningPayload({
      pluginId: "nexus-trading",
      version: "0.3.0",
      channel: "stable",
      mainJsSha256: "a".repeat(64),
      manifestSha256: "b".repeat(64),
      stylesCssSha256: "c".repeat(64)
    });

    const sigBuf = await crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, new Uint8Array(payload));
    const sigHex = bytesToHex(new Uint8Array(sigBuf));

    expect(await verifyEd25519Hex(pubHex, sigHex, payload)).toBe(true);

    const tampered = buildPluginSigningPayload({
      pluginId: "nexus-trading",
      version: "0.3.0",
      channel: "stable",
      mainJsSha256: "d".repeat(64),
      manifestSha256: "b".repeat(64),
      stylesCssSha256: "c".repeat(64)
    });
    expect(await verifyEd25519Hex(pubHex, sigHex, tampered)).toBe(false);
  });
});
