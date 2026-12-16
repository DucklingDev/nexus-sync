import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import {
  IconDashboard,
  IconDatabase,
  IconDevices,
  IconFiles,
  IconHardDrive,
  IconLogo,
  IconLogout,
  IconMoon,
  IconPlugins,
  IconRefresh,
  IconSettings,
  IconShield,
  IconSun
} from "./icons";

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
  globalEnabled: boolean;
  activeStableVersion: string;
  activeDevVersion: string;
  devicePolicies: Record<string, boolean>;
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

type NavTab = "overview" | "devices" | "plugins" | "files" | "settings";
type ThemeMode = "light" | "dark";

const TAB_TITLES: Record<NavTab, string> = {
  overview: "概览与同步动态",
  devices: "设备管理中心",
  plugins: "私有插件仓库",
  files: "文件与版本历史",
  settings: "安全与系统设置"
};

const PLATFORM_LABELS: Record<string, string> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
  android: "Android",
  ios: "iOS / iPadOS"
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function getInitialTheme(): ThemeMode {
  const saved = localStorage.getItem("nexus_console_theme");
  if (saved === "light" || saved === "dark") return saved;
  if (typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

export function App() {
  const apiBase =
    typeof window !== "undefined" && window.location.port !== "5173"
      ? window.location.origin
      : "http://127.0.0.1:8787";

  const [theme, setTheme] = useState<ThemeMode>(getInitialTheme);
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
  const [tab, setTab] = useState<NavTab>("overview");
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [plugins, setPlugins] = useState<PluginSummary[]>([]);
  const [backups, setBackups] = useState<BackupInfo[]>([]);
  const [selectedVault, setSelectedVault] = useState<string>("Nexus");
  const [files, setFiles] = useState<FileRecord[]>([]);
  const [fileQuery, setFileQuery] = useState("");
  const [selectedFile, setSelectedFile] = useState<FileRecord | null>(null);
  const [versions, setVersions] = useState<FileVersion[]>([]);
  const [adminBootstrapSecret, setAdminBootstrapSecret] = useState<string>("");
  const [historyRetentionDays, setHistoryRetentionDays] = useState<number>(90);
  const [maxVersionsPerFile, setMaxVersionsPerFile] = useState<number>(50);
  const [maxBackups, setMaxBackups] = useState<number>(10);
  const [showSecret, setShowSecret] = useState<boolean>(false);
  const [savingSettings, setSavingSettings] = useState<boolean>(false);
  const [runningGC, setRunningGC] = useState<boolean>(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadOverwrite, setUploadOverwrite] = useState<boolean>(true);
  const [uploadingPlugin, setUploadingPlugin] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const [notice, setNotice] = useState<string>("");

  // Sync theme to document root
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("nexus_console_theme", theme);
  }, [theme]);

  const toggleTheme = () => setTheme((prev) => (prev === "dark" ? "light" : "dark"));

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
        if (!data.initialized) setAuthMode("register");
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
        apiFetch("/api/v1/admin/settings") as Promise<{
          bootstrapSecret: string;
          historyRetentionDays: number;
          maxVersionsPerFile: number;
          maxBackups: number;
        }>
      ]);
      setOverview(ov);
      setPlugins(pl.plugins ?? []);
      setBackups(bk.backups ?? []);
      setAdminBootstrapSecret(st.bootstrapSecret ?? "");
      if (st.historyRetentionDays) setHistoryRetentionDays(st.historyRetentionDays);
      if (st.maxVersionsPerFile) setMaxVersionsPerFile(st.maxVersionsPerFile);
      if (st.maxBackups) setMaxBackups(st.maxBackups);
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
    if (currentUser) void loadAll();
  }, [currentUser, loadAll]);

  useEffect(() => {
    if (currentUser && tab === "files" && selectedVault) {
      void loadFiles(selectedVault);
    }
  }, [currentUser, tab, selectedVault, loadFiles]);

  const filteredFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    if (!q) return files;
    return files.filter((f) => f.path.toLowerCase().includes(q));
  }, [files, fileQuery]);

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
    setNotice(`已撤销设备 ${deviceId} 的授权`);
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

  const handleTogglePluginGlobal = async (plugin: PluginSummary) => {
    const next = !plugin.globalEnabled;
    try {
      await apiFetch(`/api/v1/registry/plugins/${encodeURIComponent(plugin.pluginId)}/toggle`, {
        method: "POST",
        body: JSON.stringify({ enabled: next })
      });
      setNotice(
        `已全局${next ? "开启" : "关闭"}插件「${plugin.name}」，已同步推送至所有在线设备`
      );
      await loadAll();
    } catch (err) {
      setError(`切换插件状态失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleToggleDevicePolicy = async (
    plugin: PluginSummary,
    device: DeviceInfo,
    currentlyEnabled: boolean
  ) => {
    const next = !currentlyEnabled;
    try {
      await apiFetch(
        `/api/v1/registry/plugins/${encodeURIComponent(plugin.pluginId)}/device-policy`,
        {
          method: "POST",
          body: JSON.stringify({ deviceId: device.id, enabled: next })
        }
      );
      setNotice(
        `已为设备「${device.name}」${next ? "开启" : "关闭"}插件「${plugin.name}」，已实时推送`
      );
      await loadAll();
    } catch (err) {
      setError(`更新设备分发策略失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleUploadPluginZip = async () => {
    if (!uploadFile) {
      setError("请先选择一个包含 manifest.json 和 main.js 的 .zip 压缩包");
      return;
    }
    setError("");
    setUploadingPlugin(true);
    try {
      const form = new FormData();
      form.append("file", uploadFile);
      form.append("channel", "stable");
      form.append("overwrite", uploadOverwrite ? "1" : "0");

      const res = await fetch(`${apiBase}/api/v1/registry/plugins/upload-zip`, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: form
      });
      const body = (await res.json()) as { name?: string; version?: string; error?: string };
      if (!res.ok) {
        throw new Error(body.error || `上传失败 (${res.status})`);
      }
      setUploadFile(null);
      setNotice(`已发布 ${body.name ?? "插件"} v${body.version ?? ""}，并已通过 WebSocket 自动推送到所有在线设备！`);
      await loadAll();
    } catch (err) {
      setError(`上传插件失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setUploadingPlugin(false);
    }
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

  const handleSaveRetention = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    setSavingSettings(true);
    try {
      await apiFetch("/api/v1/admin/settings", {
        method: "PUT",
        body: JSON.stringify({
          historyRetentionDays,
          maxVersionsPerFile,
          maxBackups
        })
      });
      setNotice(
        `已保存存储保留策略：保留 ${historyRetentionDays} 天 / 单文件最多 ${maxVersionsPerFile} 版 / 最多 ${maxBackups} 份快照`
      );
    } catch (err) {
      setError(`保存保留策略失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingSettings(false);
    }
  };

  const handleRunGC = async () => {
    setError("");
    setRunningGC(true);
    try {
      const report = (await apiFetch("/api/v1/admin/gc?immediate=1", {
        method: "POST"
      })) as {
        prunedVersions: number;
        prunedBackups: number;
        prunedBlobs: number;
        freedBytes: number;
      };
      setNotice(
        `清理完成：回收 ${report.prunedVersions} 条过期历史版本、${report.prunedBlobs} 个孤儿对象、${report.prunedBackups} 份旧快照，共释放 ${formatBytes(report.freedBytes)}`
      );
      await loadAll();
    } catch (err) {
      setError(`执行清理失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRunningGC(false);
    }
  };

  if (authLoading) {
    return (
      <div className="auth-page">
        <div className="auth-card" style={{ textAlign: "center", color: "var(--text-muted)" }}>
          正在连接 Nexus Server...
        </div>
      </div>
    );
  }

  if (!currentUser) {
    return (
      <div className="auth-page">
        <button
          type="button"
          className="btn btn-secondary btn-icon auth-theme-btn"
          onClick={toggleTheme}
          title={theme === "dark" ? "切换到浅色模式" : "切换到深色模式"}
        >
          {theme === "dark" ? <IconSun /> : <IconMoon />}
        </button>

        <form className="auth-card" onSubmit={(e) => void handleAuthSubmit(e)}>
          <div className="auth-brand">
            <IconLogo />
            <span>Nexus Console</span>
          </div>
          <h1>
            {!initialized
              ? "初始化管理员账号"
              : authMode === "login"
                ? "欢迎回来"
                : "注册新管理员"}
          </h1>
          <p className="auth-subtitle">
            {!initialized
              ? "首次启动无需密钥，创建管理员后即可统一管理所有设备与知识库"
              : authMode === "login"
                ? "登录以管理你的自托管 Obsidian 同步与插件生态"
                : "需要验证服务端 Bootstrap Secret 才能创建额外账号"}
          </p>

          {authError && <div className="alert alert-error">{authError}</div>}

          <div className="field">
            <label>用户名</label>
            <input
              className="input"
              required
              minLength={3}
              autoFocus
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="输入用户名（至少 3 位）"
            />
          </div>

          <div className="field">
            <label>密码</label>
            <input
              className="input"
              required
              minLength={6}
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="输入密码（至少 6 位）"
            />
          </div>

          {authMode === "register" && (
            <div className="field">
              <label>确认密码</label>
              <input
                className="input"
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
              <label>Bootstrap Secret（入网邀请密钥）</label>
              <input
                className="input"
                required
                type="password"
                value={bootstrapSecret}
                onChange={(e) => setBootstrapSecret(e.target.value)}
                placeholder="服务端安全密钥"
              />
            </div>
          )}

          <button className="btn btn-primary auth-submit" type="submit" disabled={submittingAuth}>
            {submittingAuth
              ? "处理中..."
              : !initialized
                ? "创建管理员并进入后台"
                : authMode === "login"
                  ? "登录控制台"
                  : "注册并登录"}
          </button>

          {initialized && (
            <div className="auth-switch">
              {authMode === "login" ? (
                <>
                  需要添加管理员？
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
    <div className="app-shell">
      <aside className="sidebar">
        <div className="sidebar-brand">
          <IconLogo />
          <div className="sidebar-brand-text">
            <strong>Nexus Sync</strong>
            <span>Console v1.0</span>
          </div>
        </div>

        <nav className="nav-list">
          <button
            className={`nav-item ${tab === "overview" ? "active" : ""}`}
            onClick={() => setTab("overview")}
          >
            <span className="nav-item-left">
              <IconDashboard /> 概览与活动
            </span>
          </button>
          <button
            className={`nav-item ${tab === "devices" ? "active" : ""}`}
            onClick={() => setTab("devices")}
          >
            <span className="nav-item-left">
              <IconDevices /> 设备管理
            </span>
            <span className="nav-badge">{overview?.devices.length ?? 0}</span>
          </button>
          <button
            className={`nav-item ${tab === "plugins" ? "active" : ""}`}
            onClick={() => setTab("plugins")}
          >
            <span className="nav-item-left">
              <IconPlugins /> 插件仓库
            </span>
            <span className="nav-badge">{plugins.length}</span>
          </button>
          <button
            className={`nav-item ${tab === "files" ? "active" : ""}`}
            onClick={() => setTab("files")}
          >
            <span className="nav-item-left">
              <IconFiles /> 文件与版本
            </span>
            <span className="nav-badge">{overview?.totalFiles ?? 0}</span>
          </button>
          <button
            className={`nav-item ${tab === "settings" ? "active" : ""}`}
            onClick={() => setTab("settings")}
          >
            <span className="nav-item-left">
              <IconSettings /> 系统设置
            </span>
          </button>
        </nav>

        <div className="sidebar-footer">
          <div className="user-profile">
            <div className="avatar">{currentUser.username.slice(0, 1).toUpperCase()}</div>
            <div className="user-meta">
              <strong>{currentUser.username}</strong>
              <span>管理员</span>
            </div>
          </div>
          <button
            className="btn btn-ghost btn-icon"
            onClick={() => void handleLogout()}
            title="退出登录"
          >
            <IconLogout />
          </button>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="page-title-group">
            <h2>{TAB_TITLES[tab]}</h2>
            <span className={`status-pill ${overview ? "" : "offline"}`}>
              <span className="pulse-dot" />
              {overview ? "服务运行中" : "同步中"}
            </span>
          </div>

          <div className="topbar-actions">
            <button
              className="btn btn-secondary btn-icon"
              onClick={toggleTheme}
              title={theme === "dark" ? "切换到浅色模式" : "切换到深色模式"}
            >
              {theme === "dark" ? <IconSun /> : <IconMoon />}
            </button>
            <button className="btn btn-secondary" onClick={() => void loadAll()}>
              <IconRefresh /> 刷新
            </button>
          </div>
        </header>

        <main className="content">
          {error && (
            <div className="alert alert-error">
              <span>{error}</span>
              <button className="btn btn-ghost btn-sm" onClick={() => setError("")}>
                关闭
              </button>
            </div>
          )}
          {notice && (
            <div className="alert alert-info">
              <span>{notice}</span>
              <button className="btn btn-ghost btn-sm" onClick={() => setNotice("")}>
                关闭
              </button>
            </div>
          )}

          {tab === "overview" && (
            <>
              <div className="kpi-grid">
                <div className="kpi-card">
                  <div className="kpi-header">
                    <span className="kpi-label">知识仓库</span>
                    <span className="kpi-icon indigo">
                      <IconDatabase />
                    </span>
                  </div>
                  <div className="kpi-value">{overview?.vaults.length ?? 0}</div>
                  <div className="kpi-sub">共 {overview?.totalFiles ?? 0} 个已同步文件</div>
                </div>

                <div className="kpi-card">
                  <div className="kpi-header">
                    <span className="kpi-label">在线设备</span>
                    <span className="kpi-icon green">
                      <IconDevices />
                    </span>
                  </div>
                  <div className="kpi-value">
                    {overview ? `${overview.onlineDevices} / ${overview.devices.length}` : "0 / 0"}
                  </div>
                  <div className="kpi-sub">WebSocket 实时在线</div>
                </div>

                <div className="kpi-card">
                  <div className="kpi-header">
                    <span className="kpi-label">私有插件</span>
                    <span className="kpi-icon purple">
                      <IconPlugins />
                    </span>
                  </div>
                  <div className="kpi-value">{overview?.pluginCount ?? 0}</div>
                  <div className="kpi-sub">Ed25519 签名验证分发</div>
                </div>

                <div className="kpi-card">
                  <div className="kpi-header">
                    <span className="kpi-label">对象存储用量</span>
                    <span className="kpi-icon amber">
                      <IconHardDrive />
                    </span>
                  </div>
                  <div className="kpi-value">{formatBytes(overview?.storageBytes ?? 0)}</div>
                  <div className="kpi-sub">SHA-256 内容寻址去重</div>
                </div>
              </div>

              <div className="grid-2">
                <div className="card">
                  <div className="card-header">
                    <div>
                      <h3 className="card-title">最近同步活动</h3>
                      <p className="card-desc">来自各端设备的最新文件变更记录</p>
                    </div>
                  </div>
                  <div className="table-wrap">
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
                            <td>
                              <span className="tag">{ev.vaultId}</span>
                            </td>
                            <td>
                              <span
                                className={`tag ${
                                  ev.action === "delete"
                                    ? "red"
                                    : ev.action === "rename"
                                      ? "amber"
                                      : "green"
                                }`}
                              >
                                {ev.action}
                              </span>
                            </td>
                            <td className="mono">{ev.path}</td>
                            <td>
                              <span className="tag indigo">v{ev.version}</span>
                            </td>
                          </tr>
                        ))}
                        {(overview?.recentActivity ?? []).length === 0 && (
                          <tr>
                            <td colSpan={4} className="empty-state">
                              暂无同步记录，在 Obsidian 中编辑笔记后这里会实时显示
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className="card">
                  <div className="card-header">
                    <div>
                      <h3 className="card-title">仓库与快照备份</h3>
                      <p className="card-desc">随时导出可迁移的 .tar.gz 整库归档</p>
                    </div>
                  </div>
                  {(overview?.vaults ?? []).length === 0 ? (
                    <div className="empty-state">尚未同步任何仓库</div>
                  ) : (
                    (overview?.vaults ?? []).map((v) => (
                      <div className="vault-row" key={v.id}>
                        <div>
                          <strong>{v.name}</strong>
                          <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                            {v.fileCount} 个活跃文件
                          </div>
                        </div>
                        <button
                          className="btn btn-secondary btn-sm"
                          onClick={() => void handleCreateBackup(v.id)}
                        >
                          生成快照
                        </button>
                      </div>
                    ))
                  )}

                  <div style={{ marginTop: 18 }}>
                    <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 8 }}>
                      历史快照 ({backups.length})
                    </div>
                    {backups.length === 0 ? (
                      <div style={{ fontSize: 12, color: "var(--text-muted)" }}>暂无快照文件</div>
                    ) : (
                      backups.slice(0, 5).map((b) => (
                        <div
                          key={b.filename}
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            fontSize: 12,
                            color: "var(--text-muted)",
                            padding: "5px 0",
                            borderBottom: "1px dashed var(--border)"
                          }}
                        >
                          <span className="mono">{b.filename}</span>
                          <span>{formatBytes(b.sizeBytes)}</span>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            </>
          )}

          {tab === "devices" && (
            <div className="device-grid">
              {(overview?.devices ?? []).map((d) => (
                <div className="device-card" key={d.id}>
                  <div className="device-card-top">
                    <div>
                      <strong style={{ fontSize: 15 }}>{d.name}</strong>
                      <div style={{ marginTop: 6, display: "flex", gap: 6 }}>
                        <span className={`tag ${d.online ? "green" : ""}`}>
                          {d.online ? "● 在线" : "○ 离线"}
                        </span>
                        <span className="tag indigo">
                          {PLATFORM_LABELS[d.platform] ?? d.platform}
                        </span>
                      </div>
                    </div>
                    <span className="tag">v{d.pluginVersion}</span>
                  </div>
                  <div className="device-card-meta">
                    <span className="mono">ID: {d.id.slice(0, 14)}...</span>
                    <span>最后活跃：{new Date(d.lastSeenAt).toLocaleString()}</span>
                  </div>
                  <div style={{ display: "flex", justifyContent: "flex-end" }}>
                    <button
                      className="btn btn-danger btn-sm"
                      onClick={() => void handleRevokeDevice(d.id)}
                    >
                      撤销设备授权
                    </button>
                  </div>
                </div>
              ))}
              {(overview?.devices ?? []).length === 0 && (
                <div className="card empty-state" style={{ gridColumn: "1 / -1" }}>
                  暂无已连接设备，请在 Obsidian 的 Nexus Sync 插件中注册设备
                </div>
              )}
            </div>
          )}

          {tab === "plugins" && (
            <div className="card">
              <div className="card-header">
                <div>
                  <h3 className="card-title">私有插件仓库与一键推送</h3>
                  <p className="card-desc">
                    直接选择包含 <code className="mono">manifest.json</code> 和{" "}
                    <code className="mono">main.js</code> 的 <code className="mono">.zip</code>{" "}
                    压缩包上传，服务端将自动签名并实时推送到所有在线设备安装启用。
                  </p>
                </div>
              </div>

              <div className="upload-zone">
                <div>
                  <strong style={{ fontSize: 13.5 }}>
                    {uploadFile ? `已选择：${uploadFile.name} (${formatBytes(uploadFile.size)})` : "选择插件压缩包 (.zip)"}
                  </strong>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                    支持直接压缩 3 个文件或包含一层插件文件夹的 .zip 包
                  </div>
                </div>
                <div className="upload-zone-controls">
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={uploadOverwrite}
                      onChange={(e) => setUploadOverwrite(e.target.checked)}
                    />
                    允许覆盖同版本
                  </label>
                  <label className="btn btn-secondary">
                    选择 .zip 文件
                    <input
                      type="file"
                      accept=".zip,application/zip"
                      style={{ display: "none" }}
                      onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
                    />
                  </label>
                  <button
                    className="btn btn-primary"
                    disabled={!uploadFile || uploadingPlugin}
                    onClick={() => void handleUploadPluginZip()}
                  >
                    {uploadingPlugin ? "上传推送中..." : "上传并推送至所有设备"}
                  </button>
                </div>
              </div>

              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>插件信息</th>
                      <th>版本</th>
                      <th>全局开关（全端同步）</th>
                      <th>已连接设备分发控制</th>
                    </tr>
                  </thead>
                  <tbody>
                    {plugins.map((p) => {
                      const devices = overview?.devices ?? [];
                      return (
                        <tr key={p.pluginId}>
                          <td>
                            <strong>{p.name}</strong>
                            <div style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 2 }}>
                              <span className="mono" style={{ color: "var(--text-muted)" }}>
                                {p.pluginId}
                              </span>
                              <span className={`tag ${p.isDesktopOnly ? "amber" : "green"}`}>
                                {p.isDesktopOnly ? "仅桌面端" : "全平台"}
                              </span>
                            </div>
                          </td>
                          <td>
                            <span className="tag indigo">
                              {p.activeStableVersion ? `v${p.activeStableVersion}` : "-"}
                            </span>
                          </td>
                          <td>
                            <div
                              className="switch-wrap"
                              onClick={() => void handleTogglePluginGlobal(p)}
                            >
                              <button
                                type="button"
                                className={`switch-track ${p.globalEnabled ? "is-on" : ""}`}
                                aria-label={p.globalEnabled ? "关闭插件" : "开启插件"}
                              >
                                <span className="switch-thumb" />
                              </button>
                              <span
                                style={{
                                  fontSize: 12.5,
                                  fontWeight: 500,
                                  color: p.globalEnabled ? "var(--text)" : "var(--text-muted)"
                                }}
                              >
                                {p.globalEnabled ? "已开启" : "已关闭"}
                              </span>
                            </div>
                          </td>
                          <td>
                            {devices.length === 0 ? (
                              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                                暂无已连接设备，在 Obsidian 中注册设备后将显示在此处
                              </span>
                            ) : (
                              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                {devices.map((dev) => {
                                  const isMobile =
                                    dev.platform === "android" || dev.platform === "ios";
                                  const unsupported = p.isDesktopOnly && isMobile;
                                  const devEnabled =
                                    p.devicePolicies?.[dev.id] !== undefined
                                      ? p.devicePolicies[dev.id]!
                                      : true;
                                  const effectiveOn =
                                    p.globalEnabled && !unsupported && devEnabled;
                                  return (
                                    <button
                                      key={dev.id}
                                      type="button"
                                      disabled={!p.globalEnabled || unsupported}
                                      className={`device-pill-btn ${effectiveOn ? "is-enabled" : ""}`}
                                      title={
                                        !p.globalEnabled
                                          ? "全局总开关已关闭"
                                          : unsupported
                                            ? "该插件仅支持桌面端"
                                            : `点击为「${dev.name}」${devEnabled ? "关闭" : "开启"}该插件`
                                      }
                                      onClick={() =>
                                        void handleToggleDevicePolicy(p, dev, devEnabled)
                                      }
                                    >
                                      <span>{effectiveOn ? "✓" : "✕"}</span>
                                      <span>{dev.name}</span>
                                      <span style={{ opacity: 0.7, fontSize: 11 }}>
                                        ({PLATFORM_LABELS[dev.platform] ?? dev.platform})
                                      </span>
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                    {plugins.length === 0 && (
                      <tr>
                        <td colSpan={4} className="empty-state">
                          私有插件仓库还是空的，点击上方「选择 .zip 文件」即可上传并自动推送到所有设备！
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {tab === "files" && (
            <div className="grid-2">
              <div className="card">
                <div className="card-header">
                  <div>
                    <h3 className="card-title">仓库文件浏览</h3>
                    <p className="card-desc">共 {filteredFiles.length} 个文件</p>
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <input
                      className="input"
                      placeholder="搜索文件路径..."
                      value={fileQuery}
                      onChange={(e) => setFileQuery(e.target.value)}
                      style={{ width: 170, height: 34 }}
                    />
                    <select
                      className="select"
                      style={{ height: 34 }}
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
                </div>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>文件路径</th>
                        <th>版本</th>
                        <th>大小</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredFiles.map((f) => (
                        <tr key={f.fileId}>
                          <td className="mono">{f.path}</td>
                          <td>
                            <span className="tag indigo">v{f.version}</span>
                          </td>
                          <td>{formatBytes(f.size)}</td>
                          <td style={{ textAlign: "right" }}>
                            <button
                              className="btn btn-secondary btn-sm"
                              onClick={() => void loadVersions(f)}
                            >
                              版本历史
                            </button>
                          </td>
                        </tr>
                      ))}
                      {filteredFiles.length === 0 && (
                        <tr>
                          <td colSpan={4} className="empty-state">
                            未找到匹配的文件
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="card">
                <div className="card-header">
                  <div>
                    <h3 className="card-title">
                      {selectedFile ? "历史版本" : "版本恢复面板"}
                    </h3>
                    <p className="card-desc mono">
                      {selectedFile ? selectedFile.path : "点击左侧任意文件的「版本历史」查看快照"}
                    </p>
                  </div>
                </div>
                {selectedFile ? (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>版本</th>
                          <th>保存时间</th>
                          <th></th>
                        </tr>
                      </thead>
                      <tbody>
                        {versions.map((v) => (
                          <tr key={v.version}>
                            <td>
                              <span className="tag indigo">v{v.version}</span>
                            </td>
                            <td>{new Date(v.createdAt).toLocaleString()}</td>
                            <td style={{ textAlign: "right" }}>
                              <button
                                className="btn btn-secondary btn-sm"
                                onClick={() => void handleRestoreVersion(selectedFile, v.version)}
                              >
                                恢复此版本
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="empty-state">可随时将任意笔记恢复到历史版本并推送到所有设备</div>
                )}
              </div>
            </div>
          )}

          {tab === "settings" && (
            <div className="grid-2">
              <div className="card">
                <div className="card-header">
                  <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                    <span className="kpi-icon indigo">
                      <IconShield />
                    </span>
                    <div>
                      <h3 className="card-title">入网安全密钥 (Bootstrap Secret)</h3>
                      <p className="card-desc">
                        用于新设备首次注册与新管理员注册；修改后立即持久化生效，无需重启服务。
                      </p>
                    </div>
                  </div>
                </div>

                <form onSubmit={(e) => void handleSaveBootstrapSecret(e)}>
                  <div className="field">
                    <label>当前 Bootstrap Secret</label>
                    <div style={{ display: "flex", gap: 8 }}>
                      <input
                        className="input mono"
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
                        className="btn btn-secondary"
                        onClick={() => setShowSecret((s) => !s)}
                      >
                        {showSecret ? "隐藏" : "显示"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        onClick={() => void handleCopySecret()}
                      >
                        复制
                      </button>
                    </div>
                  </div>

                  <div style={{ display: "flex", gap: 10, marginTop: 18 }}>
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={savingSettings}
                    >
                      {savingSettings ? "保存中..." : "保存新密钥"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={handleGenerateRandomSecret}
                    >
                      随机生成高强度密钥
                    </button>
                  </div>
                </form>
              </div>

              <div className="card">
                <div className="card-header">
                  <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                    <span className="kpi-icon amber">
                      <IconHardDrive />
                    </span>
                    <div>
                      <h3 className="card-title">历史保留策略与垃圾回收 (GC)</h3>
                      <p className="card-desc">
                        服务端每 24 小时自动清理过期历史版本与孤儿对象（始终保留每个文件的最新版本与全部插件包）。
                      </p>
                    </div>
                  </div>
                </div>

                <form onSubmit={(e) => void handleSaveRetention(e)}>
                  <div className="field">
                    <label>历史版本保留天数</label>
                    <input
                      className="input"
                      type="number"
                      min={1}
                      max={3650}
                      required
                      value={historyRetentionDays}
                      onChange={(e) => setHistoryRetentionDays(Number(e.target.value) || 1)}
                    />
                  </div>
                  <div className="field">
                    <label>单文件最多保留版本数</label>
                    <input
                      className="input"
                      type="number"
                      min={1}
                      max={1000}
                      required
                      value={maxVersionsPerFile}
                      onChange={(e) => setMaxVersionsPerFile(Number(e.target.value) || 1)}
                    />
                  </div>
                  <div className="field">
                    <label>整库快照最多保留份数 (.tar.gz)</label>
                    <input
                      className="input"
                      type="number"
                      min={1}
                      max={100}
                      required
                      value={maxBackups}
                      onChange={(e) => setMaxBackups(Number(e.target.value) || 1)}
                    />
                  </div>

                  <div style={{ display: "flex", gap: 10, marginTop: 18, flexWrap: "wrap" }}>
                    <button
                      type="submit"
                      className="btn btn-primary"
                      disabled={savingSettings}
                    >
                      保存保留策略
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={runningGC}
                      onClick={() => void handleRunGC()}
                    >
                      {runningGC ? "清理中..." : "立即清理并释放空间"}
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
