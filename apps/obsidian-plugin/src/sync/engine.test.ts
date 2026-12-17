import type {
  PushFileRequest,
  RemoteFileRecord,
  SyncChangeEvent,
  SyncChangesResponse
} from "@nexus/protocol";
import { describe, expect, it } from "vitest";
import { DEFAULT_ENV_SYNC_CONFIG, EnvSyncMapper } from "../config/env-sync.js";
import { MemorySyncStateStore } from "../storage/sync-state-store.js";
import { type CrossPlatformAdapter, VaultFileSystem } from "../storage/vault-fs.js";
import type { PushOutcome, SyncTransport } from "../transport/http-client.js";
import { SyncEngine } from "./engine.js";

class InMemoryAdapter implements CrossPlatformAdapter {
  readonly files = new Map<string, { data: ArrayBuffer; mtime: number }>();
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
    if (!f) throw new Error(`Not found: ${path}`);
    return f.data.slice(0);
  }
  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    this.files.set(path, { data: data.slice(0), mtime: Date.now() });
  }
  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }
  async rmdir(path: string, _recursive: boolean): Promise<void> {
    this.folders.delete(path);
  }
  async rename(oldPath: string, newPath: string): Promise<void> {
    const f = this.files.get(oldPath);
    if (!f) throw new Error(`Not found: ${oldPath}`);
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
      if (!rest.includes("/")) files.push(filePath);
      else folders.add(prefix + rest.split("/")[0]!);
    }
    for (const folderPath of this.folders) {
      if (!folderPath || !folderPath.startsWith(prefix)) continue;
      const rest = folderPath.slice(prefix.length);
      if (!rest) continue;
      folders.add(prefix + rest.split("/")[0]!);
    }
    return { files, folders: Array.from(folders) };
  }
}

class InMemoryServer implements SyncTransport {
  private seq = 0;
  private fileCounter = 0;
  private readonly blobs = new Map<string, ArrayBuffer>();
  private readonly files = new Map<string, RemoteFileRecord>();
  private readonly events: SyncChangeEvent[] = [];

  forDevice(deviceId: string): SyncTransport {
    return {
      putBlob: (v, sha, data) => this.putBlob(v, sha, data),
      getBlob: (v, sha) => this.getBlob(v, sha),
      pushFile: (v, req) => this.pushAs(deviceId, v, req),
      listChanges: (v, since) => this.listChanges(v, since)
    };
  }

  async putBlob(_vaultId: string, sha256: string, data: ArrayBuffer): Promise<void> {
    this.blobs.set(sha256, data.slice(0));
  }

  async getBlob(_vaultId: string, sha256: string): Promise<ArrayBuffer> {
    const b = this.blobs.get(sha256);
    if (!b) throw new Error(`Missing blob ${sha256}`);
    return b.slice(0);
  }

  async pushFile(vaultId: string, payload: PushFileRequest): Promise<PushOutcome> {
    return this.pushAs("default", vaultId, payload);
  }

  private async pushAs(deviceId: string, vaultId: string, req: PushFileRequest): Promise<PushOutcome> {
    let existing = req.fileId ? this.files.get(req.fileId) : undefined;
    if (!existing) {
      for (const f of this.files.values()) {
        if (f.vaultId === vaultId && f.path === req.path && !f.deleted) {
          existing = f;
          break;
        }
      }
    }

    const now = new Date().toISOString();
    if (existing) {
      if (req.baseVersion !== existing.version) {
        return { ok: false, conflict: { error: "conflict", serverFile: { ...existing } } };
      }
      const nextVersion = existing.version + 1;
      const action = req.deleted ? "delete" : req.path !== existing.path ? "rename" : "upsert";
      const oldPath = action === "rename" ? existing.path : undefined;
      const updated: RemoteFileRecord = {
        ...existing,
        path: req.path,
        version: nextVersion,
        sha256: req.sha256,
        size: req.size,
        mtime: req.mtime,
        deleted: Boolean(req.deleted),
        updatedByDeviceId: deviceId,
        updatedAt: now
      };
      this.files.set(updated.fileId, updated);
      const seq = ++this.seq;
      this.events.push({
        seq,
        vaultId,
        fileId: updated.fileId,
        action,
        path: updated.path,
        oldPath,
        version: updated.version,
        sha256: updated.sha256,
        size: updated.size,
        mtime: updated.mtime,
        deleted: updated.deleted,
        deviceId,
        createdAt: now
      });
      return { ok: true, result: { file: updated, seq } };
    }

    const fileId = req.fileId || `f_${++this.fileCounter}`;
    const created: RemoteFileRecord = {
      fileId,
      vaultId,
      path: req.path,
      version: 1,
      sha256: req.sha256,
      size: req.size,
      mtime: req.mtime,
      deleted: Boolean(req.deleted),
      updatedByDeviceId: deviceId,
      updatedAt: now
    };
    this.files.set(fileId, created);
    const seq = ++this.seq;
    this.events.push({
      seq,
      vaultId,
      fileId,
      action: req.deleted ? "delete" : "upsert",
      path: created.path,
      version: 1,
      sha256: created.sha256,
      size: created.size,
      mtime: created.mtime,
      deleted: created.deleted,
      deviceId,
      createdAt: now
    });
    return { ok: true, result: { file: created, seq } };
  }

  async listChanges(vaultId: string, sinceSeq: number): Promise<SyncChangesResponse> {
    const changes = this.events.filter((e) => e.vaultId === vaultId && e.seq > sinceSeq);
    return {
      vaultId,
      latestSeq: this.seq,
      changes
    };
  }
}

const enc = (s: string) => new TextEncoder().encode(s).buffer;
const dec = (b: ArrayBuffer) => new TextDecoder().decode(b);

describe("SyncEngine (V0.2)", () => {
  it("syncs bidirectional edits, auto-merges concurrent offline appends, and creates conflict copy on hard conflict", async () => {
    const server = new InMemoryServer();
    const macFs = new VaultFileSystem(new InMemoryAdapter());
    const phoneFs = new VaultFileSystem(new InMemoryAdapter());
    const conflicts: string[] = [];

    const mac = new SyncEngine({
      vaultId: "Nexus",
      deviceId: "dev-mac",
      deviceName: "Mac mini",
      vaultFs: macFs,
      store: new MemorySyncStateStore(),
      transport: server.forDevice("dev-mac")
    });

    const phone = new SyncEngine({
      vaultId: "Nexus",
      deviceId: "dev-phone",
      deviceName: "vivo X200s",
      vaultFs: phoneFs,
      store: new MemorySyncStateStore(),
      transport: server.forDevice("dev-phone"),
      onConflict: (_orig, copy) => conflicts.push(copy)
    });

    // 1. Mac creates initial note and syncs
    await macFs.writeBinary("notes/ict.md", enc("今天学习 ICT。"));
    await mac.syncAll();

    // 2. Phone pulls initial note
    await phone.syncAll();
    expect(dec(await phoneFs.readBinary("notes/ict.md"))).toBe("今天学习 ICT。");

    // 3. Both devices go offline and append different lines
    await macFs.writeBinary("notes/ict.md", enc("今天学习 ICT。\n复习 FVG 和订单块。"));
    await phoneFs.writeBinary("notes/ict.md", enc("今天学习 ICT。\n晚上复盘 NQ。"));

    // Mac comes online first and pushes v2
    await mac.syncAll();
    // Phone comes online, encounters 409/remote diff, auto-merges cleanly and pushes v3
    await phone.syncAll();
    // Mac pulls merged v3
    await mac.syncAll();

    const expectedMerged = "今天学习 ICT。\n晚上复盘 NQ。\n复习 FVG 和订单块。";
    expect(dec(await phoneFs.readBinary("notes/ict.md"))).toBe(expectedMerged);
    expect(dec(await macFs.readBinary("notes/ict.md"))).toBe(expectedMerged);
    expect(conflicts).toHaveLength(0);

    // 4. Hard conflict on the exact same line -> creates conflict copy instead of data loss
    await macFs.writeBinary("notes/ict.md", enc("Mac 改写了第一行"));
    await mac.syncAll();
    await phoneFs.writeBinary("notes/ict.md", enc("Phone 改写了同一行"));
    await phone.syncAll();

    expect(conflicts).toHaveLength(1);
    expect(dec(await phoneFs.readBinary("notes/ict.md"))).toBe("Mac 改写了第一行");
    expect(dec(await phoneFs.readBinary(conflicts[0]!))).toBe("Phone 改写了同一行");
  });

  it("blocks bulk delete propagation above threshold", async () => {
    const server = new InMemoryServer();
    const fs = new VaultFileSystem(new InMemoryAdapter());
    const store = new MemorySyncStateStore();
    let blockedCount = 0;

    const engine = new SyncEngine({
      vaultId: "Nexus",
      deviceId: "dev-mac",
      deviceName: "Mac",
      vaultFs: fs,
      store,
      transport: server.forDevice("dev-mac"),
      bulkDeleteThreshold: 2,
      onBulkDeleteBlocked: (n) => {
        blockedCount = n;
      }
    });

    await fs.writeBinary("a.md", enc("a"));
    await fs.writeBinary("b.md", enc("b"));
    await fs.writeBinary("c.md", enc("c"));
    await engine.syncAll();

    // Simulate accidental mass deletion
    await fs.remove("a.md");
    await fs.remove("b.md");
    await fs.remove("c.md");
    await engine.syncAll();

    expect(blockedCount).toBe(3);
  });

  function folderDevices() {
    const server = new InMemoryServer();
    const phoneFs = new VaultFileSystem(new InMemoryAdapter());
    const macFs = new VaultFileSystem(new InMemoryAdapter());
    const transport = server.forDevice("phone");
    const phone = new SyncEngine({
      vaultId: "Nexus", deviceId: "phone", deviceName: "Phone", vaultFs: phoneFs,
      store: new MemorySyncStateStore(), transport
    });
    const mac = new SyncEngine({
      vaultId: "Nexus", deviceId: "mac", deviceName: "Mac", vaultFs: macFs,
      store: new MemorySyncStateStore(), transport: server.forDevice("mac")
    });
    return { server, phone, phoneFs, mac, macFs, transport };
  }

  it.each(["ordinary", "immediate", "rename", "scan", "nested", "upload", "rename-upload", "rapid"])(
    "propagates a phone folder deletion to Mac during %s",
    async (phase) => {
      const { phone, phoneFs, mac, macFs, transport } = folderDevices();
      const remove = async (path: string) => {
        expect(await phoneFs.rmdirIfEmpty(path)).toBe(true);
        await phone.enqueueFolderDelete(path);
      };
      if (phase === "immediate") {
        await macFs.mkdir("原名");
        await mac.syncAll();
        await phone.pullChanges();
      } else {
        await phoneFs.mkdir(phase === "nested" ? "原名/子目录" : "原名");
        if (phase === "upload" || phase === "rename-upload") {
          const push = transport.pushFile;
          transport.pushFile = async (v, request) => {
            transport.pushFile = push;
            if (phase === "rename-upload") {
              await phoneFs.renameFolder("原名", "新名");
              await phone.enqueueFolderRename("原名", "新名");
              await remove("新名");
            } else await remove("原名");
            return push(v, request);
          };
        }
        await phone.syncAll();
        await mac.pullChanges();
      }
      if (phase === "rename" || phase === "scan" || phase === "rapid") {
        await phoneFs.renameFolder("原名", "新名");
        const rename = phone.enqueueFolderRename("原名", "新名");
        if (phase !== "rapid") await rename;
        await remove("新名");
        await rename;
      } else if (phase === "nested") {
        await phoneFs.rmdirIfEmpty("原名/子目录");
        await remove("原名");
        await phone.enqueueFolderDelete("原名/子目录");
      } else if (phase !== "upload" && phase !== "rename-upload") {
        await remove("原名");
      }
      if (phase === "scan") await phone.syncAll();
      else await phone.flushOutbox();
      await mac.pullChanges();
      expect(await macFs.listFoldersRecursive("")).toEqual([]);
      await mac.syncAll();
      await phone.syncAll();
      expect(await phoneFs.listFoldersRecursive("")).toEqual([]);
    }
  );

  it("syncs a move into mobile trash via realtime events", async () => {
    const { server, phone, phoneFs, mac, macFs } = folderDevices();
    await phoneFs.mkdir("工作");
    await phone.syncAll();
    await mac.pullChanges();
    await phoneFs.renameFolder("工作", ".trash/工作");
    await phone.enqueueFolderRename("工作", ".trash/工作");
    await phone.flushOutbox();
    const events = (await server.listChanges("Nexus", 1)).changes;
    expect(events).toHaveLength(1);
    expect(events[0]?.deleted).toBe(true);
    await mac.handleRealtimeEvent(events[0]!);
    expect(await macFs.folderExists("工作")).toBe(false);
    expect(await phoneFs.folderExists(".trash/工作")).toBe(true);
  });

  it("retries an empty parent when child deletion arrives in a later batch", async () => {
    const { phone, phoneFs, mac, macFs } = folderDevices();
    await phoneFs.mkdir("工作/子目录");
    await phone.syncAll();
    await mac.pullChanges();
    await phoneFs.rmdirIfEmpty("工作/子目录");
    await phoneFs.rmdirIfEmpty("工作");
    await phone.enqueueFolderDelete("工作");
    await phone.flushOutbox();
    await mac.pullChanges();
    expect(await macFs.folderExists("工作/子目录")).toBe(true);
    await phone.enqueueFolderDelete("工作/子目录");
    await phone.flushOutbox();
    await mac.pullChanges();
    expect(await macFs.folderExists("工作")).toBe(false);
  });

  it("keeps a recreated folder when a stale delete is queued", async () => {
    const { phone, phoneFs, mac, macFs } = folderDevices();
    await phoneFs.mkdir("工作");
    await phone.syncAll();
    await mac.pullChanges();
    await phoneFs.rmdirIfEmpty("工作");
    await phone.enqueueFolderDelete("工作");
    await phoneFs.mkdir("工作");
    await phone.enqueueFolderCreate("工作");
    await phone.flushOutbox();
    await mac.pullChanges();
    expect(await macFs.folderExists("工作")).toBe(true);
  });

  it.each(["upload", "pull", "scan", "nonempty"])("keeps folder renames across %s", async (phase) => {
    const { phone, phoneFs, mac, macFs, transport } = folderDevices();
    const rename = async () => {
      await phoneFs.renameFolder("未命名", "工作");
      await phone.enqueueFolderRename("未命名", "工作");
    };
    if (phase === "pull" || phase === "nonempty") {
      await macFs.mkdir("未命名");
      if (phase === "nonempty") await macFs.writeBinary("未命名/note.md", enc("keep"));
      await mac.syncAll();
    }
    await phoneFs.mkdir("未命名");
    await phone.enqueueFolderCreate("未命名");
    if (phase === "upload") {
      const push = transport.pushFile;
      transport.pushFile = async (vault, request) => {
        transport.pushFile = push;
        await rename();
        return push(vault, request);
      };
      await phone.flushOutbox();
      await phone.flushOutbox();
    } else {
      if (phase === "scan") await phone.flushOutbox();
      await rename();
      await phone.syncAll();
    }
    await mac.syncAll();
    await phone.syncAll();
    for (const fs of [phoneFs, macFs]) {
      if (phase === "nonempty") {
        expect(await fs.folderExists("工作")).toBe(true);
        expect(await fs.readBinary("未命名/note.md")).toEqual(enc("keep"));
      } else {
        expect(await fs.listFoldersRecursive("")).toEqual(["工作"]);
      }
    }
  });

  it("syncs empty folders across devices (create, nested, rename, delete, and safe non-empty delete)", async () => {
    const server = new InMemoryServer();
    const macAdapter = new InMemoryAdapter();
    const phoneAdapter = new InMemoryAdapter();
    const macFs = new VaultFileSystem(macAdapter);
    const phoneFs = new VaultFileSystem(phoneAdapter);

    const macEnv = new EnvSyncMapper("macos", () => DEFAULT_ENV_SYNC_CONFIG);
    const phoneEnv = new EnvSyncMapper("android", () => DEFAULT_ENV_SYNC_CONFIG);

    const mac = new SyncEngine({
      vaultId: "Nexus",
      deviceId: "dev-mac",
      deviceName: "Mac",
      vaultFs: macFs,
      store: new MemorySyncStateStore(),
      transport: server.forDevice("dev-mac"),
      envMapper: macEnv
    });

    const phone = new SyncEngine({
      vaultId: "Nexus",
      deviceId: "dev-phone",
      deviceName: "Phone",
      vaultFs: phoneFs,
      store: new MemorySyncStateStore(),
      transport: server.forDevice("dev-phone"),
      envMapper: phoneEnv
    });

    // Legacy v1.0.0 EnvSyncMapper safely ignores folder marker paths instead of writing __dir__ to disk
    expect(phoneEnv.toLocalPath("__env/global/nexus-dirs/222")).toBeNull();

    // 1. Mac creates empty top-level and nested folders
    await macFs.mkdir("学习资料");
    await macFs.mkdir("项目/2026/Q4");
    await mac.syncAll();

    // 2. Phone pulls and gets all empty folders without any hidden files
    await phone.syncAll();
    expect(await phoneFs.folderExists("学习资料")).toBe(true);
    expect(await phoneFs.folderExists("项目/2026/Q4")).toBe(true);
    expect(await phoneFs.listFilesRecursive("")).toEqual([]);

    // 3. Mac renames empty folder
    await macFs.rmdirIfEmpty("学习资料");
    await macFs.mkdir("知识库");
    await mac.enqueueFolderRename("学习资料", "知识库");
    await mac.flushOutbox();

    await phone.syncAll();
    expect(await phoneFs.folderExists("知识库")).toBe(true);
    expect(await phoneFs.folderExists("学习资料")).toBe(false);

    // 4. Mac deletes empty folder
    await macFs.rmdirIfEmpty("知识库");
    await mac.enqueueFolderDelete("知识库");
    await mac.flushOutbox();

    await phone.syncAll();
    expect(await phoneFs.folderExists("知识库")).toBe(false);

    // 5. Safe non-empty protection: Phone adds a file in 项目/2026/Q4 while Mac deletes empty 项目/2026/Q4
    await phoneFs.writeBinary("项目/2026/Q4/plan.md", enc("keep me"));
    await macFs.rmdirIfEmpty("项目/2026/Q4");
    await mac.enqueueFolderDelete("项目/2026/Q4");
    await mac.flushOutbox();

    await phone.pullChanges();
    expect(await phoneFs.folderExists("项目/2026/Q4")).toBe(true);
    expect(dec(await phoneFs.readBinary("项目/2026/Q4/plan.md"))).toBe("keep me");

    // 6. Fast create "未命名" -> rename to "222" before flush coalesces cleanly without leaving "未命名"
    await phoneFs.mkdir("未命名");
    await phone.enqueueFolderCreate("未命名");
    await phoneFs.rmdirIfEmpty("未命名");
    await phoneFs.mkdir("222");
    await phone.enqueueFolderRename("未命名", "222");
    await phone.flushOutbox();

    await mac.pullChanges();
    expect(await macFs.folderExists("222")).toBe(true);
    expect(await macFs.folderExists("未命名")).toBe(false);
  });
});

describe("deferred content",()=>{
  async function pair(){
    const server=new InMemoryServer();
    const macFs=new VaultFileSystem(new InMemoryAdapter());
    const mac=new SyncEngine({vaultId:"Nexus",deviceName:"mac",deviceId:"mac",vaultFs:macFs,store:new MemorySyncStateStore(),transport:server.forDevice("mac")});
    const fs=new VaultFileSystem(new InMemoryAdapter()),store=new MemorySyncStateStore();
    const transport=server.forDevice("phone");
    const reads:string[]=[];
    transport.getBlob=async(v,h)=>{reads.push(h);return server.getBlob(v,h)};
    let lazy=true;
    const start=()=>new SyncEngine({vaultId:"Nexus",deviceId:"phone",deviceName:"phone",vaultFs:fs,store,transport,
      deferContent:p=>lazy&&p.endsWith(".jpg"),activeFiles:async()=>[...server["files"].values()]});
    await macFs.writeBinary("a.jpg",enc("photo"));
    await macFs.writeBinary("note.md",enc("![[a.jpg]]"));
    await mac.syncAll();
    const phone=start();await phone.syncAll();
    return {mac,macFs,fs,store,phone,start,reads,transport,full:()=>{lazy=false}};
  }
  it("only fetches notes, downloads once and survives eviction, restart and late deletes",async()=>{
    const {mac,macFs,fs,store,phone,start,reads}=await pair();
    expect(reads.length).toBe(1);
    expect(await fs.exists("a.jpg")).toBe(false);
    await Promise.all([phone.download("a.jpg"),phone.download("a.jpg")]);
    expect(reads.length).toBe(2);
    expect(await phone.release(["a.jpg","note.md"])).toEqual(["a.jpg"]);
    const fresh=start();
    await fresh.enqueueDelete("a.jpg",true);
    await store.enqueueOp({id:"late",kind:"delete",path:"a.jpg",createdAt:1});
    await fresh.syncAll();await mac.syncAll();
    expect(await fs.exists("a.jpg")).toBe(false);
    expect(dec(await macFs.readBinary("a.jpg"))).toBe("photo");
    await fresh.download("a.jpg");
    await fs.writeBinary("a.jpg",enc("local"));
    expect(await fresh.release(["a.jpg"])).toEqual([]);
    expect(dec(await fs.readBinary("a.jpg"))).toBe("local");
  });
  it("tracks updates, rejects corrupt bytes, and restores the latest content in full mode",async()=>{
    const {mac,macFs,fs,phone,full,transport}=await pair();
    await macFs.writeBinary("a.jpg",enc("v2"));await mac.syncAll();await phone.syncAll();
    const get=transport.getBlob;transport.getBlob=async()=>enc("bad");
    await expect(phone.download("a.jpg")).rejects.toThrow();
    expect(await fs.exists("a.jpg")).toBe(false);
    transport.getBlob=get;full();await phone.syncAll();
    expect(dec(await fs.readBinary("a.jpg"))).toBe("v2");
  });
  it("does not evict a changed server version or overwrite an uncached namesake",async()=>{
    const {mac,macFs,phone,fs,store}=await pair();
    await fs.writeBinary("a.jpg",enc("different"));
    await phone.syncAll();await mac.syncAll();
    expect(dec(await macFs.readBinary("a.jpg"))).toBe("photo");
    expect(dec(await fs.readBinary("a.jpg"))).toBe("different");
    await fs.remove("a.jpg");
    await phone.download("a.jpg");
    await store.enqueueOp({id:"pending",kind:"upsert",path:"a.jpg",createdAt:2});
    expect(await phone.release(["a.jpg"])).toEqual([]);
    await store.removeOp("pending");
    await macFs.writeBinary("a.jpg",enc("cloud update"));await mac.syncAll();
    expect(await phone.release(["a.jpg"])).toEqual([]);
    expect(dec(await fs.readBinary("a.jpg"))).toBe("photo");
  });
  it("applies cloud-only rename and delete without downloading",async()=>{
    const {mac,macFs,phone,reads}=await pair();
    await macFs.rename("a.jpg","b.jpg");await mac.enqueueRename("a.jpg","b.jpg");await mac.flushOutbox();await phone.syncAll();
    expect(await phone.cacheFiles()).toContainEqual(expect.objectContaining({path:"b.jpg",deferred:true}));
    await macFs.remove("b.jpg");await mac.syncAll();await phone.syncAll();
    expect((await phone.cacheFiles()).some(f=>f.path.endsWith(".jpg"))).toBe(false);
    expect(reads).toHaveLength(1);
  });
});
