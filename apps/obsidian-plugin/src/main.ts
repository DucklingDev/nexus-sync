import type { WSSyncChangePayload } from "@nexus/protocol";
import type { NexusSDK, NexusFileCache } from "@nexus/sdk";
import { Notice, Platform, Plugin, TFile, TFolder } from "obsidian";
import { DEFAULT_ENV_SYNC_CONFIG, EnvSyncMapper } from "./config/env-sync";
import { DEFAULT_SETTINGS, type NexusSyncSettings } from "./config/settings";
import { detectDevicePlatform } from "./devices/platform";
import {
  PluginDistributionManager,
  createObsidianPluginHost
} from "./plugins/manager";
import { type FullRestoreReport, FullVaultRecovery } from "./recovery/restore";
import { createNexusRuntime } from "./sdk/runtime";
import { E2EESyncTransport } from "./security/e2ee-transport";
import { IndexedDBSyncStateStore, type SyncStateStore } from "./storage/sync-state-store";
import { VaultFileSystem } from "./storage/vault-fs";
import { SyncEngine } from "./sync/engine";
import { NexusHttpClient } from "./transport/http-client";
import { type ConnectionState, NexusWSClient } from "./transport/ws-client";
import { NexusSyncSettingTab } from "./ui/settings-tab";
import { NexusStatusBar } from "./ui/status-bar";

export default class NexusSyncPlugin extends Plugin {
  settings: NexusSyncSettings = { ...DEFAULT_SETTINGS };
  vaultFs!: VaultFileSystem;
  httpClient!: NexusHttpClient;
  wsClient!: NexusWSClient;
  syncStore: SyncStateStore | null = null;
  syncEngine: SyncEngine | null = null;
  pluginManager!: PluginDistributionManager;
  vaultRecovery: FullVaultRecovery | null = null;
  sdk!: NexusSDK;

  private statusBar: NexusStatusBar | null = null;
  private connectionState: ConnectionState = "disconnected";
  private debounceTimer: number | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();

    this.vaultFs = VaultFileSystem.fromObsidianAdapter(this.app.vault.adapter);
    this.httpClient = new NexusHttpClient(
      () => this.settings.serverUrl,
      () => this.settings.deviceToken
    );

    this.pluginManager = new PluginDistributionManager({
      platform: detectDevicePlatform(),
      vaultFs: this.vaultFs,
      transport: this.httpClient,
      host: createObsidianPluginHost(this.app),
      getTrustedPublicKey: () => this.settings.trustedPublisherPublicKey,
      selfPluginId: this.manifest.id,
      onNotice: (msg) => new Notice(msg, 6000)
    });
    this.initSyncEngine();

    // Expose unified Nexus SDK to all downstream plugins (Trading, English, AI, Dashboard, etc.)
    this.sdk = createNexusRuntime({
      version: this.manifest.version,
      platform: detectDevicePlatform(),
      vaultFs: this.vaultFs,
      getDeviceId: () => this.settings.deviceId,
      getDeviceName: () => this.settings.deviceName,
      isAuthenticated: () => Boolean(this.settings.deviceToken),
      listDevices: () => this.httpClient.listDevices(),
      syncNow: () => this.syncNow(),
      getConnectionState: () => this.connectionState,
      onStorageWrite: async (path) => {
        if (this.syncEngine) {
          await this.syncEngine.enqueueUpsert(path);
          this.scheduleFlush();
        }
      },
      onStorageDelete: async (path) => {
        if (this.syncEngine) {
          await this.syncEngine.enqueueDelete(path);
          this.scheduleFlush();
        }
      }
    });
    this.publishSDK();

    this.wsClient = new NexusWSClient({
      getServerUrl: () => this.settings.serverUrl,
      getToken: () => this.settings.deviceToken,
      getDeviceId: () => this.settings.deviceId,
      getPluginVersion: () => this.manifest.version,
      getVaultName: () => this.app.vault.getName(),
      onStateChange: (state, onlineDevices) => {
        this.connectionState = state;
        this.statusBar?.update(state, onlineDevices);
        if (state === "connected") {
          void this.syncNow();
          if (this.settings.autoSyncPlugins) {
            void this.reconcilePlugins();
          }
        }
      },
      onMessage: (msg) => {
        if (msg.type === "sync.change" && msg.payload) {
          const payload = msg.payload as WSSyncChangePayload;
          void this.syncEngine?.handleRealtimeEvent(payload.event).then(() => {
            const p = payload.event?.path ?? "";
            const m = p.match(/^__env\/global\/nexus-data\/([^/]+)\/([^/]+)\.json$/);
            if (m && this.sdk) {
              this.sdk.events.emit("storage:changed", {
                namespace: m[1],
                key: m[2],
                action: payload.event.deleted ? "delete" : "set"
              });
            }
          });
        } else if (msg.type === "plugin.update" && this.settings.autoSyncPlugins) {
          void this.reconcilePlugins();
        }
      }
    });

    const statusBarEl = this.addStatusBarItem();
    this.statusBar = new NexusStatusBar(statusBarEl, () => {
      new Notice(`Nexus Sync 状态: ${this.connectionState}`);
    });

    this.registerVaultWatchers();
    if (Platform.isMobile) {
      // Mobile timers may be suspended before the normal debounce fires.
      // Drain only persisted operations, preserving the bulk-delete guard.
      this.registerDomEvent(document, "visibilitychange", () => {
        if (this.connectionState === "connected") {
          void this.syncEngine?.flushOutbox().catch(err => console.error("[Nexus Sync] mobile flush failed", err));
        }
      });
    }
    this.addSettingTab(new NexusSyncSettingTab(this.app, this));

    this.addCommand({
      id: "nexus-sync-reconnect",
      name: "Reconnect to Nexus Server",
      callback: () => this.reconnect()
    });

    this.addCommand({
      id: "nexus-sync-now",
      name: "Sync vault now",
      callback: () => void this.syncNow()
    });

    this.addCommand({
      id: "nexus-sync-plugins",
      name: "Check and sync private plugins",
      callback: () => void this.reconcilePlugins()
    });

    this.addCommand({
      id: "nexus-sync-full-restore",
      name: "Restore complete vault and environment",
      callback: () => void this.restoreCompleteEnvironment()
    });

    this.app.workspace.onLayoutReady(()=>{
      if (window.__NEXUS_SDK__===this.sdk && this.settings.autoConnect && this.settings.deviceToken) this.wsClient.connect();
    });
  }

  onunload(): void {
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
    }
    if (window.__NEXUS_SDK__ === this.sdk) {
      delete window.__NEXUS_SDK__;
    }
    this.wsClient?.disconnect();
  }

  private deferPolicies = new Set<(path: string) => boolean>();

  private publishSDK(): void {
    const engine = () => {
      if (!this.syncEngine || window.__NEXUS_SDK__ !== this.sdk) throw Error("请先连接 Nexus Sync");
      return this.syncEngine;
    };
    const fileCache: NexusFileCache = {
      register: (fn) => {
        this.deferPolicies.add(fn);
        return () => {
          this.deferPolicies.delete(fn);
        };
      },
      list: () => engine().cacheFiles(),
      download: (path) => engine().download(path),
      release: (paths) => engine().release(paths)
    };
    window.__NEXUS_SDK__ = Object.assign(this.sdk,{fileCache});
    window.dispatchEvent(new Event("nexus-sdk-ready"));
  }

  private initSyncEngine(): void {
    if (!this.settings.deviceId) {
      this.syncEngine = null;
      this.vaultRecovery = null;
      return;
    }
    const vaultId = this.app.vault.getName();
    const platform = detectDevicePlatform();
    const envMapper = new EnvSyncMapper(platform, () => this.settings.envSync, this.manifest.id);
    this.syncStore = new IndexedDBSyncStateStore(`nexus-sync-${vaultId}`);
    const syncTransport = new E2EESyncTransport(
      this.httpClient,
      () => this.settings.e2eePassphrase
    );
    this.syncEngine = new SyncEngine({
      vaultId,
      deviceId: this.settings.deviceId,
      deviceName: this.settings.deviceName || "Obsidian Device",
      vaultFs: this.vaultFs,
      store: this.syncStore,
      deferContent: (path) => {
        for (const fn of this.deferPolicies) {
          if (fn(path)) return true;
        }
        return false;
      },
      activeFiles:()=>this.httpClient.activeFiles(vaultId),
      onCacheChange:()=>this.sdk?.events.emit("cache:changed",{}),
      onCacheCollision:path=>{new Notice("本地文件与仅云端附件重名，请先修改本地文件名："+path)},
      transport: syncTransport,
      envMapper,
      isE2EEEnabled: () => Boolean(this.settings.e2eePassphrase.trim()),
      onConflict: (origPath, conflictPath) => {
        new Notice(`Nexus Sync 冲突：已保留远程版本 ${origPath}，本地副本已保存为 ${conflictPath}`, 10_000);
      },
      onBulkDeleteBlocked: (count) => {
        new Notice(`Nexus Sync 批量删除保护：检测到 ${count} 个删除操作，已暂停同步以保护数据。`, 10_000);
      }
    });
    if (this.pluginManager) {
      this.vaultRecovery = new FullVaultRecovery(
        vaultId,
        this.syncStore,
        this.syncEngine,
        this.pluginManager
      );
    }
  }

  private registerVaultWatchers(): void {
    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (!this.syncEngine) return;
        if (file instanceof TFile) {
          void this.syncEngine.enqueueUpsert(file.path).then(() => this.scheduleFlush());
        } else if (file instanceof TFolder && file.path && file.path !== "/") {
          const baseName = file.name.trim();
          const isDefaultUntitled = /^(未命名|Untitled)(\s+\d+)?$/i.test(baseName);
          void this.syncEngine
            .enqueueFolderCreate(file.path)
            .then(() => this.scheduleFlush(isDefaultUntitled ? 3000 : 500));
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (file instanceof TFile && this.syncEngine) {
          void this.syncEngine.enqueueUpsert(file.path).then(() => this.scheduleFlush());
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (!this.syncEngine) return;
        if (file instanceof TFile) {
          void this.syncEngine.enqueueDelete(file.path).then(() => this.scheduleFlush());
        } else if (file instanceof TFolder && file.path && file.path !== "/") {
          void this.syncEngine.enqueueFolderDelete(file.path).then(() => this.scheduleFlush());
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (!this.syncEngine) return;
        if (file instanceof TFile) {
          void this.syncEngine.enqueueRename(oldPath, file.path).then(() => this.scheduleFlush());
        } else if (file instanceof TFolder && file.path && file.path !== "/") {
          void this.syncEngine.enqueueFolderRename(oldPath, file.path).then(() => this.scheduleFlush());
        }
      })
    );
  }

  private scheduleFlush(delayMs = 500): void {
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = null;
      if (this.connectionState === "connected") {
        void this.syncEngine?.flushOutbox();
      }
    }, delayMs);
  }

  async syncNow(): Promise<void> {
    if (!this.syncEngine || !this.settings.deviceToken) return;
    try {
      await this.syncEngine.syncAll();
      this.sdk.events.emit("sync:complete",{});
    } catch (err) {
      console.error("[Nexus Sync] syncAll failed:", err);
    }
  }

  async reconcilePlugins(): Promise<void> {
    if (!this.settings.deviceToken) return;
    try {
      await this.pluginManager.reconcile();
    } catch (err) {
      console.error("[Nexus Sync] reconcilePlugins failed:", err);
    }
  }

  async restoreCompleteEnvironment(): Promise<FullRestoreReport | null> {
    if (!this.vaultRecovery || !this.settings.deviceToken) {
      new Notice("请先注册并连接 Nexus Server");
      return null;
    }
    try {
      const report = await this.vaultRecovery.restoreCompleteEnvironment();
      new Notice(
        `完整环境恢复完成：拉取 ${report.filesPulled} 条变更，安装 ${report.pluginSummary.installed.length} 个插件，更新 ${report.pluginSummary.updated.length} 个插件`,
        8000
      );
      return report;
    } catch (err) {
      new Notice(`环境恢复失败: ${String(err)}`);
      return null;
    }
  }

  async registerCurrentDevice(bootstrapSecret: string): Promise<void> {
    const res = await this.httpClient.registerDevice({
      bootstrapSecret,
      deviceName: this.settings.deviceName || "Obsidian Device",
      platform: detectDevicePlatform(),
      pluginVersion: this.manifest.version
    });

    this.settings.deviceId = res.device.id;
    this.settings.deviceToken = res.token;
    await this.saveSettings();
    this.initSyncEngine();

    // Expose unified Nexus SDK to all downstream plugins (Trading, English, AI, Dashboard, etc.)
    this.sdk = createNexusRuntime({
      version: this.manifest.version,
      platform: detectDevicePlatform(),
      vaultFs: this.vaultFs,
      getDeviceId: () => this.settings.deviceId,
      getDeviceName: () => this.settings.deviceName,
      isAuthenticated: () => Boolean(this.settings.deviceToken),
      listDevices: () => this.httpClient.listDevices(),
      syncNow: () => this.syncNow(),
      getConnectionState: () => this.connectionState,
      onStorageWrite: async (path) => {
        if (this.syncEngine) {
          await this.syncEngine.enqueueUpsert(path);
          this.scheduleFlush();
        }
      },
      onStorageDelete: async (path) => {
        if (this.syncEngine) {
          await this.syncEngine.enqueueDelete(path);
          this.scheduleFlush();
        }
      }
    });
    this.publishSDK();
    this.reconnect();
  }

  reconnect(): void {
    this.wsClient.disconnect();
    this.wsClient.connect();
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as Partial<NexusSyncSettings> | null;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(loaded ?? {}),
      envSync: {
        ...DEFAULT_ENV_SYNC_CONFIG,
        ...(loaded?.envSync ?? {})
      }
    };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
