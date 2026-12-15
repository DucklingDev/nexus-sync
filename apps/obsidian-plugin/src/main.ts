import { Notice, Plugin } from "obsidian";
import { DEFAULT_SETTINGS, type NexusSyncSettings } from "./config/settings";
import { detectDevicePlatform } from "./devices/platform";
import { VaultFileSystem } from "./storage/vault-fs";
import { NexusHttpClient } from "./transport/http-client";
import { type ConnectionState, NexusWSClient } from "./transport/ws-client";
import { NexusSyncSettingTab } from "./ui/settings-tab";
import { NexusStatusBar } from "./ui/status-bar";

export default class NexusSyncPlugin extends Plugin {
  settings: NexusSyncSettings = { ...DEFAULT_SETTINGS };
  vaultFs!: VaultFileSystem;
  httpClient!: NexusHttpClient;
  wsClient!: NexusWSClient;

  private statusBar: NexusStatusBar | null = null;
  private connectionState: ConnectionState = "disconnected";

  async onload(): Promise<void> {
    await this.loadSettings();

    this.vaultFs = VaultFileSystem.fromObsidianAdapter(this.app.vault.adapter);
    this.httpClient = new NexusHttpClient(
      () => this.settings.serverUrl,
      () => this.settings.deviceToken
    );

    this.wsClient = new NexusWSClient({
      getServerUrl: () => this.settings.serverUrl,
      getToken: () => this.settings.deviceToken,
      getDeviceId: () => this.settings.deviceId,
      getPluginVersion: () => this.manifest.version,
      getVaultName: () => this.app.vault.getName(),
      onStateChange: (state, onlineDevices) => {
        this.connectionState = state;
        this.statusBar?.update(state, onlineDevices);
      }
    });

    const statusBarEl = this.addStatusBarItem();
    this.statusBar = new NexusStatusBar(statusBarEl, () => {
      new Notice(`Nexus Sync 状态: ${this.connectionState}`);
    });

    this.addSettingTab(new NexusSyncSettingTab(this.app, this));

    this.addCommand({
      id: "nexus-sync-reconnect",
      name: "Reconnect to Nexus Server",
      callback: () => this.reconnect()
    });

    if (this.settings.autoConnect && this.settings.deviceToken) {
      this.wsClient.connect();
    }
  }

  onunload(): void {
    this.wsClient?.disconnect();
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
