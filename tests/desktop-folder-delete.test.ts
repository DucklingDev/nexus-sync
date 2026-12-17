import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SyncEngine, toFolderMarkerPath } from "../apps/obsidian-plugin/src/sync/engine";
import { MemorySyncStateStore } from "../apps/obsidian-plugin/src/storage/sync-state-store";
import { VaultFileSystem, type CrossPlatformAdapter } from "../apps/obsidian-plugin/src/storage/vault-fs";

describe("Obsidian desktop folder deletion on disk", () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), "nexus-rmdir-"));
    await fs.mkdir(join(root, "工作"));
  });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  function desktop(beforeRemoval?: () => Promise<void>) {
    const getFullPath = (path: string) => join(root, path);
    const reconcileInternalFile = vi.fn(async () => {});
    const adapter = {
      fsPromises: fs, getFullPath, reconcileInternalFile,
      queue: (task: () => Promise<void>) => task(),
      stat: async (path: string) => (await fs.stat(getFullPath(path))).isDirectory() ? { type: "folder" } : null,
      list: async (path: string) => ({
        files: (await fs.readdir(getFullPath(path))).map(name => path + "/" + name), folders: []
      }),
      // Match the desktop adapter's nonrecursive call, including Node's EISDIR behavior.
      rmdir: async (path: string, recursive: boolean) => {
        expect(recursive).toBe(false);
        await beforeRemoval?.();
        await fs.rm(getFullPath(path), { recursive, maxRetries: 3 });
      }
    };
    return { vault: new VaultFileSystem(adapter as unknown as CrossPlatformAdapter), reconcileInternalFile };
  }

  it("removes an empty directory and updates the vault view", async () => {
    const { vault, reconcileInternalFile } = desktop();
    expect(await vault.rmdirIfEmpty("工作")).toBe(true);
    expect(await fs.readdir(root)).toEqual([]);
    expect(reconcileInternalFile).toHaveBeenCalledWith("工作");
  });

  it("applies a phone delete event to the Mac filesystem and sync state", async () => {
    const { vault } = desktop();
    const store = new MemorySyncStateStore();
    const path = toFolderMarkerPath("工作");
    await store.putFile({ fileId: "f1", path, version: 1, sha256: "marker", size: 9, mtime: 1, deleted: false });
    const mac = new SyncEngine({
      deviceId: "mac", deviceName: "Mac", vaultId: "Nexus", store, vaultFs: vault,
      transport: { getBlob: vi.fn(), putBlob: vi.fn(), listChanges: vi.fn(), pushFile: vi.fn() }
    });
    await mac.handleRealtimeEvent({
      seq: 2, fileId: "f1", deviceId: "phone", vaultId: "Nexus", path, action: "delete",
      version: 2, sha256: "marker", deleted: true, mtime: 2, size: 0, createdAt: new Date().toISOString()
    });
    expect(await fs.readdir(root)).toEqual([]);
    expect(await store.getFileById("f1")).toMatchObject({ version: 2, deleted: true });
    expect(await store.getLastSeq("Nexus")).toBe(2);
  });

  it("protects a note created between listing and removal", async () => {
    const note = join(root, "工作", "note.md");
    const { vault, reconcileInternalFile } = desktop(() => fs.writeFile(note, "keep"));
    expect(await vault.rmdirIfEmpty("工作")).toBe(false);
    expect(await fs.readFile(note, "utf8")).toBe("keep");
    expect(reconcileInternalFile).not.toHaveBeenCalled();
  });

  it("does not bypass unrelated adapter failures", async () => {
    const { vault } = desktop(async () => { throw Object.assign(new Error("denied"), {code:"EACCES"}); });
    await expect(vault.rmdirIfEmpty("工作")).rejects.toMatchObject({code:"EACCES"});
    expect(await fs.readdir(root)).toEqual(["工作"]);
  });
});
