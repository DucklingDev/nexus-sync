import { type App, Notice, PluginSettingTab, Setting } from "obsidian";
import type NexusSyncPlugin from "../main";

export class NexusSyncSettingTab extends PluginSettingTab {
  private bootstrapSecret = "";

  constructor(app: App, private readonly plugin: NexusSyncPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Nexus Sync (V1.0)" });

    new Setting(containerEl)
      .setName("Server URL")
      .setDesc("Nexus Server 地址，例如 http://127.0.0.1:8787 或 https://sync.example.com")
      .addText((text) =>
        text
          .setPlaceholder("http://127.0.0.1:8787")
          .setValue(this.plugin.settings.serverUrl)
          .onChange(async (value) => {
            this.plugin.settings.serverUrl = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Device Name")
      .setDesc("当前设备在 Nexus 中的显示名称")
      .addText((text) =>
        text
          .setPlaceholder("Mac mini M4")
          .setValue(this.plugin.settings.deviceName)
          .onChange(async (value) => {
            this.plugin.settings.deviceName = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Bootstrap Secret")
      .setDesc("仅用于首次注册当前设备，不会保存到本地配置文件中")
      .addText((text) => {
        text.inputEl.type = "password";
        text.setPlaceholder("dev-bootstrap-secret").onChange((value) => {
          this.bootstrapSecret = value.trim();
        });
      })
      .addButton((btn) =>
        btn
          .setButtonText("注册设备")
          .setCta()
          .onClick(async () => {
            if (!this.bootstrapSecret) {
              new Notice("请先输入 Bootstrap Secret");
              return;
            }
            try {
              await this.plugin.registerCurrentDevice(this.bootstrapSecret);
              this.bootstrapSecret = "";
              new Notice("设备注册成功，已自动连接 Nexus Server");
              this.display();
            } catch (err) {
              new Notice(`设备注册失败: ${String(err)}`);
            }
          })
      );

    new Setting(containerEl)
      .setName("连接测试")
      .setDesc(
        this.plugin.settings.deviceId
          ? `当前设备 ID: ${this.plugin.settings.deviceId}`
          : "尚未注册设备"
      )
      .addButton((btn) =>
        btn.setButtonText("检查服务端健康").onClick(async () => {
          try {
            const health = await this.plugin.httpClient.health();
            new Notice(`服务端正常 (protocol v${health.protocolVersion})`);
          } catch (err) {
            new Notice(`连接服务端失败: ${String(err)}`);
          }
        })
      )
      .addButton((btn) =>
        btn.setButtonText("重新连接 WebSocket").onClick(() => {
          this.plugin.reconnect();
        })
      );

    new Setting(containerEl)
      .setName("启动时自动连接")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoConnect).onChange(async (value) => {
          this.plugin.settings.autoConnect = value;
          await this.plugin.saveSettings();
        })
      );

    containerEl.createEl("h3", { text: "私有插件仓库与分发" });

    new Setting(containerEl)
      .setName("自动同步私有插件")
      .setDesc("连接或收到发布通知时自动校验签名并安装/更新插件")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoSyncPlugins).onChange(async (value) => {
          this.plugin.settings.autoSyncPlugins = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("信任的发布者公钥 (Ed25519 Hex)")
      .setDesc("填写后仅允许安装由该开发机私钥签名的插件包")
      .addText((text) =>
        text
          .setPlaceholder("64 位 hex Ed25519 公钥（留空则仅验证包内签名自洽）")
          .setValue(this.plugin.settings.trustedPublisherPublicKey)
          .onChange(async (value) => {
            this.plugin.settings.trustedPublisherPublicKey = value.trim();
            await this.plugin.saveSettings();
          })
      )
      .addButton((btn) =>
        btn.setButtonText("立即检查插件更新").onClick(async () => {
          await this.plugin.reconcilePlugins();
          new Notice("已完成插件分发检查");
        })
      );

    containerEl.createEl("h3", { text: "环境分级同步（全局 / 平台 / 设备独立）" });

    new Setting(containerEl)
      .setName("同步主题与 CSS Snippets")
      .setDesc("全局同步 .obsidian/themes、snippets 与 appearance.json")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.envSync.syncThemesAndCss).onChange(async (value) => {
          this.plugin.settings.envSync.syncThemesAndCss = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("同步插件配置 (data.json)")
      .setDesc("全局同步其他插件配置，始终排除 nexus-sync 本地密钥与设备凭证")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.envSync.syncPluginConfigs).onChange(async (value) => {
          this.plugin.settings.envSync.syncPluginConfigs = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("按平台同步快捷键 (hotkeys.json)")
      .setDesc("macOS / Windows / Linux / 移动端各自独立保存，不互相覆盖")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.envSync.syncHotkeysByPlatform)
          .onChange(async (value) => {
            this.plugin.settings.envSync.syncHotkeysByPlatform = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("排除同步配置的插件 ID")
      .setDesc("逗号分隔，例如 local-only-plugin,another-plugin")
      .addText((text) =>
        text
          .setPlaceholder("plugin-a,plugin-b")
          .setValue(this.plugin.settings.envSync.excludedPluginConfigIds.join(","))
          .onChange(async (value) => {
            this.plugin.settings.envSync.excludedPluginConfigIds = value
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("完整仓库恢复")
      .setDesc("新设备一键拉取全部笔记、环境配置并自动安装私有插件（工作区布局保持设备独立）")
      .addButton((btn) =>
        btn
          .setButtonText("一键恢复完整环境")
          .setCta()
          .onClick(async () => {
            await this.plugin.restoreCompleteEnvironment();
          })
      );

    containerEl.createEl("h3", { text: "端到端加密 (AES-256-GCM)" });

    new Setting(containerEl)
      .setName("仓库加密口令 (E2EE Passphrase)")
      .setDesc("留空表示不加密；填写后所有笔记和附件均在本地通过 AES-256-GCM 加密后上传，服务端零明文（所有设备需保持一致）")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("留空或输入强口令")
          .setValue(this.plugin.settings.e2eePassphrase)
          .onChange(async (value) => {
            this.plugin.settings.e2eePassphrase = value;
            await this.plugin.saveSettings();
          });
      });
  }
}
