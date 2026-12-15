import type { RemoteFileRecord, SyncChangeEvent } from "@nexus/protocol";
import {
  buildConflictCopyPath,
  isMergeableTextPath,
  normalizeVaultPath,
  sha256Hex,
  threeWayMerge
} from "@nexus/shared";
import type { PendingSyncOp, SyncStateStore, SyncedFileState } from "../storage/sync-state-store";
import type { VaultFileSystem } from "../storage/vault-fs";
import type { SyncTransport } from "../transport/http-client";

export interface SyncEngineOptions {
  vaultId: string;
  deviceId: string;
  deviceName: string;
  vaultFs: VaultFileSystem;
  store: SyncStateStore;
  transport: SyncTransport;
  excludePrefixes?: string[];
  bulkDeleteThreshold?: number;
  onConflict?: (path: string, conflictCopyPath: string) => void;
  onBulkDeleteBlocked?: (count: number) => void;
  onSyncActivity?: (message: string) => void;
}

const DEFAULT_EXCLUDES = [".obsidian/", ".git/", ".trash/"];

export class SyncEngine {
  private readonly excludePrefixes: string[];
  private readonly bulkDeleteThreshold: number;
  private readonly suppressedPaths = new Set<string>();
  private syncing = false;
  private pendingResync = false;

  constructor(private readonly opts: SyncEngineOptions) {
    this.excludePrefixes = opts.excludePrefixes ?? DEFAULT_EXCLUDES;
    this.bulkDeleteThreshold = opts.bulkDeleteThreshold ?? 20;
  }

  isExcluded(rawPath: string): boolean {
    const path = normalizeVaultPath(rawPath);
    return this.excludePrefixes.some((prefix) => path.startsWith(prefix));
  }

  isSuppressed(rawPath: string): boolean {
    return this.suppressedPaths.has(normalizeVaultPath(rawPath));
  }

  async enqueueUpsert(rawPath: string): Promise<void> {
    const path = normalizeVaultPath(rawPath);
    if (this.isExcluded(path) || this.suppressedPaths.has(path)) return;

    const existing = await this.opts.store.getFileByPath(path);
    await this.opts.store.enqueueOp({
      id: `op_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      kind: "upsert",
      path,
      fileId: existing?.fileId,
      createdAt: Date.now()
    });
  }

  async enqueueRename(rawOldPath: string, rawNewPath: string): Promise<void> {
    const oldPath = normalizeVaultPath(rawOldPath);
    const newPath = normalizeVaultPath(rawNewPath);
    if (this.isExcluded(newPath) || this.suppressedPaths.has(newPath)) return;

    const existing = await this.opts.store.getFileByPath(oldPath);
    await this.opts.store.enqueueOp({
      id: `op_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      kind: "rename",
      path: newPath,
      oldPath,
      fileId: existing?.fileId,
      createdAt: Date.now()
    });
  }

  async enqueueDelete(rawPath: string): Promise<void> {
    const path = normalizeVaultPath(rawPath);
    if (this.isExcluded(path) || this.suppressedPaths.has(path)) return;

    const existing = await this.opts.store.getFileByPath(path);
    if (!existing) return;

    await this.opts.store.enqueueOp({
      id: `op_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      kind: "delete",
      path,
      fileId: existing.fileId,
      createdAt: Date.now()
    });
  }

  /**
   * Full catch-up cycle: pull remote changes -> scan offline local edits -> flush outbox.
   */
  async syncAll(): Promise<void> {
    if (this.syncing) {
      this.pendingResync = true;
      return;
    }
    this.syncing = true;
    try {
      await this.pullChanges();
      await this.scanLocalVault();
      await this.flushOutbox();
    } finally {
      this.syncing = false;
      if (this.pendingResync) {
        this.pendingResync = false;
        void this.syncAll();
      }
    }
  }

  async pullChanges(): Promise<number> {
    let since = await this.opts.store.getLastSeq(this.opts.vaultId);
    let applied = 0;

    while (true) {
      const res = await this.opts.transport.listChanges(this.opts.vaultId, since);
      for (const event of res.changes) {
        await this.applyRemoteEvent(event);
        applied++;
      }
      if (res.latestSeq > since) {
        since = res.latestSeq;
        await this.opts.store.setLastSeq(this.opts.vaultId, since);
      }
      if (res.changes.length === 0 || res.changes.length < 500) {
        break;
      }
    }
    return applied;
  }

  async handleRealtimeEvent(event: SyncChangeEvent): Promise<void> {
    if (event.vaultId !== this.opts.vaultId) return;
    await this.applyRemoteEvent(event);
    const currentSeq = await this.opts.store.getLastSeq(this.opts.vaultId);
    if (event.seq > currentSeq) {
      await this.opts.store.setLastSeq(this.opts.vaultId, event.seq);
    }
  }

  async scanLocalVault(): Promise<void> {
    const localFiles = await this.opts.vaultFs.listFilesRecursive("", this.excludePrefixes);
    const localSet = new Set(localFiles);
    const trackedFiles = await this.opts.store.listFiles();

    // Detect new or modified local files (e.g. edited while offline)
    for (const path of localFiles) {
      const meta = await this.opts.vaultFs.getFileMeta(path);
      if (!meta) continue;
      const tracked = await this.opts.store.getFileByPath(path);
      if (!tracked || tracked.sha256 !== meta.sha256) {
        await this.enqueueUpsert(path);
      }
    }

    // Detect locally deleted files
    for (const tracked of trackedFiles) {
      if (!tracked.deleted && !localSet.has(tracked.path)) {
        await this.enqueueDelete(tracked.path);
      }
    }
  }

  async flushOutbox(): Promise<void> {
    const ops = await this.opts.store.listOps();
    if (ops.length === 0) return;

    // Bulk delete protection
    const deleteOps = ops.filter((op) => op.kind === "delete");
    if (deleteOps.length > this.bulkDeleteThreshold) {
      this.opts.onBulkDeleteBlocked?.(deleteOps.length);
      return;
    }

    for (const op of ops) {
      await this.processOp(op);
      await this.opts.store.removeOp(op.id);
    }
  }

  private async processOp(op: PendingSyncOp): Promise<void> {
    if (op.kind === "delete") {
      const tracked =
        (op.fileId ? await this.opts.store.getFileById(op.fileId) : null) ??
        (await this.opts.store.getFileByPath(op.path));
      if (!tracked || tracked.deleted) return;

      const outcome = await this.opts.transport.pushFile(this.opts.vaultId, {
        fileId: tracked.fileId,
        path: tracked.path,
        baseVersion: tracked.version,
        sha256: tracked.sha256,
        size: 0,
        mtime: Date.now(),
        deleted: true
      });
      if (outcome.ok) {
        await this.opts.store.putFile({
          ...tracked,
          version: outcome.result.file.version,
          deleted: true,
          baseText: undefined
        });
        await this.advanceSeq(outcome.result.seq);
      }
      return;
    }

    // Upsert or Rename
    const meta = await this.opts.vaultFs.getFileMeta(op.path);
    if (!meta) return;

    const bytes = await this.opts.vaultFs.readBinary(op.path);
    const tracked =
      (op.fileId ? await this.opts.store.getFileById(op.fileId) : null) ??
      (op.oldPath ? await this.opts.store.getFileByPath(op.oldPath) : null) ??
      (await this.opts.store.getFileByPath(op.path));

    // Skip no-op upload if nothing changed
    if (tracked && !tracked.deleted && tracked.path === op.path && tracked.sha256 === meta.sha256) {
      return;
    }

    await this.opts.transport.putBlob(this.opts.vaultId, meta.sha256, bytes);

    const outcome = await this.opts.transport.pushFile(this.opts.vaultId, {
      fileId: tracked?.fileId,
      path: op.path,
      oldPath: op.oldPath,
      baseVersion: tracked?.version ?? 0,
      sha256: meta.sha256,
      size: meta.size,
      mtime: meta.mtime,
      deleted: false
    });

    if (outcome.ok) {
      const record = outcome.result.file;
      await this.opts.store.putFile({
        fileId: record.fileId,
        path: record.path,
        version: record.version,
        sha256: record.sha256,
        size: record.size,
        mtime: record.mtime,
        deleted: false,
        baseText: isMergeableTextPath(record.path) ? decodeUtf8(bytes) : undefined
      });
      await this.advanceSeq(outcome.result.seq);
      this.opts.onSyncActivity?.(`Uploaded ${record.path} (v${record.version})`);
      return;
    }

    // 409 Conflict resolution
    await this.resolvePushConflict(op.path, bytes, tracked, outcome.conflict.serverFile);
  }

  private async resolvePushConflict(
    path: string,
    localBytes: ArrayBuffer,
    tracked: SyncedFileState | null,
    serverFile: RemoteFileRecord
  ): Promise<void> {
    const remoteBytes = serverFile.deleted
      ? new ArrayBuffer(0)
      : await this.opts.transport.getBlob(this.opts.vaultId, serverFile.sha256);

    if (
      !serverFile.deleted &&
      isMergeableTextPath(path) &&
      tracked?.baseText !== undefined
    ) {
      const localText = decodeUtf8(localBytes);
      const remoteText = decodeUtf8(remoteBytes);
      const merge = threeWayMerge(tracked.baseText, localText, remoteText);

      if (!merge.hasConflict) {
        const mergedBytes = encodeUtf8(merge.merged);
        const mergedSha = await sha256Hex(mergedBytes);

        await this.withSuppressed(path, async () => {
          await this.opts.vaultFs.writeBinary(path, mergedBytes);
        });
        await this.opts.transport.putBlob(this.opts.vaultId, mergedSha, mergedBytes);

        const retry = await this.opts.transport.pushFile(this.opts.vaultId, {
          fileId: serverFile.fileId,
          path,
          baseVersion: serverFile.version,
          sha256: mergedSha,
          size: mergedBytes.byteLength,
          mtime: Date.now(),
          deleted: false
        });

        if (retry.ok) {
          await this.opts.store.putFile({
            fileId: retry.result.file.fileId,
            path: retry.result.file.path,
            version: retry.result.file.version,
            sha256: mergedSha,
            size: mergedBytes.byteLength,
            mtime: retry.result.file.mtime,
            deleted: false,
            baseText: merge.merged
          });
          await this.advanceSeq(retry.result.seq);
          this.opts.onSyncActivity?.(`Auto-merged ${path}`);
          return;
        }
      }
    }

    // Unmergeable conflict: preserve local version in conflict copy, accept server version at original path
    const conflictPath = buildConflictCopyPath(path, this.opts.deviceName);
    await this.withSuppressed(conflictPath, async () => {
      await this.opts.vaultFs.writeBinary(conflictPath, localBytes);
    });

    if (!serverFile.deleted) {
      await this.withSuppressed(path, async () => {
        await this.opts.vaultFs.writeBinary(path, remoteBytes);
      });
    }

    await this.opts.store.putFile({
      fileId: serverFile.fileId,
      path: serverFile.path,
      version: serverFile.version,
      sha256: serverFile.sha256,
      size: serverFile.size,
      mtime: serverFile.mtime,
      deleted: serverFile.deleted,
      baseText: !serverFile.deleted && isMergeableTextPath(path) ? decodeUtf8(remoteBytes) : undefined
    });

    this.opts.onConflict?.(path, conflictPath);
  }

  private async applyRemoteEvent(event: SyncChangeEvent): Promise<void> {
    if (event.deviceId === this.opts.deviceId) {
      return;
    }

    const tracked =
      (await this.opts.store.getFileById(event.fileId)) ??
      (event.oldPath ? await this.opts.store.getFileByPath(event.oldPath) : null) ??
      (await this.opts.store.getFileByPath(event.path));

    if (tracked && tracked.version >= event.version) {
      return;
    }

    if (event.deleted || event.action === "delete") {
      const targetPath = tracked?.path ?? event.path;
      await this.withSuppressed(targetPath, async () => {
        await this.opts.vaultFs.remove(targetPath);
      });
      await this.opts.store.putFile({
        fileId: event.fileId,
        path: event.path,
        version: event.version,
        sha256: event.sha256,
        size: 0,
        mtime: event.mtime,
        deleted: true
      });
      this.opts.onSyncActivity?.(`Deleted ${targetPath} (remote)`);
      return;
    }

    if (event.action === "rename" && event.oldPath && (await this.opts.vaultFs.exists(event.oldPath))) {
      await this.withSuppressed(event.oldPath, async () => {
        await this.withSuppressed(event.path, async () => {
          await this.opts.vaultFs.rename(event.oldPath!, event.path);
        });
      });
    }

    // Download & verify blob integrity
    const remoteBytes = await this.opts.transport.getBlob(this.opts.vaultId, event.sha256);
    const actualSha = await sha256Hex(remoteBytes);
    if (actualSha !== event.sha256) {
      throw new Error(`Blob integrity check failed for ${event.path}`);
    }

    // Check if local file has unpushed edits before overwriting
    const localMeta = await this.opts.vaultFs.getFileMeta(event.path);
    if (localMeta && localMeta.sha256 !== event.sha256 && (!tracked || localMeta.sha256 !== tracked.sha256)) {
      const localBytes = await this.opts.vaultFs.readBinary(event.path);
      if (isMergeableTextPath(event.path) && tracked?.baseText !== undefined) {
        const merge = threeWayMerge(tracked.baseText, decodeUtf8(localBytes), decodeUtf8(remoteBytes));
        if (!merge.hasConflict) {
          const mergedBytes = encodeUtf8(merge.merged);
          await this.withSuppressed(event.path, async () => {
            await this.opts.vaultFs.writeBinary(event.path, mergedBytes);
          });
          await this.opts.store.putFile({
            fileId: event.fileId,
            path: event.path,
            version: event.version,
            sha256: event.sha256,
            size: event.size,
            mtime: event.mtime,
            deleted: false,
            baseText: decodeUtf8(remoteBytes)
          });
          await this.enqueueUpsert(event.path);
          return;
        }
      }

      const conflictPath = buildConflictCopyPath(event.path, this.opts.deviceName);
      await this.withSuppressed(conflictPath, async () => {
        await this.opts.vaultFs.writeBinary(conflictPath, localBytes);
      });
      this.opts.onConflict?.(event.path, conflictPath);
    }

    await this.withSuppressed(event.path, async () => {
      await this.opts.vaultFs.writeBinary(event.path, remoteBytes);
    });

    await this.opts.store.putFile({
      fileId: event.fileId,
      path: event.path,
      version: event.version,
      sha256: event.sha256,
      size: event.size,
      mtime: event.mtime,
      deleted: false,
      baseText: isMergeableTextPath(event.path) ? decodeUtf8(remoteBytes) : undefined
    });
    this.opts.onSyncActivity?.(`Synced ${event.path} (v${event.version})`);
  }

  private async advanceSeq(seq: number): Promise<void> {
    const current = await this.opts.store.getLastSeq(this.opts.vaultId);
    if (seq > current) {
      await this.opts.store.setLastSeq(this.opts.vaultId, seq);
    }
  }

  private async withSuppressed(path: string, fn: () => Promise<void>): Promise<void> {
    const norm = normalizeVaultPath(path);
    this.suppressedPaths.add(norm);
    try {
      await fn();
    } finally {
      this.suppressedPaths.delete(norm);
    }
  }
}

function decodeUtf8(buf: ArrayBuffer): string {
  return new TextDecoder("utf-8").decode(buf);
}

function encodeUtf8(text: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(text);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}
