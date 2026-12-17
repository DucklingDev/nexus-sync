import type { DeviceInfo, DevicePlatform } from "@nexus/protocol";

export type EventHandler<T = unknown> = (payload: T) => void | Promise<void>;

export interface NexusEventBus {
  on<T = unknown>(event: string, handler: EventHandler<T>): () => void;
  once<T = unknown>(event: string, handler: EventHandler<T>): () => void;
  off<T = unknown>(event: string, handler: EventHandler<T>): void;
  emit<T = unknown>(event: string, payload: T): void;
}

export interface NexusStorageAPI {
  get<T = unknown>(namespace: string, key: string): Promise<T | null>;
  set<T = unknown>(namespace: string, key: string, value: T): Promise<void>;
  delete(namespace: string, key: string): Promise<void>;
  list<T = unknown>(namespace: string): Promise<Array<{ key: string; value: T }>>;
  keys(namespace: string): Promise<string[]>;
}

export interface NexusAuthAPI {
  isAuthenticated(): boolean;
  getDeviceId(): string;
}

export interface NexusDevicesAPI {
  getCurrentPlatform(): DevicePlatform;
  getCurrentDeviceName(): string;
  listDevices(): Promise<DeviceInfo[]>;
}

export interface NexusSyncAPI {
  syncNow(): Promise<void>;
  getConnectionState(): "disconnected" | "connecting" | "connected" | "error";
}

export interface NexusLoggerAPI {
  info(pluginId: string, message: string, meta?: unknown): void;
  warn(pluginId: string, message: string, meta?: unknown): void;
  error(pluginId: string, message: string, meta?: unknown): void;
}

export interface NexusCacheFile {
  path: string;
  size: number;
  deferred: boolean;
  cachedAt?: number;
}
export interface NexusFileCache {
  register(shouldDefer: (path: string) => boolean): () => void;
  list(): Promise<NexusCacheFile[]>;
  download(path: string): Promise<void>;
  release(paths: string[]): Promise<string[]>;
}
export interface NexusSDK {
  readonly fileCache?: NexusFileCache;
  readonly version: string;
  readonly storage: NexusStorageAPI;
  readonly events: NexusEventBus;
  readonly auth: NexusAuthAPI;
  readonly devices: NexusDevicesAPI;
  readonly sync: NexusSyncAPI;
  readonly logger: NexusLoggerAPI;
}

export class SimpleEventBus implements NexusEventBus {
  private readonly listeners = new Map<string, Set<EventHandler>>();

  on<T = unknown>(event: string, handler: EventHandler<T>): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(handler as EventHandler);
    return () => this.off(event, handler);
  }

  once<T = unknown>(event: string, handler: EventHandler<T>): () => void {
    const wrapper: EventHandler<T> = (payload) => {
      this.off(event, wrapper);
      return handler(payload);
    };
    return this.on(event, wrapper);
  }

  off<T = unknown>(event: string, handler: EventHandler<T>): void {
    this.listeners.get(event)?.delete(handler as EventHandler);
  }

  emit<T = unknown>(event: string, payload: T): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const handler of Array.from(set)) {
      try {
        void handler(payload);
      } catch (err) {
        console.error(`[Nexus SDK] event handler error on "${event}":`, err);
      }
    }
  }
}

declare global {
  interface Window {
    __NEXUS_SDK__?: NexusSDK;
  }
}

/**
 * Helper used by any downstream Obsidian plugin (e.g. Nexus Trading, Nexus English)
 * to access the unified Nexus SDK provided by Nexus Sync.
 */
export function getNexusSDK(): NexusSDK | null {
  if (typeof globalThis !== "undefined" && "__NEXUS_SDK__" in globalThis) {
    return (globalThis as unknown as { __NEXUS_SDK__?: NexusSDK }).__NEXUS_SDK__ ?? null;
  }
  return null;
}
