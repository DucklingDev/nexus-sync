import type { FileEntryMeta } from "@nexus/protocol";
import { normalizeVaultPath, sha256Hex } from "@nexus/shared";
import type { DataAdapter } from "obsidian";

/**
 * Minimal cross-platform file system adapter subset used by Nexus Sync.
 * Matches Obsidian's DataAdapter so it works identically on Desktop & Mobile
 * and can be mocked cleanly in unit tests.
 */
export interface CrossPlatformAdapter {
  exists(normalizedPath: string): Promise<boolean>;
  stat(normalizedPath: string): Promise<{ type: "file" | "folder"; size: number; mtime: number } | null>;
  readBinary(normalizedPath: string): Promise<ArrayBuffer>;
  writeBinary(normalizedPath: string, data: ArrayBuffer): Promise<void>;
  remove(normalizedPath: string): Promise<void>;
  rename(normalizedPath: string, normalizedNewPath: string): Promise<void>;
  mkdir(normalizedPath: string): Promise<void>;
  list(normalizedPath: string): Promise<{ files: string[]; folders: string[] }>;
}

export class VaultFileSystem {
  constructor(private readonly adapter: CrossPlatformAdapter) {}

  static fromObsidianAdapter(adapter: DataAdapter): VaultFileSystem {
    return new VaultFileSystem(adapter);
  }

  async exists(path: string): Promise<boolean> {
    return this.adapter.exists(normalizeVaultPath(path));
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    return this.adapter.readBinary(normalizeVaultPath(path));
  }

  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    const normalized = normalizeVaultPath(path);
    await this.ensureParentDirs(normalized);
    await this.adapter.writeBinary(normalized, data);
  }

  async remove(path: string): Promise<void> {
    const normalized = normalizeVaultPath(path);
    if (await this.adapter.exists(normalized)) {
      await this.adapter.remove(normalized);
    }
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    const from = normalizeVaultPath(oldPath);
    const to = normalizeVaultPath(newPath);
    await this.ensureParentDirs(to);
    await this.adapter.rename(from, to);
  }

  async getFileMeta(path: string): Promise<FileEntryMeta | null> {
    const normalized = normalizeVaultPath(path);
    const stat = await this.adapter.stat(normalized);
    if (!stat || stat.type !== "file") {
      return null;
    }
    const content = await this.adapter.readBinary(normalized);
    const sha256 = await sha256Hex(content);
    return {
      path: normalized,
      size: stat.size,
      mtime: stat.mtime,
      sha256
    };
  }

  async listFilesRecursive(root = "", excludePrefixes: string[] = [".obsidian/"]): Promise<string[]> {
    const normalizedRoot = root ? normalizeVaultPath(root) : "";
    const results: string[] = [];
    const queue: string[] = [normalizedRoot];

    while (queue.length > 0) {
      const current = queue.shift()!;
      const listed = await this.adapter.list(current);

      for (const file of listed.files) {
        const norm = normalizeVaultPath(file);
        if (!this.isExcluded(norm, excludePrefixes)) {
          results.push(norm);
        }
      }
      for (const folder of listed.folders) {
        const norm = normalizeVaultPath(folder);
        if (!this.isExcluded(`${norm}/`, excludePrefixes)) {
          queue.push(norm);
        }
      }
    }

    return results.sort();
  }

  private async ensureParentDirs(normalizedPath: string): Promise<void> {
    const parts = normalizedPath.split("/");
    if (parts.length <= 1) return;

    let current = "";
    for (let i = 0; i < parts.length - 1; i++) {
      current = current ? `${current}/${parts[i]}` : parts[i]!;
      if (!(await this.adapter.exists(current))) {
        await this.adapter.mkdir(current);
      }
    }
  }

  private isExcluded(path: string, excludePrefixes: string[]): boolean {
    return excludePrefixes.some((prefix) => path.startsWith(prefix));
  }
}
