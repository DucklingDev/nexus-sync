import { describe, expect, it } from "vitest";
import { DEFAULT_ENV_SYNC_CONFIG, EnvSyncMapper } from "./env-sync.js";

describe("EnvSyncMapper (V0.4)", () => {
  it("enforces global, platform, and device-only inheritance rules", () => {
    const macMapper = new EnvSyncMapper("macos", () => ({
      ...DEFAULT_ENV_SYNC_CONFIG,
      excludedPluginConfigIds: ["local-only-plugin"]
    }));
    const androidMapper = new EnvSyncMapper("android", () => DEFAULT_ENV_SYNC_CONFIG);

    // Device-only: workspace & nexus-sync credentials are NEVER synced
    expect(macMapper.toRemotePath(".obsidian/workspace.json")).toBeNull();
    expect(macMapper.toRemotePath(".obsidian/workspace-mobile.json")).toBeNull();
    expect(macMapper.toRemotePath(".obsidian/plugins/nexus-sync/data.json")).toBeNull();
    expect(macMapper.toRemotePath(".obsidian/plugins/nexus-trading/main.js")).toBeNull();
    expect(macMapper.toRemotePath(".obsidian/plugins/local-only-plugin/data.json")).toBeNull();

    // Global: themes, CSS snippets, appearance, other plugin data.json
    expect(macMapper.toRemotePath(".obsidian/snippets/custom.css")).toBe("__env/global/snippets/custom.css");
    expect(androidMapper.toLocalPath("__env/global/snippets/custom.css")).toBe(".obsidian/snippets/custom.css");
    expect(macMapper.toRemotePath(".obsidian/plugins/nexus-trading/data.json")).toBe(
      "__env/global/plugins/nexus-trading/data.json"
    );

    // Platform-specific: macOS hotkeys do NOT overwrite Android hotkeys
    const macHotkeysRemote = macMapper.toRemotePath(".obsidian/hotkeys.json");
    expect(macHotkeysRemote).toBe("__env/platform/macos/hotkeys.json");
    expect(macMapper.toLocalPath(macHotkeysRemote!)).toBe(".obsidian/hotkeys.json");
    expect(androidMapper.toLocalPath(macHotkeysRemote!)).toBeNull();
  });
});
