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

    containerEl.createEl("h2", { text: "Nexus Sync (V0.2)" });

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
  }
}
