export const PROTOCOL_VERSION = 1;

export type DevicePlatform = "macos" | "windows" | "linux" | "android" | "ios";

export interface DeviceInfo {
  id: string;
  name: string;
  platform: DevicePlatform;
  pluginVersion: string;
  online: boolean;
  lastSeenAt: string;
  createdAt: string;
}

export interface RegisterDeviceRequest {
  bootstrapSecret: string;
  deviceName: string;
  platform: DevicePlatform;
  pluginVersion: string;
}

export interface RegisterDeviceResponse {
  device: DeviceInfo;
  token: string;
}

export interface HealthResponse {
  status: "ok";
  protocolVersion: number;
  serverTime: string;
}

export type WSMessageType =
  | "hello"
  | "welcome"
  | "ping"
  | "pong"
  | "device.status"
  | "sync.change"
  | "plugin.update"
  | "error";

export interface WSMessage<T = unknown> {
  type: WSMessageType;
  id?: string;
  ts: number;
  payload?: T;
}

export interface WSHelloPayload {
  protocolVersion: number;
  deviceId: string;
  pluginVersion: string;
  vaultName: string;
}

export interface WSWelcomePayload {
  protocolVersion: number;
  deviceId: string;
  serverTime: string;
  onlineDevices: number;
}

export interface WSErrorPayload {
  code: string;
  message: string;
}

export interface FileEntryMeta {
  path: string;
  size: number;
  mtime: number;
  sha256: string;
}

// --- V0.2 Sync Protocol ---

export type SyncEventAction = "upsert" | "rename" | "delete";

export interface VaultInfo {
  id: string;
  name: string;
  createdAt: string;
}

export interface RemoteFileRecord {
  fileId: string;
  vaultId: string;
  path: string;
  version: number;
  sha256: string;
  size: number;
  mtime: number;
  deleted: boolean;
  updatedByDeviceId: string;
  updatedAt: string;
}

export interface SyncChangeEvent {
  seq: number;
  vaultId: string;
  fileId: string;
  action: SyncEventAction;
  path: string;
  oldPath?: string;
  version: number;
  sha256: string;
  size: number;
  mtime: number;
  deleted: boolean;
  deviceId: string;
  createdAt: string;
}

export interface SyncChangesResponse {
  vaultId: string;
  latestSeq: number;
  changes: SyncChangeEvent[];
}

export interface PushFileRequest {
  fileId?: string;
  path: string;
  oldPath?: string;
  baseVersion: number;
  sha256: string;
  size: number;
  mtime: number;
  deleted?: boolean;
}

export interface PushFileResponse {
  file: RemoteFileRecord;
  seq: number;
}

export interface PushConflictResponse {
  error: "conflict";
  serverFile: RemoteFileRecord;
}

export interface WSSyncChangePayload {
  vaultId: string;
  event: SyncChangeEvent;
}

// --- V0.3 Private Plugin Registry & Auto-Distribution ---

export type ReleaseChannel = "stable" | "dev";

export interface PluginReleaseMeta {
  pluginId: string;
  name: string;
  description: string;
  author: string;
  version: string;
  channel: ReleaseChannel;
  minAppVersion: string;
  isDesktopOnly: boolean;
  mainJsSha256: string;
  manifestSha256: string;
  stylesCssSha256?: string;
  signatureEd25519: string;
  publicKeyEd25519: string;
  releasedAt: string;
}

export interface PluginDistributionPolicy {
  pluginId: string;
  platform: DevicePlatform;
  enabled: boolean;
  pinnedVersion?: string;
  channel: ReleaseChannel;
}

export interface DesiredPluginState {
  pluginId: string;
  action: "install" | "uninstall";
  allowDowngrade?: boolean;
  release?: PluginReleaseMeta;
}

export interface DesiredPluginsResponse {
  platform: DevicePlatform;
  plugins: DesiredPluginState[];
}

export interface PublishPluginRequest {
  pluginId: string;
  name: string;
  description: string;
  author: string;
  version: string;
  channel: ReleaseChannel;
  minAppVersion: string;
  isDesktopOnly: boolean;
  mainJsBase64: string;
  manifestBase64: string;
  stylesCssBase64?: string;
  signatureEd25519: string;
  publicKeyEd25519: string;
}

export interface RollbackPluginRequest {
  targetVersion: string;
  channel: ReleaseChannel;
}

export interface WSPluginUpdatePayload {
  pluginId: string;
  version: string;
  action: "release" | "rollback" | "policy";
}
