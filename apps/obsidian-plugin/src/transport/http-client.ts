import type {
  DeviceInfo,
  HealthResponse,
  RegisterDeviceRequest,
  RegisterDeviceResponse
} from "@nexus/protocol";
import { requestUrl } from "obsidian";

export class NexusHttpClient {
  constructor(
    private readonly getBaseUrl: () => string,
    private readonly getToken: () => string
  ) {}

  private buildUrl(path: string): string {
    const base = this.getBaseUrl().replace(/\/+$/, "");
    return `${base}${path}`;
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

  async listDevices(): Promise<DeviceInfo[]> {
    const res = await requestUrl({
      url: this.buildUrl("/api/v1/devices"),
      method: "GET",
      headers: {
        Authorization: `Bearer ${this.getToken()}`
      }
    });
    const body = res.json as { devices: DeviceInfo[] };
    return body.devices ?? [];
  }
}
