import { type FormEvent, useCallback, useEffect, useState } from "react";

interface UserInfo {
  id: string;
  username: string;
  role: string;
  createdAt: string;
}

interface AuthStatus {
  initialized: boolean;
  authenticated: boolean;
  user: UserInfo | null;
}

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
  const apiBase =
    typeof window !== "undefined" && window.location.port !== "5173"
      ? window.location.origin
      : "http://127.0.0.1:8787";

  const [token, setToken] = useState<string>(() => localStorage.getItem("nexus_session_token") || "");
  const [authLoading, setAuthLoading] = useState(true);
  const [initialized, setInitialized] = useState(true);
  const [currentUser, setCurrentUser] = useState<UserInfo | null>(null);
  const [authMode, setAuthMode] = useState<"login" | "register">("login");

  // Auth form fields
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [bootstrapSecret, setBootstrapSecret] = useState("");
  const [authError, setAuthError] = useState("");
  const [submittingAuth, setSubmittingAuth] = useState(false);

  // Dashboard state
  const [tab, setTab] = useState<"overview" | "devices" | "plugins" | "files" | "settings">("overview");
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [plugins, setPlugins] = useState<PluginSummary[]>([]);
  const [backups, setBackups] = useState<BackupInfo[]>([]);
  const [selectedVault, setSelectedVault] = useState<string>("Nexus");
  const [files, setFiles] = useState<FileRecord[]>([]);
  const [selectedFile, setSelectedFile] = useState<FileRecord | null>(null);
  const [versions, setVersions] = useState<FileVersion[]>([]);
  const [adminBootstrapSecret, setAdminBootstrapSecret] = useState<string>("");
  const [showSecret, setShowSecret] = useState<boolean>(false);
  const [savingSettings, setSavingSettings] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const [notice, setNotice] = useState<string>("");

  const apiFetch = useCallback(
    async (path: string, init?: RequestInit) => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...((init?.headers as Record<string, string>) ?? {})
      };
      if (token) {
        headers["Authorization"] = `Bearer ${token}`;
      }
      const res = await fetch(`${apiBase}${path}`, {
        ...init,
        headers
      });
      if (res.status === 401 && path !== "/api/v1/auth/login") {
        localStorage.removeItem("nexus_session_token");
        setToken("");
        setCurrentUser(null);
      }
      if (!res.ok) {
        let msg = `${res.status}`;
        try {
          const body = (await res.json()) as { error?: string };
          if (body.error) msg = body.error;
        } catch {
          msg = await res.text();
        }
        throw new Error(msg);
      }
      return res.json();
    },
    [apiBase, token]
  );

  // Check server auth status on startup / token change
  useEffect(() => {
    let cancelled = false;
    async function checkStatus() {
      setAuthLoading(true);
      try {
        const headers: Record<string, string> = {};
        if (token) headers["Authorization"] = `Bearer ${token}`;
        const res = await fetch(`${apiBase}/api/v1/auth/status`, { headers });
        const data = (await res.json()) as AuthStatus;
        if (cancelled) return;
        setInitialized(data.initialized);
        if (!data.initialized) {
          setAuthMode("register");
        }
        if (data.authenticated && data.user) {
          setCurrentUser(data.user);
        } else {
          setCurrentUser(null);
          if (token) {
            localStorage.removeItem("nexus_session_token");
            setToken("");
          }
        }
      } catch (err) {
        if (!cancelled) {
          setAuthError(`无法连接 Nexus Server：${err instanceof Error ? err.message : String(err)}`);
        }
      } finally {
        if (!cancelled) setAuthLoading(false);
      }
    }
    void checkStatus();
    return () => {
      cancelled = true;
    };
  }, [apiBase, token]);

  const loadAll = useCallback(async () => {
    if (!currentUser) return;
    try {
      setError("");
      const [ov, pl, bk, st] = await Promise.all([
        apiFetch("/api/v1/admin/overview") as Promise<OverviewData>,
        apiFetch("/api/v1/admin/plugins") as Promise<{ plugins: PluginSummary[] }>,
        apiFetch("/api/v1/backups") as Promise<{ backups: BackupInfo[] }>,
        apiFetch("/api/v1/admin/settings") as Promise<{ bootstrapSecret: string }>
      ]);
      setOverview(ov);
      setPlugins(pl.plugins ?? []);
      setBackups(bk.backups ?? []);
      setAdminBootstrapSecret(st.bootstrapSecret ?? "");
      if (ov.vaults.length > 0 && !ov.vaults.some((v) => v.id === selectedVault)) {
        setSelectedVault(ov.vaults[0]!.id);
      }
    } catch (err) {
      setError(`加载数据失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [apiFetch, currentUser, selectedVault]);

  const loadFiles = useCallback(
    async (vaultId: string) => {
      if (!vaultId || !currentUser) return;
      try {
        const data = (await apiFetch(
          `/api/v1/vaults/${encodeURIComponent(vaultId)}/files`
        )) as { files: FileRecord[] };
        setFiles(data.files ?? []);
      } catch (err) {
        setError(`加载文件失败：${String(err)}`);
      }
    },
    [apiFetch, currentUser]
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
    if (currentUser) {
      void loadAll();
    }
  }, [currentUser, loadAll]);

  useEffect(() => {
    if (currentUser && tab === "files" && selectedVault) {
      void loadFiles(selectedVault);
    }
  }, [currentUser, tab, selectedVault, loadFiles]);

  const handleAuthSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setAuthError("");

    if (authMode === "register" && password !== confirmPassword) {
      setAuthError("两次输入的密码不一致");
      return;
    }

    setSubmittingAuth(true);
    try {
      const endpoint = authMode === "register" ? "/api/v1/auth/register" : "/api/v1/auth/login";
      const payload =
        authMode === "register"
          ? { username, password, bootstrapSecret: initialized ? bootstrapSecret : "" }
          : { username, password };

      const res = await fetch(`${apiBase}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const body = (await res.json()) as { token?: string; user?: UserInfo; error?: string };
      if (!res.ok || !body.token || !body.user) {
        throw new Error(body.error || `请求失败 (${res.status})`);
      }
      localStorage.setItem("nexus_session_token", body.token);
      setToken(body.token);
      setCurrentUser(body.user);
      setInitialized(true);
      setPassword("");
      setConfirmPassword("");
      setBootstrapSecret("");
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingAuth(false);
    }
  };

  const handleLogout = async () => {
    try {
      await apiFetch("/api/v1/auth/logout", { method: "POST" });
    } catch {
      // ignore
    }
    localStorage.removeItem("nexus_session_token");
    setToken("");
    setCurrentUser(null);
    setOverview(null);
    setAuthMode("login");
  };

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

  const handleGenerateRandomSecret = () => {
    const bytes = new Uint8Array(18);
    crypto.getRandomValues(bytes);
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    setAdminBootstrapSecret(`nxs-key-${hex}`);
    setShowSecret(true);
  };

  const handleSaveBootstrapSecret = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    setSavingSettings(true);
    try {
      const res = (await apiFetch("/api/v1/admin/settings", {
        method: "PUT",
        body: JSON.stringify({ bootstrapSecret: adminBootstrapSecret.trim() })
      })) as { bootstrapSecret: string };
      setAdminBootstrapSecret(res.bootstrapSecret);
      setNotice("已更新 Bootstrap Secret 并立即生效（新设备注册请使用新密钥，已连接设备不受影响）");
    } catch (err) {
      setError(`保存密钥失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingSettings(false);
    }
  };

  const handleCopySecret = async () => {
    try {
      await navigator.clipboard.writeText(adminBootstrapSecret);
      setNotice("已复制 Bootstrap Secret 到剪贴板");
    } catch {
      setError("复制失败，请手动选中复制");
    }
  };

  if (authLoading) {
    return (
      <div className="auth-page">
        <div className="auth-card" style={{ textAlign: "center", color: "var(--muted)" }}>
          正在连接 Nexus Server...
        </div>
      </div>
    );
  }

  if (!currentUser) {
    return (
      <div className="auth-page">
        <form className="auth-card" onSubmit={(e) => void handleAuthSubmit(e)}>
          <h1>Nexus Console</h1>
          <p className="auth-subtitle">
            {!initialized
              ? "首次启动：请创建你的管理员账号"
              : authMode === "login"
                ? "请登录你的私有知识库管理后台"
                : "注册新管理员账号（需验证 Bootstrap Secret）"}
          </p>

          {authError && <div className="error-box">{authError}</div>}

          <div className="field">
            <label>用户名</label>
            <input
              required
              minLength={3}
              autoFocus
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="至少 3 位字符"
            />
          </div>

          <div className="field">
            <label>密码</label>
            <input
              required
              minLength={6}
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="至少 6 位字符"
            />
          </div>

          {authMode === "register" && (
            <div className="field">
              <label>确认密码</label>
              <input
                required
                minLength={6}
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="再次输入密码"
              />
            </div>
          )}

          {authMode === "register" && initialized && (
            <div className="field">
              <label>Bootstrap Secret（邀请密钥）</label>
              <input
                required
                type="password"
                value={bootstrapSecret}
                onChange={(e) => setBootstrapSecret(e.target.value)}
                placeholder="服务端 NEXUS_BOOTSTRAP_SECRET"
              />
            </div>
          )}

          <button className="auth-submit" type="submit" disabled={submittingAuth}>
            {submittingAuth
              ? "处理中..."
              : !initialized
                ? "创建管理员并进入后台"
                : authMode === "login"
                  ? "登录"
                  : "注册并登录"}
          </button>

          {initialized && (
            <div className="auth-switch">
              {authMode === "login" ? (
                <>
                  还没有账号？
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => {
                      setAuthError("");
                      setAuthMode("register");
                    }}
                  >
                    注册新账号
                  </button>
                </>
              ) : (
                <>
                  已有账号？
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => {
                      setAuthError("");
                      setAuthMode("login");
                    }}
                  >
                    返回登录
                  </button>
                </>
              )}
            </div>
          )}
        </form>
      </div>
    );
  }

  return (
    <div className="layout">
      <div className="topbar">
        <div className="brand">
          <h1>Nexus Console</h1>
          <span className={`pill ${overview ? "" : "offline"}`}>
            ● {overview ? "服务运行中" : "加载中"}
          </span>
        </div>

        <div className="auth-bar">
          <span className="user-badge">👤 {currentUser.username}</span>
          <button className="secondary" onClick={() => void loadAll()}>
            刷新
          </button>
          <button className="danger" onClick={() => void handleLogout()}>
            退出登录
          </button>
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
        <button
          className={`tab-btn ${tab === "settings" ? "active" : ""}`}
          onClick={() => setTab("settings")}
        >
          系统设置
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

      {tab === "settings" && (
        <div className="card" style={{ maxWidth: 640 }}>
          <h3 style={{ marginTop: 0 }}>安全与入网密钥 (Bootstrap Secret)</h3>
          <p style={{ fontSize: 13, color: "var(--muted)", marginTop: 0 }}>
            用于新设备首次绑定（Obsidian 插件注册设备）以及后台注册新管理员账号。修改后立即持久化生效，无需重启服务，也不会断开已连接的设备。
          </p>
          <form onSubmit={(e) => void handleSaveBootstrapSecret(e)}>
            <div className="field">
              <label>当前 Bootstrap Secret</label>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  required
                  minLength={6}
                  type={showSecret ? "text" : "password"}
                  value={adminBootstrapSecret}
                  onChange={(e) => setAdminBootstrapSecret(e.target.value)}
                  placeholder="至少 6 位字符"
                  style={{ flex: 1 }}
                />
                <button
                  type="button"
                  className="secondary"
                  onClick={() => setShowSecret((s) => !s)}
                >
                  {showSecret ? "隐藏" : "显示"}
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => void handleCopySecret()}
                >
                  复制
                </button>
              </div>
            </div>
            <div style={{ display: "flex", gap: 10, marginTop: 14 }}>
              <button type="submit" disabled={savingSettings}>
                {savingSettings ? "保存中..." : "保存新密钥"}
              </button>
              <button
                type="button"
                className="secondary"
                onClick={handleGenerateRandomSecret}
              >
                随机生成强密钥
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
