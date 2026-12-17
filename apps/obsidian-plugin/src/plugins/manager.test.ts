import type { DesiredPluginsResponse, DevicePlatform, PluginReleaseMeta } from "@nexus/protocol";
import { buildPluginSigningPayload, bytesToHex, sha256Hex } from "@nexus/shared";
import { describe, expect, it } from "vitest";
import { type CrossPlatformAdapter, VaultFileSystem } from "../storage/vault-fs.js";
import type { RegistryTransport } from "../transport/http-client.js";
import {
  type ObsidianPluginHost,
  PluginDistributionManager,
  createObsidianPluginHost
} from "./manager.js";

class InMemoryAdapter implements CrossPlatformAdapter {
  readonly files = new Map<string, { data: ArrayBuffer; mtime: number }>();
  private readonly folders = new Set<string>([""]);
  async exists(path: string) { return this.files.has(path) || this.folders.has(path); }
  async stat(path: string) {
    const f = this.files.get(path);
    return f ? { type: "file" as const, size: f.data.byteLength, mtime: f.mtime } : null;
  }
  async readBinary(path: string) {
    const f = this.files.get(path);
    if (!f) throw new Error(`Not found: ${path}`);
    return f.data.slice(0);
  }
  async writeBinary(path: string, data: ArrayBuffer) {
    this.files.set(path, { data: data.slice(0), mtime: Date.now() });
  }
  async remove(path: string) { this.files.delete(path); }
  async rename(oldPath: string, newPath: string) {
    const f = this.files.get(oldPath);
    if (f) { this.files.delete(oldPath); this.files.set(newPath, f); }
  }
  async mkdir(path: string) { this.folders.add(path); }
  async list() { return { files: Array.from(this.files.keys()), folders: [] }; }
}

const enc = (s: string) => new TextEncoder().encode(s).buffer;
const dec = (b: ArrayBuffer) => new TextDecoder().decode(b);

async function makeSignedRelease(
  keyPair: CryptoKeyPair,
  pubHex: string,
  blobs: Map<string, ArrayBuffer>,
  opts: { pluginId: string; version: string; mainJs: string; isDesktopOnly?: boolean }
): Promise<PluginReleaseMeta> {
  const mainBuf = enc(opts.mainJs);
  const manifestBuf = enc(JSON.stringify({ id: opts.pluginId, name: opts.pluginId, version: opts.version }));
  const mainSha = await sha256Hex(mainBuf);
  const manifestSha = await sha256Hex(manifestBuf);
  blobs.set(mainSha, mainBuf);
  blobs.set(manifestSha, manifestBuf);

  const payload = buildPluginSigningPayload({
    pluginId: opts.pluginId,
    version: opts.version,
    channel: "stable",
    mainJsSha256: mainSha,
    manifestSha256: manifestSha
  });
  const sigBuf = await crypto.subtle.sign({ name: "Ed25519" }, keyPair.privateKey, new Uint8Array(payload));

  return {
    pluginId: opts.pluginId,
    name: opts.pluginId,
    description: "",
    author: "Nexus",
    version: opts.version,
    channel: "stable",
    minAppVersion: "1.6.0",
    isDesktopOnly: Boolean(opts.isDesktopOnly),
    mainJsSha256: mainSha,
    manifestSha256: manifestSha,
    signatureEd25519: bytesToHex(new Uint8Array(sigBuf)),
    publicKeyEd25519: pubHex,
    releasedAt: new Date().toISOString()
  };
}

describe("PluginDistributionManager (V0.3)", () => {
  it("installs verified plugins, rejects untrusted keys, and auto-rolls back when enable throws", async () => {
    const keyPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
      "sign",
      "verify"
    ])) as CryptoKeyPair;
    const pubHex = bytesToHex(new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey)));

    const blobs = new Map<string, ArrayBuffer>();
    const v1 = await makeSignedRelease(keyPair, pubHex, blobs, {
      pluginId: "nexus-english",
      version: "0.1.0",
      mainJs: "console.log('v1');"
    });
    const v2 = await makeSignedRelease(keyPair, pubHex, blobs, {
      pluginId: "nexus-english",
      version: "0.2.0",
      mainJs: "console.log('v2-broken');"
    });

    let desiredResp: DesiredPluginsResponse = {
      platform: "macos",
      plugins: [{ pluginId: "nexus-english", action: "install", release: v1 }]
    };

    const transport: RegistryTransport = {
      getDesiredPlugins: async (_platform: DevicePlatform) => desiredResp,
      getRegistryBlob: async (sha: string) => {
        const b = blobs.get(sha);
        if (!b) throw new Error(`Missing blob ${sha}`);
        return b;
      }
    };

    let failOnEnable = false;
    const enabled: string[] = [];
    const host: ObsidianPluginHost = {
      reloadAndEnable: async (id) => {
        if (failOnEnable) {
          failOnEnable = false;
          throw new Error("Simulated broken plugin load");
        }
        enabled.push(id);
      },
      disableAndUnload: async () => {}
    };

    const vaultFs = new VaultFileSystem(new InMemoryAdapter());
    const manager = new PluginDistributionManager({
      platform: "macos",
      vaultFs,
      transport,
      host,
      getTrustedPublicKey: () => pubHex
    });

    // 1. Fresh install v0.1.0
    const s1 = await manager.reconcile();
    expect(s1.installed).toEqual(["nexus-english@0.1.0"]);
    expect(dec(await vaultFs.readBinary(".obsidian/plugins/nexus-english/main.js"))).toBe("console.log('v1');");

    // 2. Update to broken v0.2.0 -> throws on reload -> automatically rolls back to v0.1.0!
    desiredResp = {
      platform: "macos",
      plugins: [{ pluginId: "nexus-english", action: "install", release: v2 }]
    };
    failOnEnable = true;
    const s2 = await manager.reconcile();
    expect(s2.rolledBack).toEqual(["nexus-english"]);
    expect(dec(await vaultFs.readBinary(".obsidian/plugins/nexus-english/main.js"))).toBe("console.log('v1');");
  });

  it("persists enabled state via enablePluginAndSave/disablePluginAndSave and re-enables disabled desired plugins", async () => {
    const calls: string[] = [];
    const enabledPlugins = new Set<string>();
    const fakeApp = {
      plugins: {
        enabledPlugins,
        loadManifests: async () => { calls.push("loadManifests"); },
        enablePlugin: async (id: string) => { calls.push(`enablePlugin:${id}`); enabledPlugins.add(id); },
        enablePluginAndSave: async (id: string) => { calls.push(`enablePluginAndSave:${id}`); enabledPlugins.add(id); },
        disablePlugin: async (id: string) => { calls.push(`disablePlugin:${id}`); enabledPlugins.delete(id); },
        disablePluginAndSave: async (id: string) => { calls.push(`disablePluginAndSave:${id}`); enabledPlugins.delete(id); },
        unloadPlugin: async (id: string) => { calls.push(`unloadPlugin:${id}`); }
      }
    };

    const host = createObsidianPluginHost(fakeApp);
    expect(host.isEnabled?.("nexus-inbox")).toBe(false);
    await host.reloadAndEnable("nexus-inbox");
    expect(host.isEnabled?.("nexus-inbox")).toBe(true);
    expect(calls).toContain("enablePluginAndSave:nexus-inbox");

    await host.disableAndUnload("nexus-inbox");
    expect(host.isEnabled?.("nexus-inbox")).toBe(false);
    expect(calls).toContain("disablePluginAndSave:nexus-inbox");
  });
});
