import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPluginSigningPayload, sha256Hex, verifyEd25519Hex } from "@nexus/shared";
import { describe, expect, it } from "vitest";
import { buildSignedPublishPayload, generatePublisherKeyPair } from "./publisher.js";

describe("@nexus/cli publisher (V0.5)", () => {
  it("generates Ed25519 keys and produces a publish payload verifiable by Web Crypto", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nexus-cli-test-"));
    try {
      const mainBytes = Buffer.from("console.log('hello nexus-trading');");
      const manifestBytes = Buffer.from(
        JSON.stringify({ id: "nexus-trading", name: "Nexus Trading", version: "0.3.0" })
      );
      writeFileSync(join(dir, "main.js"), mainBytes);
      writeFileSync(join(dir, "manifest.json"), manifestBytes);

      const kp = generatePublisherKeyPair();
      const payload = buildSignedPublishPayload(dir, kp, "stable");

      expect(payload.pluginId).toBe("nexus-trading");
      expect(payload.version).toBe("0.3.0");
      expect(payload.publicKeyEd25519).toBe(kp.publicKeyHex);

      // Verify using the exact same Web Crypto verifier that Obsidian clients use!
      const canonical = buildPluginSigningPayload({
        pluginId: payload.pluginId,
        version: payload.version,
        channel: payload.channel,
        mainJsSha256: await sha256Hex(mainBytes),
        manifestSha256: await sha256Hex(manifestBytes)
      });
      const valid = await verifyEd25519Hex(
        payload.publicKeyEd25519,
        payload.signatureEd25519,
        canonical
      );
      expect(valid).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
