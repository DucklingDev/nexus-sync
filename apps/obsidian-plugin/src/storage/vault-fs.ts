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
  rmdir?(normalizedPath: string, recursive: boolean): Promise<void>;
  rename(normalizedPath: string, normalizedNewPath: string): Promise<void>;
  mkdir(normalizedPath: string): Promise<void>;
  list(normalizedPath: string): Promise<{ files: string[]; folders: string[] }>;
}

// Optional desktop internals. Mobile and other adapters keep their own rmdir.
interface DesktopDirectoryOps {
  fsPromises?: { rmdir(path: string): Promise<void> };
  getFullPath?(path: string): string;
  reconcileInternalFile?(path: string): Promise<void>;
  queue?<T>(task: () => Promise<T>): Promise<T>;
}

function errorCode(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

export class VaultFileSystem {
  constructor(private readonly adapter: CrossPlatformAdapter) {}

  static fromObsidianAdapter(adapter: DataAdapter): VaultFileSystem {
    return new VaultFileSystem(adapter);
  }

  async exists(path: string): Promise<boolean> {
    return this.adapter.exists(normalizeVaultPath(path));
  }

  async folderExists(path: string): Promise<boolean> {
    const normalized = normalizeVaultPath(path);
    if (!normalized) return false;
    const stat = await this.adapter.stat(normalized);
    return stat?.type === "folder";
  }

  async mkdir(path: string): Promise<void> {
    const normalized = normalizeVaultPath(path);
    if (!normalized) return;
    await this.ensureParentDirs(normalized);
    if (!(await this.adapter.exists(normalized))) {
      await this.adapter.mkdir(normalized);
    }
  }

  async rmdirIfEmpty(path: string): Promise<boolean> {
    const normalized = normalizeVaultPath(path);
    if (!normalized) return false;
    if (!(await this.folderExists(normalized))) return false;
    const listed = await this.adapter.list(normalized);
    const meaningfulFiles = listed.files.filter((f) => {
      const base = f.split("/").pop()?.toLowerCase() ?? "";
      return base !== ".ds_store" && base !== "thumbs.db";
    });
    if (meaningfulFiles.length > 0 || listed.folders.length > 0) {
      return false;
    }
    for (const junk of listed.files) {
      await this.adapter.remove(junk);
    }
    if (this.adapter.rmdir) {
      try {
        await this.adapter.rmdir(normalized, false);
      } catch (err) {
        const code = errorCode(err);
        if (code === "ENOTEMPTY" || code === "EEXIST") return false;
        if (code !== "ERR_FS_EISDIR" && code !== "EISDIR") throw err;
        return this.removeEmptyDesktopDirectory(normalized, err);
      }
    } else {
      await this.adapter.remove(normalized);
    }
    return true;
  }

  private async removeEmptyDesktopDirectory(path: string, originalError: unknown): Promise<boolean> {
    // Some Obsidian desktop versions implement rmdir(false) via fs.rm(false),
    // which rejects even empty directories. Never retry with recursive deletion.
    const desktop = this.adapter as CrossPlatformAdapter & DesktopDirectoryOps;
    const fs = desktop.fsPromises;
    if (!fs?.rmdir || !desktop.getFullPath) throw originalError;
    const fullPath = desktop.getFullPath(path);
    const remove = async (): Promise<boolean> => {
      try {
        await fs.rmdir(fullPath);
      } catch (err) {
        const code = errorCode(err);
        if (code === "ENOTEMPTY" || code === "EEXIST") return false;
        if (code !== "ENOENT") throw err;
      }
      await desktop.reconcileInternalFile?.(path);
      return true;
    };
    return desktop.queue ? desktop.queue(remove) : remove();
  }

  async renameFolder(oldPath: string, newPath: string): Promise<void> {
    const from = normalizeVaultPath(oldPath);
    const to = normalizeVaultPath(newPath);
    if (!from || !to || from === to) return;

    const fromExists = await this.folderExists(from);
    const toExists = await this.folderExists(to);

    if (fromExists && !toExists) {
      await this.ensureParentDirs(to);
      try {
        await this.adapter.rename(from, to);
        return;
      } catch {
        // Fallback to mkdir + rmdirIfEmpty if cross-path rename is unsupported
      }
    }

    await this.mkdir(to);
    if (fromExists) {
      await this.rmdirIfEmpty(from);
    }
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

  async listFoldersRecursive(root = "", excludePrefixes: string[] = [".obsidian/"]): Promise<string[]> {
    const normalizedRoot = root ? normalizeVaultPath(root) : "";
    const results: string[] = [];
    const queue: string[] = [normalizedRoot];

    while (queue.length > 0) {
      const current = queue.shift()!;
      const listed = await this.adapter.list(current);

      for (const folder of listed.folders) {
        const norm = normalizeVaultPath(folder);
        if (!norm || this.isExcluded(`${norm}/`, excludePrefixes)) {
          continue;
        }
        results.push(norm);
        queue.push(norm);
      }
    }

    // Shallowest folders first so parent directories are created before children
    return results.sort((a, b) => {
      const depthDiff = a.split("/").length - b.split("/").length;
      return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
    });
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
