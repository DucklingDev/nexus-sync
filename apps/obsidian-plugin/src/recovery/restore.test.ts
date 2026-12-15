import { describe, expect, it } from "vitest";
import { DEFAULT_ENV_SYNC_CONFIG, EnvSyncMapper } from "../config/env-sync.js";
import { PluginDistributionManager } from "../plugins/manager.js";
import { MemorySyncStateStore } from "../storage/sync-state-store.js";
import { type CrossPlatformAdapter, VaultFileSystem } from "../storage/vault-fs.js";
import { SyncEngine } from "../sync/engine.js";
import type { RegistryTransport, SyncTransport } from "../transport/http-client.js";
import { sha256Hex } from "@nexus/shared";
import { FullVaultRecovery } from "./restore.js";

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

describe("FullVaultRecovery (V0.4)", () => {
  it("restores notes, global CSS snippets, and platform-specific hotkeys while ignoring other platforms", async () => {
    const noteBuf = enc("# Welcome to Nexus");
    const cssBuf = enc("body { --font-text-size: 16px; }");
    const macHotkeysBuf = enc('{"editor:save-file":[{"modifiers":["Mod"],"key":"s"}]}');
    const winHotkeysBuf = enc('{"editor:save-file":[{"modifiers":["Ctrl"],"key":"s"}]}');

    const blobs = new Map<string, ArrayBuffer>([
      [await sha256Hex(noteBuf), noteBuf],
      [await sha256Hex(cssBuf), cssBuf],
      [await sha256Hex(macHotkeysBuf), macHotkeysBuf],
      [await sha256Hex(winHotkeysBuf), winHotkeysBuf]
    ]);

    const transport: SyncTransport = {
      putBlob: async () => {},
      getBlob: async (_v, sha) => blobs.get(sha)!,
      pushFile: async () => { throw new Error("not used"); },
      listChanges: async (vaultId, since) => {
        if (since > 0) return { vaultId, latestSeq: 4, changes: [] };
        return {
          vaultId,
          latestSeq: 4,
          changes: [
            { seq: 1, vaultId, fileId: "f1", action: "upsert", path: "README.md", version: 1, sha256: await sha256Hex(noteBuf), size: noteBuf.byteLength, mtime: 1, deleted: false, deviceId: "seed", createdAt: "" },
            { seq: 2, vaultId, fileId: "f2", action: "upsert", path: "__env/global/snippets/custom.css", version: 1, sha256: await sha256Hex(cssBuf), size: cssBuf.byteLength, mtime: 1, deleted: false, deviceId: "seed", createdAt: "" },
            { seq: 3, vaultId, fileId: "f3", action: "upsert", path: "__env/platform/macos/hotkeys.json", version: 1, sha256: await sha256Hex(macHotkeysBuf), size: macHotkeysBuf.byteLength, mtime: 1, deleted: false, deviceId: "seed", createdAt: "" },
            { seq: 4, vaultId, fileId: "f4", action: "upsert", path: "__env/platform/windows/hotkeys.json", version: 1, sha256: await sha256Hex(winHotkeysBuf), size: winHotkeysBuf.byteLength, mtime: 1, deleted: false, deviceId: "seed", createdAt: "" }
          ]
        };
      }
    };

    const registryTransport: RegistryTransport = {
      getDesiredPlugins: async () => ({ platform: "macos", plugins: [] }),
      getRegistryBlob: async () => new ArrayBuffer(0)
    };

    const vaultFs = new VaultFileSystem(new InMemoryAdapter());
    const store = new MemorySyncStateStore();
    const envMapper = new EnvSyncMapper("macos", () => DEFAULT_ENV_SYNC_CONFIG);

    const syncEngine = new SyncEngine({
      vaultId: "Nexus",
      deviceId: "fresh-mac",
      deviceName: "New Mac",
      vaultFs,
      store,
      transport,
      envMapper
    });

    const pluginManager = new PluginDistributionManager({
      platform: "macos",
      vaultFs,
      transport: registryTransport,
      host: { reloadAndEnable: async () => {}, disableAndUnload: async () => {} },
      getTrustedPublicKey: () => ""
    });

    const recovery = new FullVaultRecovery("Nexus", store, syncEngine, pluginManager);
    const report = await recovery.restoreCompleteEnvironment();

    expect(report.filesPulled).toBe(4);
    expect(dec(await vaultFs.readBinary("README.md"))).toBe("# Welcome to Nexus");
    expect(dec(await vaultFs.readBinary(".obsidian/snippets/custom.css"))).toBe("body { --font-text-size: 16px; }");
    // macOS hotkeys restored, Windows hotkeys ignored!
    expect(dec(await vaultFs.readBinary(".obsidian/hotkeys.json"))).toContain("Mod");
  });
});
