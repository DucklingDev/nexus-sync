import { describe, expect, it } from "vitest";
import { type CrossPlatformAdapter, VaultFileSystem } from "./vault-fs.js";

class InMemoryAdapter implements CrossPlatformAdapter {
  private readonly files = new Map<string, { data: ArrayBuffer; mtime: number }>();
  private readonly folders = new Set<string>([""]);

  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.folders.has(path);
  }

  async stat(path: string) {
    const f = this.files.get(path);
    if (f) return { type: "file" as const, size: f.data.byteLength, mtime: f.mtime };
    if (this.folders.has(path)) return { type: "folder" as const, size: 0, mtime: 0 };
    return null;
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    const f = this.files.get(path);
    if (!f) throw new Error(`File not found: ${path}`);
    return f.data.slice(0);
  }

  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    this.files.set(path, { data: data.slice(0), mtime: Date.now() });
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const f = this.files.get(oldPath);
    if (!f) throw new Error(`File not found: ${oldPath}`);
    this.files.delete(oldPath);
    this.files.set(newPath, f);
  }

  async mkdir(path: string): Promise<void> {
    this.folders.add(path);
  }

  async list(root: string): Promise<{ files: string[]; folders: string[] }> {
    const prefix = root ? `${root}/` : "";
    const files: string[] = [];
    const folders = new Set<string>();

    for (const filePath of this.files.keys()) {
      if (!filePath.startsWith(prefix)) continue;
      const rest = filePath.slice(prefix.length);
      if (!rest.includes("/")) {
        files.push(filePath);
      } else {
        const sub = rest.split("/")[0]!;
        folders.add(prefix + sub);
      }
    }

    return { files, folders: Array.from(folders) };
  }
}

describe("VaultFileSystem", () => {
  it("writes, hashes, renames, and lists files excluding .obsidian/", async () => {
    const fs = new VaultFileSystem(new InMemoryAdapter());
    const content = new TextEncoder().encode("abc").buffer;

    await fs.writeBinary("notes\\daily\\today.md", content);
    await fs.writeBinary(".obsidian/workspace.json", content);

    const meta = await fs.getFileMeta("notes/daily/today.md");
    expect(meta).not.toBeNull();
    expect(meta?.size).toBe(3);
    expect(meta?.sha256).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

    await fs.rename("notes/daily/today.md", "archive/2026/today.md");
    expect(await fs.exists("notes/daily/today.md")).toBe(false);
    expect(await fs.exists("archive/2026/today.md")).toBe(true);

    const listed = await fs.listFilesRecursive();
    expect(listed).toEqual(["archive/2026/today.md"]);
  });
});
