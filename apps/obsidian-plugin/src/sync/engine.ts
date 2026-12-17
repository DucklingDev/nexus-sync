import type { RemoteFileRecord, SyncChangeEvent } from "@nexus/protocol";
import {
  buildConflictCopyPath,
  isMergeableTextPath,
  normalizeVaultPath,
  sha256Hex,
  threeWayMerge
} from "@nexus/shared";
import type { EnvSyncMapper } from "../config/env-sync";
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
  envMapper?: EnvSyncMapper;
  isE2EEEnabled?: () => boolean;
  excludePrefixes?: string[];
  bulkDeleteThreshold?: number;
  deferContent?: (path: string) => boolean;
  activeFiles?: () => Promise<RemoteFileRecord[]>;
  onCacheChange?: () => void;
  onCacheCollision?: (path:string)=>void;
  onConflict?: (path: string, conflictCopyPath: string) => void;
  onBulkDeleteBlocked?: (count: number) => void;
  onSyncActivity?: (message: string) => void;
}

const DEFAULT_EXCLUDES = [".obsidian/", ".git/", ".trash/", "__dir__/"];
export const FOLDER_MARKER_PREFIX = "__env/global/nexus-dirs/";
const FOLDER_MARKER_BYTES = encodeUtf8("nexus-dir");

export function isFolderMarkerPath(path: string): boolean {
  return path.startsWith(FOLDER_MARKER_PREFIX);
}

export function toFolderMarkerPath(folderPath: string): string {
  return `${FOLDER_MARKER_PREFIX}${normalizeVaultPath(folderPath)}`;
}

export function fromFolderMarkerPath(markerPath: string): string {
  return markerPath.slice(FOLDER_MARKER_PREFIX.length);
}

export class SyncEngine {
  private readonly excludePrefixes: string[];
  private readonly bulkDeleteThreshold: number;
  private readonly suppressedPaths = new Map<string, number>();
  private folderEvents: Promise<void> = Promise.resolve();
  private readonly deferredFolderDeletes = new Set<string>();
  private syncing = false;
  private pendingResync = false;
  private flushing = false;
  private pendingFlush = false;
  private realtimeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly opts: SyncEngineOptions) {
    this.excludePrefixes = opts.excludePrefixes ?? DEFAULT_EXCLUDES;
    this.bulkDeleteThreshold = opts.bulkDeleteThreshold ?? 20;
  }

  isExcluded(rawPath: string): boolean {
    const path = normalizeVaultPath(rawPath);
    if (isFolderMarkerPath(path)) {
      const folderPath = fromFolderMarkerPath(path);
      if (!folderPath) return true;
      return this.excludePrefixes.some((prefix) => `${folderPath}/`.startsWith(prefix));
    }
    if (path.startsWith(".obsidian/") && this.opts.envMapper) {
      return this.opts.envMapper.toRemotePath(path) === null;
    }
    return this.excludePrefixes.some((prefix) => path.startsWith(prefix));
  }

  private toRemotePath(localPath: string): string | null {
    if (isFolderMarkerPath(localPath)) {
      return localPath;
    }
    if (this.opts.envMapper) {
      return this.opts.envMapper.toRemotePath(localPath);
    }
    return normalizeVaultPath(localPath);
  }

  private toLocalPath(remotePath: string): string | null {
    if (isFolderMarkerPath(remotePath)) {
      return remotePath;
    }
    if (this.opts.envMapper) {
      return this.opts.envMapper.toLocalPath(remotePath);
    }
    return normalizeVaultPath(remotePath);
  }

  isSuppressed(rawPath: string): boolean {
    const expiry = this.suppressedPaths.get(normalizeVaultPath(rawPath));
    return expiry !== undefined && expiry > Date.now();
  }

  async enqueueUpsert(rawPath: string, bypassSuppression = false): Promise<void> {
    const path = normalizeVaultPath(rawPath);
    if (this.isExcluded(path) || (!bypassSuppression && this.isSuppressed(path))) return;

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
    if (this.isExcluded(newPath) || this.isSuppressed(newPath)) return;

    // Coalesce an unsent create/upsert of oldPath (e.g. Obsidian creates "未命名" then user renames to "222")
    const pendingOps = await this.opts.store.listOps();
    const unsentCreate = pendingOps.find((op) => op.kind === "upsert" && op.path === oldPath && !op.fileId);
    const existing = await this.opts.store.getFileByPath(oldPath);

    if (existing?.deferred) {
      await this.enqueueUpsert(newPath,true);
      return;
    }

    // A folder create can already be in flight. Keep the source path so
    // processOp can resolve its fileId after the upload or a concurrent pull.
    if (unsentCreate && !existing && !isFolderMarkerPath(newPath)) {
      await this.opts.store.removeOp(unsentCreate.id);
      await this.opts.store.enqueueOp({
        id: `op_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        kind: "upsert",
        path: newPath,
        createdAt: Date.now()
      });
      return;
    }

    await this.opts.store.enqueueOp({
      id: `op_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      kind: "rename",
      path: newPath,
      oldPath,
      fileId: existing?.fileId,
      createdAt: Date.now()
    });
  }

  async enqueueDelete(rawPath: string, bypassSuppression = false): Promise<void> {
    const path = normalizeVaultPath(rawPath);
    if (this.isExcluded(path) || (!bypassSuppression && this.isSuppressed(path))) return;

    if (isFolderMarkerPath(path)) {
      await this.queueFolderRemoval(path);
      return;
    }

    // Cancel any unsent upsert for this path before it gets pushed
    const pendingOps = await this.opts.store.listOps();
    for (const op of pendingOps) {
      if ((op.kind === "upsert" || op.kind === "rename") && op.path === path && !op.fileId) {
        await this.opts.store.removeOp(op.id);
      }
    }

    const existing = await this.opts.store.getFileByPath(path);
    if (!existing || existing.deferred) return;

    await this.opts.store.enqueueOp({
      id: `op_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      kind: "delete",
      path,
      fileId: existing.fileId,
      createdAt: Date.now()
    });
  }

  // Obsidian does not await event handlers. Persist a rename before looking
  // up the identity of its destination in a following delete event.
  private queueFolderEvent(fn: () => Promise<void>): Promise<void> {
    const task = this.folderEvents.then(fn);
    this.folderEvents = task.catch(() => {});
    return task;
  }

  private async queueFolderRemoval(path: string): Promise<void> {
    const ops = await this.opts.store.listOps();
    let source = path;
    let fileId: string | undefined;
    let pending = false;
    for (const op of ops.reverse()) {
      if (op.path !== source) continue;
      if (op.kind === "delete") return;
      pending = true;
      fileId ??= op.fileId;
      if (op.kind !== "rename" || !op.oldPath) break;
      source = op.oldPath;
    }
    const tracked = await this.opts.store.getFileByPath(path) ??
      (source !== path ? await this.opts.store.getFileByPath(source) : null);
    if (!tracked && !fileId && !pending) return;

    // A create may already be awaiting its server ID. Keep the original
    // marker as a fallback until the current flush has committed that ID.
    await this.opts.store.enqueueOp({
      id: `op_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      kind: "delete",
      path,
      oldPath: source === path ? undefined : source,
      fileId: fileId ?? tracked?.fileId,
      createdAt: Date.now()
    });
  }

  async enqueueFolderCreate(rawFolderPath: string): Promise<void> {
    const norm = normalizeVaultPath(rawFolderPath);
    if (!norm) return;
    this.deferredFolderDeletes.delete(norm);
    await this.queueFolderEvent(() => this.enqueueUpsert(toFolderMarkerPath(norm)));
  }

  async enqueueFolderRename(rawOldPath: string, rawNewPath: string): Promise<void> {
    const oldNorm = normalizeVaultPath(rawOldPath);
    const newNorm = normalizeVaultPath(rawNewPath);
    if (!oldNorm || !newNorm) return;
    // A move to Obsidian's local trash can be reported as a rename.
    if (newNorm.startsWith(".trash/")) return this.enqueueFolderDelete(oldNorm);
    await this.queueFolderEvent(() => this.enqueueRename(toFolderMarkerPath(oldNorm), toFolderMarkerPath(newNorm)));
  }

  async enqueueFolderDelete(rawFolderPath: string): Promise<void> {
    const norm = normalizeVaultPath(rawFolderPath);
    if (!norm) return;
    // A user may remove a just-downloaded folder during the mkdir echo
    // window. A remote delete echo is harmless once its record is deleted.
    await this.queueFolderEvent(() => this.enqueueDelete(toFolderMarkerPath(norm), true));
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
      for (const file of await this.opts.store.listFiles()) {
        if (file.deferred && !file.deleted && !this.canDefer(file.path)) {
          await this.download(file.path);
        }
      }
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
    const task = this.realtimeQueue.then(async () => {
      await this.applyRemoteEvent(event);
      const currentSeq = await this.opts.store.getLastSeq(this.opts.vaultId);
      if (event.seq > currentSeq) {
        await this.opts.store.setLastSeq(this.opts.vaultId, event.seq);
      }
    });
    this.realtimeQueue = task.catch(() => {});
    return task;
  }

  async scanLocalVault(): Promise<void> {
    const contentFiles = await this.opts.vaultFs.listFilesRecursive("", this.excludePrefixes);
    const envFiles = this.opts.envMapper
      ? await this.opts.envMapper.listSyncableEnvFiles(this.opts.vaultFs)
      : [];
    const localFolders = await this.opts.vaultFs.listFoldersRecursive("", this.excludePrefixes);
    const folderMarkers = localFolders.map((folder) => toFolderMarkerPath(folder));
    const localFiles = [...contentFiles, ...envFiles];
    const localSet = new Set([...localFiles, ...folderMarkers]);
    const trackedFiles = await this.opts.store.listFiles();

    // A queued move accounts for both sides of the filesystem diff.
    // Deleting the source by fileId after the move would delete the destination.
    const movingFrom = new Set<string>();
    const movingTo = new Set<string>();
    for (const op of await this.opts.store.listOps()) {
      if (op.kind === "rename" && op.oldPath && isFolderMarkerPath(op.path)) {
        movingFrom.add(op.oldPath);
        movingTo.add(op.path);
      }
    }

    // Detect new or modified local files (e.g. edited while offline)
    for (const path of localFiles) {
      const meta = await this.opts.vaultFs.getFileMeta(path);
      if (!meta) continue;
      const tracked = await this.opts.store.getFileByPath(path);
      if (tracked?.deferred && (tracked.localHash ?? tracked.sha256) === meta.sha256) {
        await this.opts.store.putFile({...tracked, deferred:false});
      } else if (!tracked || (tracked.localHash ?? tracked.sha256) !== meta.sha256) {
        await this.enqueueUpsert(path, true);
      }
    }

    // Detect new local folders (including empty folders)
    for (const markerPath of folderMarkers) {
      if (movingTo.has(markerPath)) continue;
      const tracked = await this.opts.store.getFileByPath(markerPath);
      if (!tracked || tracked.deleted) {
        await this.enqueueUpsert(markerPath, true);
      }
    }

    // Detect locally deleted files and folders
    for (const tracked of trackedFiles) {
      if (!tracked.deleted && !tracked.deferred && !localSet.has(tracked.path) && !movingFrom.has(tracked.path)) {
        if (isFolderMarkerPath(tracked.path) || !(await this.opts.vaultFs.exists(tracked.path))) await this.enqueueDelete(tracked.path, true);
      }
    }
  }

  async flushOutbox(): Promise<void> {
    if (this.flushing) {
      this.pendingFlush = true;
      return;
    }
    this.flushing = true;
    try {
      await this.folderEvents;
      const ops = await this.opts.store.listOps();
      if (ops.length === 0) return;

      // Bulk delete protection
      const deleteOps = ops.filter((op) => op.kind === "delete");
      if (deleteOps.length > this.bulkDeleteThreshold) {
        this.opts.onBulkDeleteBlocked?.(deleteOps.length);
        return;
      }

      // Within each run of deletions, send children first even when
      // IndexedDB returns same-millisecond operations in random ID order.
      for (let start = 0; start < ops.length;) {
        if (ops[start]!.kind !== "delete") {
          start++;
          continue;
        }
        let end = start + 1;
        while (ops[end]?.kind === "delete") end++;
        const depth = (op: PendingSyncOp) => isFolderMarkerPath(op.path) ? op.path.split("/").length : Infinity;
        const sorted = ops.slice(start, end).sort((a, b) => depth(b) - depth(a));
        ops.splice(start, sorted.length, ...sorted);
        start = end;
      }
      for (const op of ops) {
        await this.processOp(op);
        await this.opts.store.removeOp(op.id);
      }
    } finally {
      this.flushing = false;
      if (this.pendingFlush) {
        this.pendingFlush = false;
        await this.flushOutbox();
      }
    }
  }

  private async processOp(op: PendingSyncOp): Promise<void> {
    if (op.kind === "delete") {
      const folder = isFolderMarkerPath(op.path);
      const tracked =
        (op.fileId ? await this.opts.store.getFileById(op.fileId) : null) ??
        (await this.opts.store.getFileByPath(op.path)) ??
        (folder && op.oldPath ? await this.opts.store.getFileByPath(op.oldPath) : null);
      if (!tracked || tracked.deleted || tracked.deferred) return;
      if (!folder && (tracked.path!==op.path || await this.opts.vaultFs.exists(tracked.path))) return;
      if (folder) {
        // Never follow a stale delete to a new location or remove a path
        // that has since been recreated locally.
        if (tracked.path !== op.path && tracked.path !== op.oldPath) return;
        if (await this.opts.vaultFs.folderExists(fromFolderMarkerPath(tracked.path))) return;
      }

      const remotePath = this.toRemotePath(tracked.path);
      if (!remotePath) return;

      const outcome = await this.opts.transport.pushFile(this.opts.vaultId, {
        fileId: tracked.fileId,
        path: remotePath,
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

    // Folder marker upsert / rename (syncs empty directories cleanly without writing hidden files)
    if (isFolderMarkerPath(op.path)) {
      const folderPath = fromFolderMarkerPath(op.path);
      if (!(await this.opts.vaultFs.folderExists(folderPath))) return;

      // Remote children may have recreated the source during pull. Without
      // a known source ID, leave that directory and its contents in place.
      const oldPath = op.oldPath && !op.fileId &&
        await this.opts.vaultFs.folderExists(fromFolderMarkerPath(op.oldPath))
        ? undefined : op.oldPath;
      const markerSha = await sha256Hex(FOLDER_MARKER_BYTES);
      const tracked =
        (op.fileId ? await this.opts.store.getFileById(op.fileId) : null) ??
        (oldPath ? await this.opts.store.getFileByPath(oldPath) : null) ??
        (await this.opts.store.getFileByPath(op.path));

      if (tracked && !tracked.deleted && tracked.path === op.path && tracked.sha256 === markerSha) {
        return;
      }

      await this.opts.transport.putBlob(this.opts.vaultId, markerSha, FOLDER_MARKER_BYTES);

      const outcome = await this.opts.transport.pushFile(this.opts.vaultId, {
        fileId: tracked?.fileId,
        path: op.path,
        oldPath,
        baseVersion: tracked?.version ?? 0,
        sha256: markerSha,
        size: FOLDER_MARKER_BYTES.byteLength,
        mtime: Date.now(),
        deleted: false
      });

      if (outcome.ok) {
        const record = outcome.result.file;
        await this.opts.store.putFile({
          fileId: record.fileId,
          path: op.path,
          version: record.version,
          sha256: record.sha256,
          size: record.size,
          mtime: record.mtime,
          deleted: false
        });
        await this.advanceSeq(outcome.result.seq);
        this.opts.onSyncActivity?.(`Synced folder ${folderPath}`);
        return;
      }

      // Folder conflict: if server already has this folder active, just adopt its record;
      // if server had it deleted, retry creating on top of serverFile.version.
      const serverFile = outcome.conflict.serverFile;
      if (!serverFile.deleted) {
        await this.opts.store.putFile({
          fileId: serverFile.fileId,
          path: op.path,
          version: serverFile.version,
          sha256: serverFile.sha256,
          size: serverFile.size,
          mtime: serverFile.mtime,
          deleted: false
        });
        return;
      }

      const retry = await this.opts.transport.pushFile(this.opts.vaultId, {
        fileId: serverFile.fileId,
        path: op.path,
        baseVersion: serverFile.version,
        sha256: markerSha,
        size: FOLDER_MARKER_BYTES.byteLength,
        mtime: Date.now(),
        deleted: false
      });
      if (retry.ok) {
        await this.opts.store.putFile({
          fileId: retry.result.file.fileId,
          path: op.path,
          version: retry.result.file.version,
          sha256: retry.result.file.sha256,
          size: retry.result.file.size,
          mtime: retry.result.file.mtime,
          deleted: false
        });
        await this.advanceSeq(retry.result.seq);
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

    // A file created at the path of an uncached asset is not an edit to it.
    if (tracked?.deferred) {
      if (tracked.path === op.path && (tracked.localHash ?? tracked.sha256) === meta.sha256) {
        await this.opts.store.putFile({...tracked,deferred:false});
      } else {
        this.opts.onCacheCollision?.(op.path);
      }
      return;
    }

    // Skip no-op upload if nothing changed
    if (tracked && !tracked.deleted && tracked.path === op.path && (tracked.localHash ?? tracked.sha256) === meta.sha256) {
      return;
    }

    const remotePath = this.toRemotePath(op.path);
    if (!remotePath) return;
    const remoteOldPath = op.oldPath ? this.toRemotePath(op.oldPath) ?? undefined : undefined;

    await this.opts.transport.putBlob(this.opts.vaultId, meta.sha256, bytes);

    const outcome = await this.opts.transport.pushFile(this.opts.vaultId, {
      fileId: tracked?.fileId,
      path: remotePath,
      oldPath: remoteOldPath,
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
        path: op.path,
        version: record.version,
        sha256: record.sha256,
        size: record.size,
        mtime: record.mtime,
        deleted: false,
        localHash: meta.sha256,
        baseText: isMergeableTextPath(op.path) ? decodeUtf8(bytes) : undefined
      });
      await this.advanceSeq(outcome.result.seq);
      this.opts.onSyncActivity?.(`Uploaded ${op.path} (v${record.version})`);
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

  // Parent deletion may arrive before its children. Only retry directories
  // that received an explicit remote delete, and only while they are empty.
  private async retryDeletedParents(path: string): Promise<void> {
    if (!this.deferredFolderDeletes.size) return;
    const parts = path.split("/");
    while (parts.length > 1) {
      parts.pop();
      const parent = parts.join("/");
      if (!this.deferredFolderDeletes.has(parent)) continue;
      const marker = toFolderMarkerPath(parent);
      if (await this.opts.store.getFileByPath(marker)) {
        this.deferredFolderDeletes.delete(parent);
        continue;
      }
      await this.withSuppressed(marker, async () => {
        if (await this.opts.vaultFs.rmdirIfEmpty(parent)) this.deferredFolderDeletes.delete(parent);
      });
    }
  }

  private cacheQueue: Promise<void> = Promise.resolve();

  private serializeContent<T>(work: () => Promise<T>): Promise<T> {
    const task = this.cacheQueue.then(work);
    this.cacheQueue = task.then(() => {}, () => {});
    return task;
  }

  private canDefer(path: string): boolean {
    return !path.startsWith("__") && !path.startsWith(".") && !this.isExcluded(path)
      && !/\.(md|canvas|base|json)$/i.test(path)
      && !!this.opts.deferContent?.(path);
  }

  async cacheFiles() {
    return (await this.opts.store.listFiles()).filter(f => !f.deleted && !f.path.startsWith("__") && !this.isExcluded(f.path))
      .map(({path,size,deferred,cachedAt}) => ({path,size,deferred:!!deferred,cachedAt}));
  }

  download(path: string): Promise<void> {
    return this.serializeContent(async () => {
      const {store,vaultFs,transport,vaultId} = this.opts;
      const file = await store.getFileByPath(path);
      if (!file || file.deleted) throw Error("附件不存在，请先同步");
      if (!file.deferred) return;
      const data = await transport.getBlob(vaultId,file.sha256);
      const hash = await sha256Hex(data);
      if (!this.opts.isE2EEEnabled?.() && hash !== file.sha256) throw Error("附件校验失败");
      if ((await store.getFileById(file.fileId))?.version !== file.version ||
          (await store.listOps()).some(op => op.path===path || op.oldPath===path) ||
          await vaultFs.exists(path)) throw Error("本地文件已变化，请先同步");
      await this.withSuppressed(path,()=>vaultFs.writeBinary(path,data));
      await store.putFile({...file,deferred:false,localHash:hash,cachedAt:Date.now()});
      this.opts.onCacheChange?.();
    });
  }

  async release(paths: string[]): Promise<string[]> {
    if (!this.opts.activeFiles) throw Error("无法验证云端文件");
    const remote = new Map((await this.opts.activeFiles()).map(f=>[f.fileId,f]));
    const released:string[]=[];
    for (const path of new Set(paths)) {
      await this.serializeContent(async()=>{
        const {store,vaultFs}=this.opts;
        if (!this.canDefer(path)) return;
        const file=await store.getFileByPath(path);
        if (!file || file.deleted || file.deferred) return;
        const live=remote.get(file.fileId);
        if (!live || live.deleted || live.path!==path || live.version!==file.version || live.sha256!==file.sha256) return;
        if ((await store.listOps()).some(op=>op.path===path || op.oldPath===path || op.fileId===file.fileId)) return;
        const hash=file.localHash ?? file.sha256;
        if ((await vaultFs.getFileMeta(path))?.sha256!==hash || !this.canDefer(path)) return;
        // Persist the guard before removal, including across a crash or delayed delete event.
        await store.putFile({...file,deferred:true,cachedAt:undefined});
        try {
          if ((await vaultFs.getFileMeta(path))?.sha256!==hash) return;
          await this.withSuppressed(path,()=>vaultFs.remove(path));
          released.push(path);
        } finally {
          if (await vaultFs.exists(path)) await store.putFile(file);
        }
      });
    }
    if (released.length) this.opts.onCacheChange?.();
    return released;
  }

  private applyRemoteEvent(event: SyncChangeEvent): Promise<void> {
    return this.serializeContent(()=>this.applyRemoteLocked(event));
  }

  private async applyRemoteLocked(event: SyncChangeEvent): Promise<void> {
    if (event.deviceId === this.opts.deviceId) {
      return;
    }

    const localPath = this.toLocalPath(event.path);
    if (!localPath || localPath.startsWith("__dir__/")) {
      return;
    }
    const localOldPath = event.oldPath ? this.toLocalPath(event.oldPath) ?? undefined : undefined;

    const tracked =
      (await this.opts.store.getFileById(event.fileId)) ??
      (localOldPath ? await this.opts.store.getFileByPath(localOldPath) : null) ??
      (await this.opts.store.getFileByPath(localPath));

    if (tracked && tracked.version >= event.version) {
      return;
    }

    // Handle virtual folder marker events (empty folder create / rename / delete)
    if (isFolderMarkerPath(localPath)) {
      const folderPath = fromFolderMarkerPath(localPath);
      if (event.deleted || event.action === "delete") {
        const targetFolder = tracked && isFolderMarkerPath(tracked.path)
          ? fromFolderMarkerPath(tracked.path)
          : folderPath;
        await this.withSuppressed(localPath, async () => {
          if (!(await this.opts.vaultFs.rmdirIfEmpty(targetFolder)) &&
              await this.opts.vaultFs.folderExists(targetFolder)) {
            this.deferredFolderDeletes.add(targetFolder);
          }
        });
        await this.opts.store.putFile({
          fileId: event.fileId,
          path: localPath,
          version: event.version,
          sha256: event.sha256,
          size: 0,
          mtime: event.mtime,
          deleted: true
        });
        await this.retryDeletedParents(targetFolder);
        if (!this.deferredFolderDeletes.has(targetFolder)) {
          this.opts.onSyncActivity?.(`Deleted folder ${targetFolder} (remote)`);
        }
        return;
      }

      this.deferredFolderDeletes.delete(folderPath);
      // A delayed create can arrive before the local rename is flushed.
      // Record its identity below without recreating the source on disk.
      const pendingMove = !localOldPath && (await this.opts.store.listOps()).some(
        (op) => op.kind === "rename" && op.oldPath === localPath && isFolderMarkerPath(op.path)
      );
      const prevMarkerPath =
        localOldPath && isFolderMarkerPath(localOldPath)
          ? localOldPath
          : tracked && isFolderMarkerPath(tracked.path) && tracked.path !== localPath
            ? tracked.path
            : null;

      if (prevMarkerPath) {
        const oldFolder = fromFolderMarkerPath(prevMarkerPath);
        await this.withSuppressed(prevMarkerPath, async () => {
          await this.withSuppressed(localPath, async () => {
            await this.opts.vaultFs.renameFolder(oldFolder, folderPath);
          });
        });
      } else if (!pendingMove) {
        await this.withSuppressed(localPath, async () => {
          await this.opts.vaultFs.mkdir(folderPath);
        });
      }

      await this.opts.store.putFile({
        fileId: event.fileId,
        path: localPath,
        version: event.version,
        sha256: event.sha256,
        size: event.size,
        mtime: event.mtime,
        deleted: false
      });
      this.opts.onSyncActivity?.(`Synced folder ${folderPath}`);
      return;
    }

    if (!event.deleted && event.action!=="delete" && this.canDefer(localPath)
        && (!tracked || tracked.deferred || tracked.deleted)
        && !(await this.opts.vaultFs.exists(localPath))
        && (!localOldPath || !(await this.opts.vaultFs.exists(localOldPath)))) {
      await this.opts.store.putFile({fileId:event.fileId,path:localPath,version:event.version,
        sha256:event.sha256,size:event.size,mtime:event.mtime,deleted:false,deferred:true});
      this.opts.onCacheChange?.();
      return;
    }

    if (event.deleted || event.action === "delete") {
      if (tracked?.deferred) {
        await this.opts.store.putFile({...tracked,version:event.version,deleted:true,deferred:false});
        this.opts.onCacheChange?.();
        return;
      }
      const targetPath = tracked?.path ?? localPath;
      await this.withSuppressed(targetPath, async () => {
        await this.opts.vaultFs.remove(targetPath);
      });
      await this.opts.store.putFile({
        fileId: event.fileId,
        path: localPath,
        version: event.version,
        sha256: event.sha256,
        size: 0,
        mtime: event.mtime,
        deleted: true
      });
      await this.retryDeletedParents(targetPath);
      this.opts.onSyncActivity?.(`Deleted ${targetPath} (remote)`);
      return;
    }

    if (event.action === "rename" && localOldPath && (await this.opts.vaultFs.exists(localOldPath))) {
      await this.withSuppressed(localOldPath, async () => {
        await this.withSuppressed(localPath, async () => {
          await this.opts.vaultFs.rename(localOldPath, localPath);
        });
      });
    }

    // Download & verify blob integrity
    const remoteBytes = await this.opts.transport.getBlob(this.opts.vaultId, event.sha256);
    if (!this.opts.isE2EEEnabled?.()) {
      const actualSha = await sha256Hex(remoteBytes);
      if (actualSha !== event.sha256) {
        throw new Error(`Blob integrity check failed for ${localPath}`);
      }
    }

    // Check if local file has unpushed edits before overwriting
    const localMeta = await this.opts.vaultFs.getFileMeta(localPath);
    if (localMeta && localMeta.sha256 !== event.sha256 && (!tracked || localMeta.sha256 !== tracked.sha256)) {
      const localBytes = await this.opts.vaultFs.readBinary(localPath);
      if (isMergeableTextPath(localPath) && tracked?.baseText !== undefined) {
        const merge = threeWayMerge(tracked.baseText, decodeUtf8(localBytes), decodeUtf8(remoteBytes));
        if (!merge.hasConflict) {
          const mergedBytes = encodeUtf8(merge.merged);
          await this.withSuppressed(localPath, async () => {
            await this.opts.vaultFs.writeBinary(localPath, mergedBytes);
          });
          await this.opts.store.putFile({
            fileId: event.fileId,
            path: localPath,
            version: event.version,
            sha256: event.sha256,
            size: event.size,
            mtime: event.mtime,
            deleted: false,
            baseText: decodeUtf8(remoteBytes)
          });
          await this.enqueueUpsert(localPath, true);
          return;
        }
      }

      const conflictPath = buildConflictCopyPath(localPath, this.opts.deviceName);
      await this.withSuppressed(conflictPath, async () => {
        await this.opts.vaultFs.writeBinary(conflictPath, localBytes);
      });
      this.opts.onConflict?.(localPath, conflictPath);
    }

    await this.withSuppressed(localPath, async () => {
      await this.opts.vaultFs.writeBinary(localPath, remoteBytes);
    });

    await this.opts.store.putFile({
      fileId: event.fileId,
      path: localPath,
      version: event.version,
      sha256: event.sha256,
      size: event.size,
      mtime: event.mtime,
      deleted: false,
      cachedAt: tracked?.cachedAt,
      localHash: this.opts.isE2EEEnabled?.() ? await sha256Hex(remoteBytes) : undefined,
      baseText: isMergeableTextPath(localPath) ? decodeUtf8(remoteBytes) : undefined
    });
    this.opts.onSyncActivity?.(`Synced ${localPath} (v${event.version})`);
  }

  private async advanceSeq(seq: number): Promise<void> {
    const current = await this.opts.store.getLastSeq(this.opts.vaultId);
    if (seq > current) {
      await this.opts.store.setLastSeq(this.opts.vaultId, seq);
    }
  }

  private async withSuppressed(path: string, fn: () => Promise<void>): Promise<void> {
    const norm = normalizeVaultPath(path);
    // Keep suppression active briefly after adapter write/mkdir/rmdir so delayed Obsidian vault events don't echo back
    this.suppressedPaths.set(norm, Date.now() + 60_000);
    try {
      await fn();
    } finally {
      this.suppressedPaths.set(norm, Date.now() + 400);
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
