import type { ConnectionState } from "../transport/ws-client";

export class NexusStatusBar {
  private readonly dotEl: HTMLSpanElement;
  private readonly labelEl: HTMLSpanElement;

  constructor(containerEl: HTMLElement, onClick: () => void) {
    containerEl.addClass("nexus-sync-status");
    containerEl.addEventListener("click", onClick);

    this.dotEl = containerEl.createSpan({ cls: "nexus-sync-dot" });
    this.labelEl = containerEl.createSpan({ text: "Nexus · 未连接" });
  }

  update(state: ConnectionState, onlineDevices?: number): void {
    this.dotEl.removeClass("is-connected", "is-connecting", "is-error");

    switch (state) {
      case "connected":
        this.dotEl.addClass("is-connected");
        this.labelEl.setText(
          onlineDevices ? `Nexus · 已连接 (${onlineDevices} 台在线)` : "Nexus · 已连接"
        );
        break;
      case "connecting":
        this.dotEl.addClass("is-connecting");
        this.labelEl.setText("Nexus · 连接中...");
        break;
      case "error":
        this.dotEl.addClass("is-error");
        this.labelEl.setText("Nexus · 连接异常");
        break;
      default:
        this.labelEl.setText("Nexus · 未连接");
        break;
    }
  }
}
