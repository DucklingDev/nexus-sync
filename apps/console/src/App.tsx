import { useCallback, useEffect, useState } from "react";

interface VaultSummary {
  id: string;
  name: string;
  fileCount: number;
  createdAt: string;
}

interface DeviceInfo {
  id: string;
  name: string;
  platform: string;
  pluginVersion: string;
  online: boolean;
  lastSeenAt: string;
}

interface ActivityEvent {
  seq: number;
  vaultId: string;
  action: string;
  path: string;
  version: number;
  deviceId: string;
  createdAt: string;
}

interface OverviewData {
  status: string;
  vaults: VaultSummary[];
  totalFiles: number;
  devices: DeviceInfo[];
  onlineDevices: number;
  pluginCount: number;
  storageBytes: number;
  recentActivity: ActivityEvent[];
}

interface PluginSummary {
  pluginId: string;
  name: string;
  description: string;
  isDesktopOnly: boolean;
  activeStableVersion: string;
  activeDevVersion: string;
}

interface FileRecord {
  fileId: string;
  path: string;
  version: number;
  size: number;
  updatedAt: string;
}

interface FileVersion {
  version: number;
  path: string;
  size: number;
  deleted: boolean;
  deviceId: string;
  createdAt: string;
}

interface BackupInfo {
  filename: string;
  sizeBytes: number;
  createdAt: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function App() {
  const defaultOrigin =
    typeof window !== "undefined" && window.location.port !== "5173"
      ? window.location.origin
      : "http://127.0.0.1:8787";

  const [serverUrl, setServerUrl] = useState(
    () => localStorage.getItem("nexus_console_url") || defaultOrigin
  );
  const [secret, setSecret] = useState(
    () => localStorage.getItem("nexus_console_secret") || "dev-bootstrap-secret"
  );
  const [tab, setTab] = useState<"overview" | "devices" | "plugins" | "files">("overview");
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [plugins, setPlugins] = useState<PluginSummary[]>([]);
  const [backups, setBackups] = useState<BackupInfo[]>([]);
  const [selectedVault, setSelectedVault] = useState<string>("Nexus");
  const [files, setFiles] = useState<FileRecord[]>([]);
  const [selectedFile, setSelectedFile] = useState<FileRecord | null>(null);
  const [versions, setVersions] = useState<FileVersion[]>([]);
  const [error, setError] = useState<string>("");
  const [notice, setNotice] = useState<string>("");

  const apiFetch = useCallback(
    async (path: string, init?: RequestInit) => {
      const base = serverUrl.replace(/\/+$/, "");
      const res = await fetch(`${base}${path}`, {
        ...init,
        headers: {
          "Content-Type": "application/json",
          "X-Nexus-Publish-Secret": secret,
          ...(init?.headers ?? {})
        }
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`${res.status}: ${text}`);
      }
      return res.json();
    },
    [serverUrl, secret]
  );

  const loadAll = useCallback(async () => {
    try {
      setError("");
      localStorage.setItem("nexus_console_url", serverUrl);
      localStorage.setItem("nexus_console_secret", secret);
      const [ov, pl, bk] = await Promise.all([
        apiFetch("/api/v1/admin/overview") as Promise<OverviewData>,
        apiFetch("/api/v1/admin/plugins") as Promise<{ plugins: PluginSummary[] }>,
        apiFetch("/api/v1/backups") as Promise<{ backups: BackupInfo[] }>
      ]);
      setOverview(ov);
      setPlugins(pl.plugins ?? []);
      setBackups(bk.backups ?? []);
      if (ov.vaults.length > 0 && !ov.vaults.some((v) => v.id === selectedVault)) {
        setSelectedVault(ov.vaults[0]!.id);
      }
    } catch (err) {
      setError(`连接服务端失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [apiFetch, serverUrl, secret, selectedVault]);

  const loadFiles = useCallback(
    async (vaultId: string) => {
      if (!vaultId) return;
      try {
        const data = (await apiFetch(
          `/api/v1/vaults/${encodeURIComponent(vaultId)}/files`
        )) as { files: FileRecord[] };
        setFiles(data.files ?? []);
      } catch (err) {
        setError(`加载文件失败：${String(err)}`);
      }
    },
    [apiFetch]
  );

  const loadVersions = async (file: FileRecord) => {
    setSelectedFile(file);
    try {
      const data = (await apiFetch(
        `/api/v1/vaults/${encodeURIComponent(selectedVault)}/files/${encodeURIComponent(file.fileId)}/versions`
      )) as { versions: FileVersion[] };
      setVersions(data.versions ?? []);
    } catch (err) {
      setError(`加载版本历史失败：${String(err)}`);
    }
  };

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (tab === "files" && selectedVault) {
      void loadFiles(selectedVault);
    }
  }, [tab, selectedVault, loadFiles]);

  const handleRevokeDevice = async (deviceId: string) => {
    await apiFetch(`/api/v1/devices/${encodeURIComponent(deviceId)}/revoke`, { method: "POST" });
    setNotice(`已撤销设备 ${deviceId}`);
    await loadAll();
  };

  const handleCreateBackup = async (vaultId: string) => {
    const res = (await apiFetch(`/api/v1/vaults/${encodeURIComponent(vaultId)}/backup`, {
      method: "POST"
    })) as BackupInfo;
    setNotice(`已生成快照备份：${res.filename} (${formatBytes(res.sizeBytes)})`);
    await loadAll();
  };

  const handleRestoreVersion = async (file: FileRecord, targetVersion: number) => {
    await apiFetch(
      `/api/v1/vaults/${encodeURIComponent(selectedVault)}/files/${encodeURIComponent(file.fileId)}/restore`,
      {
        method: "POST",
        body: JSON.stringify({ version: targetVersion })
      }
    );
    setNotice(`已将 ${file.path} 恢复至 v${targetVersion}，并实时广播到在线设备`);
    await loadFiles(selectedVault);
    await loadVersions(file);
  };

  const handleTogglePlatformPolicy = async (
    pluginId: string,
    platform: string,
    enabled: boolean
  ) => {
    await apiFetch(`/api/v1/registry/plugins/${encodeURIComponent(pluginId)}/policy`, {
      method: "POST",
      body: JSON.stringify({ platform, enabled, channel: "stable" })
    });
    setNotice(`已更新 ${pluginId} 在 ${platform} 的分发策略：${enabled ? "启用" : "禁用"}`);
  };

  return (
    <div className="layout">
      <div className="topbar">
        <div className="brand">
          <h1>Nexus Console</h1>
          <span className={`pill ${overview ? "" : "offline"}`}>
            ● {overview ? "服务运行中" : "未连接"}
          </span>
        </div>

        <div className="auth-bar">
          <input
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
            placeholder="http://127.0.0.1:8787"
            style={{ width: 200 }}
          />
          <input
            type="password"
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            placeholder="Publish / Bootstrap Secret"
            style={{ width: 180 }}
          />
          <button onClick={() => void loadAll()}>连接 / 刷新</button>
        </div>
      </div>

      {error && <div className="error-box">{error}</div>}
      {notice && <div className="notice">{notice}</div>}

      <div className="kpi-grid">
        <div className="card">
          <div className="kpi-label">知识仓库</div>
          <div className="kpi-value">{overview?.vaults.length ?? 0}</div>
        </div>
        <div className="card">
          <div className="kpi-label">已连接设备</div>
          <div className="kpi-value">
            {overview ? `${overview.onlineDevices} / ${overview.devices.length}` : "0 / 0"}
          </div>
        </div>
        <div className="card">
          <div className="kpi-label">私有插件</div>
          <div className="kpi-value">{overview?.pluginCount ?? 0}</div>
        </div>
        <div className="card">
          <div className="kpi-label">存储用量</div>
          <div className="kpi-value">{formatBytes(overview?.storageBytes ?? 0)}</div>
        </div>
      </div>

      <div className="tabs">
        <button
          className={`tab-btn ${tab === "overview" ? "active" : ""}`}
          onClick={() => setTab("overview")}
        >
          概览与活动
        </button>
        <button
          className={`tab-btn ${tab === "devices" ? "active" : ""}`}
          onClick={() => setTab("devices")}
        >
          设备管理 ({overview?.devices.length ?? 0})
        </button>
        <button
          className={`tab-btn ${tab === "plugins" ? "active" : ""}`}
          onClick={() => setTab("plugins")}
        >
          私有插件仓库 ({plugins.length})
        </button>
        <button
          className={`tab-btn ${tab === "files" ? "active" : ""}`}
          onClick={() => setTab("files")}
        >
          文件与版本恢复 ({overview?.totalFiles ?? 0})
        </button>
      </div>

      {tab === "overview" && (
        <div className="split">
          <div className="card">
            <h3 style={{ marginTop: 0 }}>最近同步活动</h3>
            <table>
              <thead>
                <tr>
                  <th>仓库</th>
                  <th>动作</th>
                  <th>文件路径</th>
                  <th>版本</th>
                </tr>
              </thead>
              <tbody>
                {(overview?.recentActivity ?? []).map((ev) => (
                  <tr key={ev.seq}>
                    <td>{ev.vaultId}</td>
                    <td>{ev.action}</td>
                    <td>{ev.path}</td>
                    <td>v{ev.version}</td>
                  </tr>
                ))}
                {(overview?.recentActivity ?? []).length === 0 && (
                  <tr>
                    <td colSpan={4} style={{ color: "var(--muted)" }}>
                      暂无同步记录
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="card">
            <h3 style={{ marginTop: 0 }}>仓库与快照备份</h3>
            {(overview?.vaults ?? []).map((v) => (
              <div
                key={v.id}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  padding: "10px 0",
                  borderBottom: "1px solid var(--border)"
                }}
              >
                <div>
                  <strong>{v.name}</strong>
                  <div style={{ fontSize: 12, color: "var(--muted)" }}>{v.fileCount} 个文件</div>
                </div>
                <button className="secondary" onClick={() => void handleCreateBackup(v.id)}>
                  生成快照备份
                </button>
              </div>
            ))}
            <h4 style={{ marginBottom: 8 }}>历史快照 ({backups.length})</h4>
            {backups.slice(0, 5).map((b) => (
              <div key={b.filename} style={{ fontSize: 12, color: "var(--muted)", padding: "4px 0" }}>
                {b.filename} · {formatBytes(b.sizeBytes)}
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === "devices" && (
        <div className="card">
          <table>
            <thead>
              <tr>
                <th>状态</th>
                <th>设备名称</th>
                <th>平台</th>
                <th>插件版本</th>
                <th>最后在线</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {(overview?.devices ?? []).map((d) => (
                <tr key={d.id}>
                  <td>
                    <span className={`dot ${d.online ? "on" : "off"}`} />
                    {d.online ? "在线" : "离线"}
                  </td>
                  <td>{d.name}</td>
                  <td>{d.platform}</td>
                  <td>v{d.pluginVersion}</td>
                  <td>{new Date(d.lastSeenAt).toLocaleString()}</td>
                  <td>
                    <button className="danger" onClick={() => void handleRevokeDevice(d.id)}>
                      撤销授权
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === "plugins" && (
        <div className="card">
          <table>
            <thead>
              <tr>
                <th>插件</th>
                <th>稳定版</th>
                <th>仅桌面端</th>
                <th>平台分发快捷开关</th>
              </tr>
            </thead>
            <tbody>
              {plugins.map((p) => (
                <tr key={p.pluginId}>
                  <td>
                    <strong>{p.name}</strong>
                    <div style={{ fontSize: 12, color: "var(--muted)" }}>{p.pluginId}</div>
                  </td>
                  <td>{p.activeStableVersion || "-"}</td>
                  <td>{p.isDesktopOnly ? "是" : "全平台"}</td>
                  <td style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {(["macos", "windows", "linux", "android", "ios"] as const).map((plat) => (
                      <button
                        key={plat}
                        className="secondary"
                        onClick={() => void handleTogglePlatformPolicy(p.pluginId, plat, true)}
                      >
                        启用 {plat}
                      </button>
                    ))}
                  </td>
                </tr>
              ))}
              {plugins.length === 0 && (
                <tr>
                  <td colSpan={4} style={{ color: "var(--muted)" }}>
                    暂未发布私有插件，可使用 <code>nexus publish ./your-plugin</code> 发布。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {tab === "files" && (
        <div className="split">
          <div className="card">
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}>
              <h3 style={{ margin: 0 }}>仓库文件</h3>
              <select
                value={selectedVault}
                onChange={(e) => setSelectedVault(e.target.value)}
              >
                {(overview?.vaults ?? [{ id: "Nexus", name: "Nexus" }]).map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            </div>
            <table>
              <thead>
                <tr>
                  <th>路径</th>
                  <th>版本</th>
                  <th>大小</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {files.map((f) => (
                  <tr key={f.fileId}>
                    <td>{f.path}</td>
                    <td>v{f.version}</td>
                    <td>{formatBytes(f.size)}</td>
                    <td>
                      <button className="secondary" onClick={() => void loadVersions(f)}>
                        版本历史
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="card">
            <h3 style={{ marginTop: 0 }}>
              {selectedFile ? `版本历史：${selectedFile.path}` : "点击左侧文件查看版本历史"}
            </h3>
            {selectedFile && (
              <table>
                <thead>
                  <tr>
                    <th>版本</th>
                    <th>时间</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {versions.map((v) => (
                    <tr key={v.version}>
                      <td>v{v.version}</td>
                      <td>{new Date(v.createdAt).toLocaleString()}</td>
                      <td>
                        <button
                          className="secondary"
                          onClick={() => void handleRestoreVersion(selectedFile, v.version)}
                        >
                          恢复此版本
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
