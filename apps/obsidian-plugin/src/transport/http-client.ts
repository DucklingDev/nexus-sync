import type {
  RemoteFileRecord,
  DesiredPluginsResponse,
  DeviceInfo,
  DevicePlatform,
  HealthResponse,
  PushConflictResponse,
  PushFileRequest,
  PushFileResponse,
  RegisterDeviceRequest,
  RegisterDeviceResponse,
  SyncChangesResponse
} from "@nexus/protocol";
import { requestUrl } from "obsidian";

export type PushOutcome =
  | { ok: true; result: PushFileResponse }
  | { ok: false; conflict: PushConflictResponse };

export interface SyncTransport {
  putBlob(vaultId: string, sha256: string, data: ArrayBuffer): Promise<void>;
  getBlob(vaultId: string, sha256: string): Promise<ArrayBuffer>;
  pushFile(vaultId: string, payload: PushFileRequest): Promise<PushOutcome>;
  listChanges(vaultId: string, sinceSeq: number): Promise<SyncChangesResponse>;
}

export interface RegistryTransport {
  getDesiredPlugins(platform: DevicePlatform): Promise<DesiredPluginsResponse>;
  getRegistryBlob(sha256: string): Promise<ArrayBuffer>;
}

export class NexusHttpClient implements SyncTransport, RegistryTransport {
  constructor(
    private readonly getBaseUrl: () => string,
    private readonly getToken: () => string
  ) {}

  private buildUrl(path: string): string {
    const base = this.getBaseUrl().replace(/\/+$/, "");
    return `${base}${path}`;
  }

  private authHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.getToken()}` };
  }

  async health(): Promise<HealthResponse> {
    const res = await requestUrl({
      url: this.buildUrl("/api/v1/health"),
      method: "GET"
    });
    return res.json as HealthResponse;
  }

  async registerDevice(payload: RegisterDeviceRequest): Promise<RegisterDeviceResponse> {
    const res = await requestUrl({
      url: this.buildUrl("/api/v1/devices/register"),
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    return res.json as RegisterDeviceResponse;
  }

  async activeFiles(vault: string): Promise<RemoteFileRecord[]> {
    const res = await requestUrl({
      url: this.buildUrl("/api/v1/vaults/" + encodeURIComponent(vault) + "/files"),
      method: "GET", headers: this.authHeaders()
    });
    return res.json.files ?? [];
  }

  async listDevices(): Promise<DeviceInfo[]> {
    const res = await requestUrl({
      url: this.buildUrl("/api/v1/devices"),
      method: "GET",
      headers: this.authHeaders()
    });
    const body = res.json as { devices: DeviceInfo[] };
    return body.devices ?? [];
  }

  async putBlob(vaultId: string, sha256: string, data: ArrayBuffer): Promise<void> {
    const res = await requestUrl({
      url: this.buildUrl(`/api/v1/vaults/${encodeURIComponent(vaultId)}/blobs/${encodeURIComponent(sha256)}`),
      method: "PUT",
      headers: {
        ...this.authHeaders(),
        "Content-Type": "application/octet-stream"
      },
      body: data,
      throw: false
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`putBlob failed (${res.status}): ${res.text}`);
    }
  }

  async getBlob(vaultId: string, sha256: string): Promise<ArrayBuffer> {
    const url = this.buildUrl(`/api/v1/vaults/${encodeURIComponent(vaultId)}/blobs/${encodeURIComponent(sha256)}`);
    // Prefer native fetch() over Obsidian requestUrl() for binary blobs:
    // on Android/iOS Capacitor, requestUrl marshals responses through Base64 JSON strings,
    // which causes ~5x RAM spikes and OOM crashes on large files (e.g. 30-100MB books).
    if (typeof fetch === "function") {
      try {
        const res = await fetch(url, {
          method: "GET",
          headers: this.authHeaders()
        });
        if (!res.ok) {
          throw new Error(`getBlob failed (${res.status}): ${await res.text()}`);
        }
        return await res.arrayBuffer();
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("getBlob failed")) {
          throw err;
        }
        // Fallback to requestUrl if fetch is blocked by CORS or mixed-content policy
      }
    }
    const res = await requestUrl({
      url,
      method: "GET",
      headers: this.authHeaders(),
      throw: false
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`getBlob failed (${res.status}): ${res.text}`);
    }
    return res.arrayBuffer;
  }

  async pushFile(vaultId: string, payload: PushFileRequest): Promise<PushOutcome> {
    const res = await requestUrl({
      url: this.buildUrl(`/api/v1/vaults/${encodeURIComponent(vaultId)}/files/push`),
      method: "POST",
      headers: {
        ...this.authHeaders(),
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload),
      throw: false
    });

    if (res.status === 409) {
      return { ok: false, conflict: res.json as PushConflictResponse };
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`pushFile failed (${res.status}): ${res.text}`);
    }
    return { ok: true, result: res.json as PushFileResponse };
  }

  async listChanges(vaultId: string, sinceSeq: number): Promise<SyncChangesResponse> {
    const res = await requestUrl({
      url: this.buildUrl(`/api/v1/vaults/${encodeURIComponent(vaultId)}/changes?since=${sinceSeq}`),
      method: "GET",
      headers: this.authHeaders()
    });
    return res.json as SyncChangesResponse;
  }

  async getDesiredPlugins(platform: DevicePlatform): Promise<DesiredPluginsResponse> {
    const res = await requestUrl({
      url: this.buildUrl(`/api/v1/registry/desired?platform=${encodeURIComponent(platform)}`),
      method: "GET",
      headers: this.authHeaders()
    });
    return res.json as DesiredPluginsResponse;
  }

  async getRegistryBlob(sha256: string): Promise<ArrayBuffer> {
    const res = await requestUrl({
      url: this.buildUrl(`/api/v1/registry/blobs/${encodeURIComponent(sha256)}`),
      method: "GET",
      headers: this.authHeaders(),
      throw: false
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`getRegistryBlob failed (${res.status}): ${res.text}`);
    }
    return res.arrayBuffer;
  }
}
