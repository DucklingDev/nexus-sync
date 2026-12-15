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
