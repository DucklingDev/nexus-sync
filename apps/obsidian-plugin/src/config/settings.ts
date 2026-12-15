export interface NexusSyncSettings {
  serverUrl: string;
  deviceName: string;
  deviceId: string;
  deviceToken: string;
  autoConnect: boolean;
  autoSyncPlugins: boolean;
  trustedPublisherPublicKey: string;
}

export const DEFAULT_SETTINGS: NexusSyncSettings = {
  serverUrl: "http://127.0.0.1:8787",
  deviceName: "My Obsidian Device",
  deviceId: "",
  deviceToken: "",
  autoConnect: true,
  autoSyncPlugins: true,
  trustedPublisherPublicKey: ""
};
