import type { WSSyncChangePayload } from "@nexus/protocol";
import { Notice, Plugin, TFile } from "obsidian";
import { DEFAULT_SETTINGS, type NexusSyncSettings } from "./config/settings";
import { detectDevicePlatform } from "./devices/platform";
import {
  PluginDistributionManager,
  createObsidianPluginHost
} from "./plugins/manager";
import { IndexedDBSyncStateStore } from "./storage/sync-state-store";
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
  syncEngine: SyncEngine | null = null;
  pluginManager!: PluginDistributionManager;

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

    this.initSyncEngine();
    this.pluginManager = new PluginDistributionManager({
      platform: detectDevicePlatform(),
      vaultFs: this.vaultFs,
      transport: this.httpClient,
      host: createObsidianPluginHost(this.app),
      getTrustedPublicKey: () => this.settings.trustedPublisherPublicKey,
      selfPluginId: this.manifest.id,
      onNotice: (msg) => new Notice(msg, 6000)
    });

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
          void this.syncEngine?.handleRealtimeEvent(payload.event);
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

    if (this.settings.autoConnect && this.settings.deviceToken) {
      this.wsClient.connect();
    }
  }

  onunload(): void {
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
    }
    this.wsClient?.disconnect();
  }

  private initSyncEngine(): void {
    if (!this.settings.deviceId) {
      this.syncEngine = null;
      return;
    }
    const vaultId = this.app.vault.getName();
    this.syncEngine = new SyncEngine({
      vaultId,
      deviceId: this.settings.deviceId,
      deviceName: this.settings.deviceName || "Obsidian Device",
      vaultFs: this.vaultFs,
      store: new IndexedDBSyncStateStore(`nexus-sync-${vaultId}`),
      transport: this.httpClient,
      onConflict: (origPath, conflictPath) => {
        new Notice(`Nexus Sync 冲突：已保留远程版本 ${origPath}，本地副本已保存为 ${conflictPath}`, 10_000);
      },
      onBulkDeleteBlocked: (count) => {
        new Notice(`Nexus Sync 批量删除保护：检测到 ${count} 个删除操作，已暂停同步以保护数据。`, 10_000);
      }
    });
  }

  private registerVaultWatchers(): void {
    this.registerEvent(
      this.app.vault.on("create", (file) => {
        if (file instanceof TFile && this.syncEngine) {
          void this.syncEngine.enqueueUpsert(file.path).then(() => this.scheduleFlush());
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
        if (file instanceof TFile && this.syncEngine) {
          void this.syncEngine.enqueueDelete(file.path).then(() => this.scheduleFlush());
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (file instanceof TFile && this.syncEngine) {
          void this.syncEngine.enqueueRename(oldPath, file.path).then(() => this.scheduleFlush());
        }
      })
    );
  }

  private scheduleFlush(): void {
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = null;
      if (this.connectionState === "connected") {
        void this.syncEngine?.flushOutbox();
      }
    }, 500);
  }

  async syncNow(): Promise<void> {
    if (!this.syncEngine || !this.settings.deviceToken) return;
    try {
      await this.syncEngine.syncAll();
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
    this.reconnect();
  }

  reconnect(): void {
    this.wsClient.disconnect();
    this.wsClient.connect();
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as Partial<NexusSyncSettings> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...(loaded ?? {}) };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
