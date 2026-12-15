import type { DevicePlatform } from "@nexus/protocol";
import { normalizeVaultPath } from "@nexus/shared";
import type { VaultFileSystem } from "../storage/vault-fs";

export type EnvSyncScope = "global" | "platform" | "device-only";

export interface EnvSyncConfig {
  syncThemesAndCss: boolean;
  syncPluginConfigs: boolean;
  syncCoreSettings: boolean;
  syncHotkeysByPlatform: boolean;
  excludedPluginConfigIds: string[];
}

export const DEFAULT_ENV_SYNC_CONFIG: EnvSyncConfig = {
  syncThemesAndCss: true,
  syncPluginConfigs: true,
  syncCoreSettings: true,
  syncHotkeysByPlatform: true,
  excludedPluginConfigIds: []
};

const GLOBAL_PREFIX = "__env/global/";
const PLATFORM_PREFIX = "__env/platform/";

const CORE_SETTING_FILES = new Set([
  ".obsidian/app.json",
  ".obsidian/core-plugins.json",
  ".obsidian/core-plugins-migration.json",
  ".obsidian/community-plugins.json"
]);

const DEVICE_ONLY_FILES = new Set([
  ".obsidian/workspace.json",
  ".obsidian/workspace-mobile.json"
]);

export class EnvSyncMapper {
  constructor(
    private readonly platform: DevicePlatform,
    private readonly getConfig: () => EnvSyncConfig,
    private readonly selfPluginId = "nexus-sync"
  ) {}

  classifyLocalPath(rawLocalPath: string): EnvSyncScope {
    const p = normalizeVaultPath(rawLocalPath);
    if (!p.startsWith(".obsidian/")) {
      return "global";
    }
    if (DEVICE_ONLY_FILES.has(p)) {
      return "device-only";
    }
    if (p.startsWith(`.obsidian/plugins/${this.selfPluginId}/`)) {
      // Never sync Nexus Sync's own credentials / device tokens
      return "device-only";
    }

    const cfg = this.getConfig();

    if (p === ".obsidian/hotkeys.json") {
      return cfg.syncHotkeysByPlatform ? "platform" : "device-only";
    }

    if (
      p === ".obsidian/appearance.json" ||
      p.startsWith(".obsidian/themes/") ||
      p.startsWith(".obsidian/snippets/")
    ) {
      return cfg.syncThemesAndCss ? "global" : "device-only";
    }

    if (CORE_SETTING_FILES.has(p)) {
      return cfg.syncCoreSettings ? "global" : "device-only";
    }

    // Structured data written by downstream plugins via Nexus SDK (nexus.storage)
    if (p.startsWith(".obsidian/nexus-data/") && p.endsWith(".json")) {
      return "global";
    }

    // Plugin data.json configs (code binaries are managed by V0.3 Registry, not file sync)
    const pluginDataMatch = p.match(/^\.obsidian\/plugins\/([^/]+)\/data\.json$/);
    if (pluginDataMatch) {
      const pluginId = pluginDataMatch[1]!;
      if (
        !cfg.syncPluginConfigs ||
        pluginId === this.selfPluginId ||
        cfg.excludedPluginConfigIds.includes(pluginId)
      ) {
        return "device-only";
      }
      return "global";
    }

    return "device-only";
  }

  /**
   * Maps a local vault path to its remote logical sync path, or null if it must NOT be synced.
   */
  toRemotePath(rawLocalPath: string): string | null {
    const p = normalizeVaultPath(rawLocalPath);
    if (!p.startsWith(".obsidian/")) {
      return p;
    }

    const scope = this.classifyLocalPath(p);
    if (scope === "device-only") {
      return null;
    }

    const rest = p.slice(".obsidian/".length);
    if (scope === "platform") {
      return `${PLATFORM_PREFIX}${this.platform}/${rest}`;
    }
    return `${GLOBAL_PREFIX}${rest}`;
  }

  /**
   * Maps a remote logical sync path back to a local vault path for the current device,
   * or null if it belongs to another platform or is disallowed by local policy.
   */
  toLocalPath(rawRemotePath: string): string | null {
    const p = normalizeVaultPath(rawRemotePath);

    if (p.startsWith(GLOBAL_PREFIX)) {
      const candidate = `.obsidian/${p.slice(GLOBAL_PREFIX.length)}`;
      return this.classifyLocalPath(candidate) === "global" ? candidate : null;
    }

    if (p.startsWith(PLATFORM_PREFIX)) {
      const rest = p.slice(PLATFORM_PREFIX.length);
      const slash = rest.indexOf("/");
      if (slash <= 0) return null;
      const targetPlatform = rest.slice(0, slash);
      if (targetPlatform !== this.platform) {
        return null;
      }
      const candidate = `.obsidian/${rest.slice(slash + 1)}`;
      return this.classifyLocalPath(candidate) === "platform" ? candidate : null;
    }

    return p;
  }

  async listSyncableEnvFiles(vaultFs: VaultFileSystem): Promise<string[]> {
    if (!(await vaultFs.exists(".obsidian"))) {
      return [];
    }
    const allObsidianFiles = await vaultFs.listFilesRecursive(".obsidian", []);
    return allObsidianFiles.filter((p) => this.toRemotePath(p) !== null);
  }
}
