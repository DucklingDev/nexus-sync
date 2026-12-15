import {
  PROTOCOL_VERSION,
  type WSHelloPayload,
  type WSMessage,
  type WSWelcomePayload
} from "@nexus/protocol";
import { computeBackoffMs } from "@nexus/shared";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "error";

export interface WSClientOptions {
  getServerUrl: () => string;
  getToken: () => string;
  getDeviceId: () => string;
  getPluginVersion: () => string;
  getVaultName: () => string;
  onStateChange: (state: ConnectionState, onlineDevices?: number) => void;
  onMessage?: (msg: WSMessage) => void;
}

export class NexusWSClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private attempt = 0;
  private manualClose = false;

  constructor(private readonly options: WSClientOptions) {}

  connect(): void {
    const token = this.options.getToken();
    const serverUrl = this.options.getServerUrl();
    if (!token || !serverUrl) {
      this.options.onStateChange("disconnected");
      return;
    }

    this.manualClose = false;
    this.clearTimers();
    this.options.onStateChange("connecting");

    const wsUrl = this.toWebSocketUrl(serverUrl, token);
    const socket = new WebSocket(wsUrl);
    this.ws = socket;

    socket.onopen = () => {
      this.attempt = 0;
      const hello: WSMessage<WSHelloPayload> = {
        type: "hello",
        ts: Date.now(),
        payload: {
          protocolVersion: PROTOCOL_VERSION,
          deviceId: this.options.getDeviceId(),
          pluginVersion: this.options.getPluginVersion(),
          vaultName: this.options.getVaultName()
        }
      };
      this.send(hello);
      this.startHeartbeat();
    };

    socket.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      try {
        const msg = JSON.parse(event.data) as WSMessage;
        if (msg.type === "welcome") {
          const payload = msg.payload as WSWelcomePayload | undefined;
          this.options.onStateChange("connected", payload?.onlineDevices);
        }
        this.options.onMessage?.(msg);
      } catch {
        // Ignore malformed messages
      }
    };

    socket.onerror = () => {
      this.options.onStateChange("error");
    };

    socket.onclose = () => {
      this.stopHeartbeat();
      this.ws = null;
      if (this.manualClose) {
        this.options.onStateChange("disconnected");
        return;
      }
      this.scheduleReconnect();
    };
  }

  disconnect(): void {
    this.manualClose = true;
    this.clearTimers();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.options.onStateChange("disconnected");
  }

  send(msg: WSMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = window.setInterval(() => {
      this.send({ type: "ping", ts: Date.now() });
    }, 25_000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    const delay = computeBackoffMs(this.attempt++);
    this.options.onStateChange("connecting");
    this.reconnectTimer = window.setTimeout(() => {
      this.connect();
    }, delay);
  }

  private clearTimers(): void {
    this.stopHeartbeat();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private toWebSocketUrl(httpUrl: string, token: string): string {
    const trimmed = httpUrl.replace(/\/+$/, "");
    const wsBase = trimmed.startsWith("https://")
      ? trimmed.replace(/^https:\/\//, "wss://")
      : trimmed.replace(/^http:\/\//, "ws://");
    return `${wsBase}/api/v1/ws?token=${encodeURIComponent(token)}`;
  }
}
