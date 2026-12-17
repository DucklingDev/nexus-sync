export interface SyncedFileState {
  fileId: string;
  path: string;
  version: number;
  sha256: string;
  size: number;
  mtime: number;
  deleted: boolean;
  /** A live remote file intentionally absent from this device. */
  deferred?: boolean;
  cachedAt?: number;
  localHash?: string;
  /** Last synced UTF-8 text snapshot for 3-way merge on text notes. */
  baseText?: string;
}

export type PendingOpKind = "upsert" | "rename" | "delete";

export interface PendingSyncOp {
  id: string;
  kind: PendingOpKind;
  path: string;
  oldPath?: string;
  fileId?: string;
  createdAt: number;
}

export interface SyncStateStore {
  getLastSeq(vaultId: string): Promise<number>;
  setLastSeq(vaultId: string, seq: number): Promise<void>;
  getFileByPath(path: string): Promise<SyncedFileState | null>;
  getFileById(fileId: string): Promise<SyncedFileState | null>;
  putFile(state: SyncedFileState): Promise<void>;
  deleteFileRecord(fileId: string): Promise<void>;
  listFiles(): Promise<SyncedFileState[]>;
  enqueueOp(op: PendingSyncOp): Promise<void>;
  listOps(): Promise<PendingSyncOp[]>;
  removeOp(id: string): Promise<void>;
}

/**
 * Browser / Obsidian cross-platform IndexedDB store for sync metadata & offline queue.
 */
export class IndexedDBSyncStateStore implements SyncStateStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(private readonly dbName: string) {}

  private open(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(this.dbName, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains("meta")) {
            db.createObjectStore("meta");
          }
          if (!db.objectStoreNames.contains("files")) {
            const store = db.createObjectStore("files", { keyPath: "fileId" });
            store.createIndex("by_path", "path", { unique: false });
          }
          if (!db.objectStoreNames.contains("outbox")) {
            db.createObjectStore("outbox", { keyPath: "id" });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return this.dbPromise;
  }

  private async tx<T>(
    storeName: string,
    mode: IDBTransactionMode,
    fn: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<T> {
    const db = await this.open();
    return new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(storeName, mode);
      const store = transaction.objectStore(storeName);
      const req = fn(store);
      transaction.oncomplete = () => resolve(req.result);
      transaction.onabort = () => reject(transaction.error ?? new Error("Sync state transaction aborted"));
      req.onerror = () => reject(req.error);
    });
  }

  async getLastSeq(vaultId: string): Promise<number> {
    const val = await this.tx<number | undefined>("meta", "readonly", (s) => s.get(`seq:${vaultId}`));
    return typeof val === "number" ? val : 0;
  }

  async setLastSeq(vaultId: string, seq: number): Promise<void> {
    await this.tx("meta", "readwrite", (s) => s.put(seq, `seq:${vaultId}`));
  }

  async getFileByPath(path: string): Promise<SyncedFileState | null> {
    const all = await this.tx<SyncedFileState[]>("files","readonly",s=>s.index("by_path").getAll(path));
    return all.find((f) => f.path === path && !f.deleted) ?? null;
  }

  async getFileById(fileId: string): Promise<SyncedFileState | null> {
    const res = await this.tx<SyncedFileState | undefined>("files", "readonly", (s) => s.get(fileId));
    return res ?? null;
  }

  async putFile(state: SyncedFileState): Promise<void> {
    await this.tx("files", "readwrite", (s) => s.put(state));
  }

  async deleteFileRecord(fileId: string): Promise<void> {
    await this.tx("files", "readwrite", (s) => s.delete(fileId));
  }

  async listFiles(): Promise<SyncedFileState[]> {
    const res = await this.tx<SyncedFileState[]>("files", "readonly", (s) => s.getAll());
    return res ?? [];
  }

  async enqueueOp(op: PendingSyncOp): Promise<void> {
    await this.tx("outbox", "readwrite", (s) => s.put(op));
  }

  async listOps(): Promise<PendingSyncOp[]> {
    const res = await this.tx<PendingSyncOp[]>("outbox", "readonly", (s) => s.getAll());
    return (res ?? []).sort((a, b) => a.createdAt - b.createdAt);
  }

  async removeOp(id: string): Promise<void> {
    await this.tx("outbox", "readwrite", (s) => s.delete(id));
  }
}

/**
 * In-memory implementation for unit tests.
 */
export class MemorySyncStateStore implements SyncStateStore {
  private readonly seqs = new Map<string, number>();
  private readonly files = new Map<string, SyncedFileState>();
  private readonly outbox = new Map<string, PendingSyncOp>();

  async getLastSeq(vaultId: string): Promise<number> {
    return this.seqs.get(vaultId) ?? 0;
  }

  async setLastSeq(vaultId: string, seq: number): Promise<void> {
    this.seqs.set(vaultId, seq);
  }

  async getFileByPath(path: string): Promise<SyncedFileState | null> {
    for (const f of this.files.values()) {
      if (f.path === path && !f.deleted) return { ...f };
    }
    return null;
  }

  async getFileById(fileId: string): Promise<SyncedFileState | null> {
    const f = this.files.get(fileId);
    return f ? { ...f } : null;
  }

  async putFile(state: SyncedFileState): Promise<void> {
    this.files.set(state.fileId, { ...state });
  }

  async deleteFileRecord(fileId: string): Promise<void> {
    this.files.delete(fileId);
  }

  async listFiles(): Promise<SyncedFileState[]> {
    return Array.from(this.files.values()).map((f) => ({ ...f }));
  }

  async enqueueOp(op: PendingSyncOp): Promise<void> {
    this.outbox.set(op.id, { ...op });
  }

  async listOps(): Promise<PendingSyncOp[]> {
    return Array.from(this.outbox.values()).sort((a, b) => a.createdAt - b.createdAt);
  }

  async removeOp(id: string): Promise<void> {
    this.outbox.delete(id);
  }
}
