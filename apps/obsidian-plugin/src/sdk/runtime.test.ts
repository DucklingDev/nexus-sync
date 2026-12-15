import { describe, expect, it } from "vitest";
import { type CrossPlatformAdapter, VaultFileSystem } from "../storage/vault-fs.js";
import { createNexusRuntime } from "./runtime.js";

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
  async list(root: string) {
    const prefix = root ? `${root}/` : "";
    const files: string[] = [];
    const folders = new Set<string>();
    for (const p of this.files.keys()) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      if (!rest.includes("/")) files.push(p);
      else folders.add(prefix + rest.split("/")[0]!);
    }
    return { files, folders: Array.from(folders) };
  }
}

describe("Nexus SDK Runtime (V0.5)", () => {
  it("persists structured plugin data, emits storage events, and triggers sync hooks", async () => {
    const writtenPaths: string[] = [];
    const storageEvents: string[] = [];

    const sdk = createNexusRuntime({
      version: "0.5.0",
      platform: "macos",
      vaultFs: new VaultFileSystem(new InMemoryAdapter()),
      getDeviceId: () => "dev-mac",
      getDeviceName: () => "Mac mini M4",
      isAuthenticated: () => true,
      listDevices: async () => [],
      syncNow: async () => {},
      getConnectionState: () => "connected",
      onStorageWrite: async (p) => {
        writtenPaths.push(p);
      }
    });

    sdk.events.on<{ namespace: string; key: string }>("storage:changed", (e) => {
      storageEvents.push(`${e.namespace}/${e.key}`);
    });

    await sdk.storage.set("trading", "trade-001", {
      symbol: "NQ",
      direction: "long",
      entry: 21500,
      exit: 21530
    });
    await sdk.storage.set("english", "word-nexus", {
      word: "nexus",
      meaning: "连接、纽带",
      mastered: false
    });

    const trade = await sdk.storage.get<{ symbol: string; exit: number }>("trading", "trade-001");
    expect(trade?.symbol).toBe("NQ");
    expect(trade?.exit).toBe(21530);

    const tradingList = await sdk.storage.list("trading");
    expect(tradingList).toHaveLength(1);
    expect(writtenPaths).toEqual([
      ".obsidian/nexus-data/trading/trade-001.json",
      ".obsidian/nexus-data/english/word-nexus.json"
    ]);
    expect(storageEvents).toEqual(["trading/trade-001", "english/word-nexus"]);
  });
});
