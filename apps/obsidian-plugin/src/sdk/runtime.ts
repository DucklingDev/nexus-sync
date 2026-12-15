import type { DevicePlatform } from "@nexus/protocol";
import {
  type NexusEventBus,
  type NexusSDK,
  type NexusStorageAPI,
  SimpleEventBus
} from "@nexus/sdk";
import type { VaultFileSystem } from "../storage/vault-fs";

const SDK_DATA_ROOT = ".obsidian/nexus-data";

function sanitizeSegment(seg: string, label: string): string {
  const clean = seg.trim();
  if (!clean || !/^[a-zA-Z0-9._-]+$/.test(clean)) {
    throw new Error(`Invalid Nexus storage ${label}: "${seg}"`);
  }
  return clean;
}

export class VaultNexusStorage implements NexusStorageAPI {
  constructor(
    private readonly vaultFs: VaultFileSystem,
    private readonly events: NexusEventBus,
    private readonly onWritePath?: (path: string) => Promise<void>,
    private readonly onDeletePath?: (path: string) => Promise<void>
  ) {}

  private itemPath(namespace: string, key: string): string {
    const ns = sanitizeSegment(namespace, "namespace");
    const k = sanitizeSegment(key, "key");
    return `${SDK_DATA_ROOT}/${ns}/${k}.json`;
  }

  async get<T = unknown>(namespace: string, key: string): Promise<T | null> {
    const p = this.itemPath(namespace, key);
    if (!(await this.vaultFs.exists(p))) {
      return null;
    }
    const buf = await this.vaultFs.readBinary(p);
    return JSON.parse(new TextDecoder().decode(buf)) as T;
  }

  async set<T = unknown>(namespace: string, key: string, value: T): Promise<void> {
    const p = this.itemPath(namespace, key);
    const bytes = new TextEncoder().encode(JSON.stringify(value, null, 2));
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    await this.vaultFs.writeBinary(p, buf);
    await this.onWritePath?.(p);
    this.events.emit("storage:changed", { namespace, key, action: "set" });
  }

  async delete(namespace: string, key: string): Promise<void> {
    const p = this.itemPath(namespace, key);
    await this.vaultFs.remove(p);
    await this.onDeletePath?.(p);
    this.events.emit("storage:changed", { namespace, key, action: "delete" });
  }

  async keys(namespace: string): Promise<string[]> {
    const ns = sanitizeSegment(namespace, "namespace");
    const dir = `${SDK_DATA_ROOT}/${ns}`;
    if (!(await this.vaultFs.exists(dir))) {
      return [];
    }
    const files = await this.vaultFs.listFilesRecursive(dir, []);
    const prefix = `${dir}/`;
    return files
      .filter((f) => f.startsWith(prefix) && f.endsWith(".json"))
      .map((f) => f.slice(prefix.length, -".json".length))
      .sort();
  }

  async list<T = unknown>(namespace: string): Promise<Array<{ key: string; value: T }>> {
    const ks = await this.keys(namespace);
    const out: Array<{ key: string; value: T }> = [];
    for (const k of ks) {
      const val = await this.get<T>(namespace, k);
      if (val !== null) {
        out.push({ key: k, value: val });
      }
    }
    return out;
  }
}

export interface NexusRuntimeDeps {
  version: string;
  platform: DevicePlatform;
  vaultFs: VaultFileSystem;
  getDeviceId: () => string;
  getDeviceName: () => string;
  isAuthenticated: () => boolean;
  listDevices: () => Promise<import("@nexus/protocol").DeviceInfo[]>;
  syncNow: () => Promise<void>;
  getConnectionState: () => "disconnected" | "connecting" | "connected" | "error";
  onStorageWrite?: (path: string) => Promise<void>;
  onStorageDelete?: (path: string) => Promise<void>;
}

export function createNexusRuntime(deps: NexusRuntimeDeps): NexusSDK {
  const events = new SimpleEventBus();
  const storage = new VaultNexusStorage(
    deps.vaultFs,
    events,
    deps.onStorageWrite,
    deps.onStorageDelete
  );

  return {
    version: deps.version,
    storage,
    events,
    auth: {
      isAuthenticated: deps.isAuthenticated,
      getDeviceId: deps.getDeviceId
    },
    devices: {
      getCurrentPlatform: () => deps.platform,
      getCurrentDeviceName: deps.getDeviceName,
      listDevices: deps.listDevices
    },
    sync: {
      syncNow: deps.syncNow,
      getConnectionState: deps.getConnectionState
    },
    logger: {
      info: (pluginId, message, meta) => console.info(`[Nexus:${pluginId}] ${message}`, meta ?? ""),
      warn: (pluginId, message, meta) => console.warn(`[Nexus:${pluginId}] ${message}`, meta ?? ""),
      error: (pluginId, message, meta) => console.error(`[Nexus:${pluginId}] ${message}`, meta ?? "")
    }
  };
}
