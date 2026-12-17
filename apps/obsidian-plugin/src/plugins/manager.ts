import type { DesiredPluginState, DevicePlatform, PluginReleaseMeta } from "@nexus/protocol";
import {
  buildPluginSigningPayload,
  compareSemver,
  sha256Hex,
  verifyEd25519Hex
} from "@nexus/shared";
import type { VaultFileSystem } from "../storage/vault-fs";
import type { RegistryTransport } from "../transport/http-client";

/**
 * Abstraction over Obsidian's internal plugin manager (`app.plugins`)
 * to isolate undocumented API calls and enable clean unit testing.
 */
export interface ObsidianPluginHost {
  isEnabled?(pluginId: string): boolean;
  reloadAndEnable(pluginId: string): Promise<void>;
  disableAndUnload(pluginId: string): Promise<void>;
}

export interface PluginReconcileSummary {
  installed: string[];
  updated: string[];
  uninstalled: string[];
  rolledBack: string[];
  skipped: string[];
}

export interface PluginManagerOptions {
  platform: DevicePlatform;
  vaultFs: VaultFileSystem;
  transport: RegistryTransport;
  host: ObsidianPluginHost;
  getTrustedPublicKey: () => string;
  selfPluginId?: string;
  onNotice?: (message: string) => void;
}

interface BackupSnapshot {
  mainJs: ArrayBuffer;
  manifest: ArrayBuffer;
  stylesCss?: ArrayBuffer;
}

export class PluginDistributionManager {
  private readonly selfPluginId: string;

  constructor(private readonly opts: PluginManagerOptions) {
    this.selfPluginId = opts.selfPluginId ?? "nexus-sync";
  }

  async reconcile(): Promise<PluginReconcileSummary> {
    const summary: PluginReconcileSummary = {
      installed: [],
      updated: [],
      uninstalled: [],
      rolledBack: [],
      skipped: []
    };

    const desired = await this.opts.transport.getDesiredPlugins(this.opts.platform);
    for (const item of desired.plugins) {
      if (item.pluginId === this.selfPluginId) {
        summary.skipped.push(item.pluginId);
        continue;
      }

      if (item.action === "uninstall") {
        const removed = await this.uninstallPlugin(item.pluginId);
        if (removed) summary.uninstalled.push(item.pluginId);
        continue;
      }

      if (item.action === "install" && item.release) {
        await this.installOrUpdatePlugin(item, summary);
      }
    }

    return summary;
  }

  private async installOrUpdatePlugin(
    desired: DesiredPluginState,
    summary: PluginReconcileSummary
  ): Promise<void> {
    const release = desired.release!;
    const isMobile = this.opts.platform === "android" || this.opts.platform === "ios";

    // 1. Platform compatibility guard
    if (isMobile && release.isDesktopOnly) {
      summary.skipped.push(release.pluginId);
      return;
    }

    // 2. Trusted public key & Ed25519 signature verification
    const trustedPub = this.opts.getTrustedPublicKey().trim().toLowerCase();
    if (trustedPub && release.publicKeyEd25519.toLowerCase() !== trustedPub) {
      this.opts.onNotice?.(`安全拦截：插件 ${release.pluginId} 的发布者公钥不受信任`);
      summary.skipped.push(release.pluginId);
      return;
    }

    const payload = buildPluginSigningPayload({
      pluginId: release.pluginId,
      version: release.version,
      channel: release.channel,
      mainJsSha256: release.mainJsSha256,
      manifestSha256: release.manifestSha256,
      stylesCssSha256: release.stylesCssSha256
    });

    const sigValid = await verifyEd25519Hex(
      release.publicKeyEd25519,
      release.signatureEd25519,
      payload
    );
    if (!sigValid) {
      this.opts.onNotice?.(`安全拦截：插件 ${release.pluginId}@${release.version} 签名校验失败`);
      summary.skipped.push(release.pluginId);
      return;
    }

    // 3. Anti-downgrade & already-installed check
    const currentVersion = await this.getInstalledVersion(release.pluginId);
    if (currentVersion === release.version) {
      if (this.opts.host.isEnabled && !this.opts.host.isEnabled(release.pluginId)) {
        try {
          await this.opts.host.reloadAndEnable(release.pluginId);
          summary.installed.push(`${release.pluginId}@${release.version}`);
          return;
        } catch {
          // Best-effort re-enable
        }
      }
      summary.skipped.push(release.pluginId);
      return;
    }
    if (
      currentVersion &&
      compareSemver(release.version, currentVersion) < 0 &&
      !desired.allowDowngrade
    ) {
      this.opts.onNotice?.(
        `防降级拦截：阻止将 ${release.pluginId} 从 ${currentVersion} 降级至 ${release.version}`
      );
      summary.skipped.push(release.pluginId);
      return;
    }

    // 4. Download & verify SHA-256 of every artifact
    const mainJs = await this.downloadAndVerify(release.mainJsSha256, "main.js");
    const manifest = await this.downloadAndVerify(release.manifestSha256, "manifest.json");
    const stylesCss = release.stylesCssSha256
      ? await this.downloadAndVerify(release.stylesCssSha256, "styles.css")
      : undefined;

    // 5. Snapshot previous installation for automatic rollback if reload fails
    const backup = currentVersion ? await this.captureBackup(release.pluginId) : null;

    // 6. Write files & hot-enable
    await this.writePluginFiles(release.pluginId, mainJs, manifest, stylesCss);

    try {
      await this.opts.host.reloadAndEnable(release.pluginId);
      if (currentVersion) {
        summary.updated.push(`${release.pluginId}@${release.version}`);
        this.opts.onNotice?.(`已自动更新插件：${release.name} (${currentVersion} → ${release.version})`);
      } else {
        summary.installed.push(`${release.pluginId}@${release.version}`);
        this.opts.onNotice?.(`已自动安装并启用插件：${release.name} v${release.version}`);
      }
    } catch {
      // Safe-boot automatic rollback
      if (backup) {
        await this.writePluginFiles(
          release.pluginId,
          backup.mainJs,
          backup.manifest,
          backup.stylesCss
        );
        try {
          await this.opts.host.reloadAndEnable(release.pluginId);
        } catch {
          // Best-effort restore
        }
        summary.rolledBack.push(release.pluginId);
        this.opts.onNotice?.(`插件 ${release.pluginId}@${release.version} 加载失败，已自动回滚至 ${currentVersion}`);
      } else {
        await this.uninstallPlugin(release.pluginId);
        summary.skipped.push(release.pluginId);
      }
    }
  }

  private async uninstallPlugin(pluginId: string): Promise<boolean> {
    const baseDir = `.obsidian/plugins/${pluginId}`;
    const manifestPath = `${baseDir}/manifest.json`;
    if (!(await this.opts.vaultFs.exists(manifestPath))) {
      return false;
    }

    try {
      await this.opts.host.disableAndUnload(pluginId);
    } catch {
      // Continue cleanup even if already unloaded
    }

    await this.opts.vaultFs.remove(`${baseDir}/main.js`);
    await this.opts.vaultFs.remove(`${baseDir}/manifest.json`);
    await this.opts.vaultFs.remove(`${baseDir}/styles.css`);
    this.opts.onNotice?.(`已按服务端策略卸载插件：${pluginId}`);
    return true;
  }

  private async downloadAndVerify(expectedSha: string, label: string): Promise<ArrayBuffer> {
    const data = await this.opts.transport.getRegistryBlob(expectedSha);
    const actualSha = await sha256Hex(data);
    if (actualSha !== expectedSha.toLowerCase()) {
      throw new Error(`SHA-256 mismatch for ${label}: expected ${expectedSha}, got ${actualSha}`);
    }
    return data;
  }

  private async getInstalledVersion(pluginId: string): Promise<string | null> {
    const manifestPath = `.obsidian/plugins/${pluginId}/manifest.json`;
    if (!(await this.opts.vaultFs.exists(manifestPath))) {
      return null;
    }
    try {
      const buf = await this.opts.vaultFs.readBinary(manifestPath);
      const parsed = JSON.parse(new TextDecoder().decode(buf)) as { version?: string };
      return parsed.version ?? null;
    } catch {
      return null;
    }
  }

  private async captureBackup(pluginId: string): Promise<BackupSnapshot | null> {
    const baseDir = `.obsidian/plugins/${pluginId}`;
    try {
      const mainJs = await this.opts.vaultFs.readBinary(`${baseDir}/main.js`);
      const manifest = await this.opts.vaultFs.readBinary(`${baseDir}/manifest.json`);
      const stylesCss = (await this.opts.vaultFs.exists(`${baseDir}/styles.css`))
        ? await this.opts.vaultFs.readBinary(`${baseDir}/styles.css`)
        : undefined;
      return { mainJs, manifest, stylesCss };
    } catch {
      return null;
    }
  }

  private async writePluginFiles(
    pluginId: string,
    mainJs: ArrayBuffer,
    manifest: ArrayBuffer,
    stylesCss?: ArrayBuffer
  ): Promise<void> {
    const baseDir = `.obsidian/plugins/${pluginId}`;
    await this.opts.vaultFs.writeBinary(`${baseDir}/main.js`, mainJs);
    await this.opts.vaultFs.writeBinary(`${baseDir}/manifest.json`, manifest);
    if (stylesCss) {
      await this.opts.vaultFs.writeBinary(`${baseDir}/styles.css`, stylesCss);
    }
  }
}

/**
 * Default adapter wrapping Obsidian's undocumented internal `app.plugins` API safely.
 */
export function createObsidianPluginHost(app: unknown): ObsidianPluginHost {
  interface InternalPlugins {
    loadManifests?: () => Promise<void>;
    enablePlugin?: (id: string) => Promise<void>;
    enablePluginAndSave?: (id: string) => Promise<void>;
    disablePlugin?: (id: string) => Promise<void>;
    disablePluginAndSave?: (id: string) => Promise<void>;
    unloadPlugin?: (id: string) => Promise<void>;
    enabledPlugins?: Set<string>;
  }

  const getInternal = (): InternalPlugins | undefined =>
    (app as { plugins?: InternalPlugins })?.plugins;

  return {
    isEnabled(pluginId: string): boolean {
      return Boolean(getInternal()?.enabledPlugins?.has(pluginId));
    },
    async reloadAndEnable(pluginId: string): Promise<void> {
      const internal = getInternal();
      if (!internal) return;
      if (internal.enabledPlugins?.has(pluginId)) {
        await internal.disablePlugin?.(pluginId);
      }
      await internal.loadManifests?.();
      if (internal.enablePluginAndSave) {
        await internal.enablePluginAndSave(pluginId);
      } else {
        await internal.enablePlugin?.(pluginId);
      }
    },
    async disableAndUnload(pluginId: string): Promise<void> {
      const internal = getInternal();
      if (!internal) return;
      if (internal.disablePluginAndSave) {
        await internal.disablePluginAndSave(pluginId);
      } else {
        await internal.disablePlugin?.(pluginId);
      }
      await internal.unloadPlugin?.(pluginId);
    }
  };
}
