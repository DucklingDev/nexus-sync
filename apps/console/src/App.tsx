import { useToast } from "./Toast";
import {ModuleFrame,type ModuleInfo} from "./Modules";
import {useLive} from "./live";
import {Glyph} from "./ribbon/Glyph";
import {RibbonPanel} from "./ribbon/Panel";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  storageUsage?: Record<"files" | "history" | "plugins" | "other", number>;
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

type NavTab = "overview" | "devices" | "plugins" | "module" | "ribbon" | "files" | "settings";
type ThemeMode = "light" | "dark";

const TAB_TITLES: Record<NavTab, string> = {
  overview: "概览与同步动态",
  devices: "设备管理中心",
  plugins: "私有插件仓库",
  module: "插件管理",
  ribbon: "工具栏管理",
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
  const [authError, setAuthError] = useToast("error");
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
  const [versionHistoryEnabled, setVersionHistoryEnabled] = useState<boolean | null>(null);
  const [historyRetentionDays, setHistoryRetentionDays] = useState<number>(90);
  const [maxVersionsPerFile, setMaxVersionsPerFile] = useState<number>(50);
  const [maxPluginVersions, setMaxPluginVersions] = useState<string>("");
  const [savedPluginLimit, setSavedPluginLimit] = useState<number | null>(null);
  const [maxBackups, setMaxBackups] = useState<number>(10);
  const [showSecret, setShowSecret] = useState<boolean>(false);
  const [savingSettings, setSavingSettings] = useState<boolean>(false);
  const [runningGC, setRunningGC] = useState<boolean>(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadOverwrite, setUploadOverwrite] = useState<boolean>(true);
  const [uploadingPlugin, setUploadingPlugin] = useState<boolean>(false);
  const [error, setError] = useToast("error");
  const [notice, setNotice] = useToast("success");

  const [modules,setModules]=useState<ModuleInfo[]>([]);
  const [moduleId,setModuleId]=useState("");
  const [expanded,setExpanded]=useState<Record<string,boolean>>({});
  const [section,setSection]=useState<"panel"|"settings">("panel");
  const activeModule=modules.find(m=>m.pluginId===moduleId);
  const {live,revision}=useLive(apiBase,currentUser?token:"");
  const [manualRefresh,refreshModules]=useState(0);
  const legacyRibbon=plugins.some(p=>p.pluginId==="nexus-ribbon"&&p.globalEnabled)&&
    !modules.some(m=>m.pluginId==="nexus-ribbon");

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
        if(res.status===404&&path==="/api/v1/admin/modules")return [];
        const text = await res.text();
        let msg = `HTTP ${res.status}`;
        try {
          const body = JSON.parse(text);
          if (typeof body?.error === "string") msg = body.error;
        } catch {
          if (text && !text.trim().startsWith("<")) msg += " · " + text.slice(0, 160);
        }
        if (res.status === 404 && path.startsWith("/api/v1/admin/ribbon/")) {
          msg = "当前服务端未加载工具栏接口，请重启已更新的 Nexus Server。";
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

  const latest=useRef({overview:0,files:0,versions:0});
  const loadAll = useCallback(async (background=false) => {
    if (!currentUser) return;
    const request=++latest.current.overview;
    try {
      if(!background)setError("");
      const [ov, pl, bk, st, pages] = await Promise.all([
        apiFetch("/api/v1/admin/overview") as Promise<OverviewData>,
        apiFetch("/api/v1/admin/plugins") as Promise<{ plugins: PluginSummary[] }>,
        apiFetch("/api/v1/backups") as Promise<{ backups: BackupInfo[] }>,
        background ? null : apiFetch("/api/v1/admin/settings") as Promise<{
          bootstrapSecret: string;
          versionHistoryEnabled?: boolean;
          historyRetentionDays: number;
          maxVersionsPerFile: number;
          maxPluginVersions?: number;
          maxBackups: number;
        }>,
        apiFetch("/api/v1/admin/modules") as Promise<ModuleInfo[]>
      ]);
      if(request!==latest.current.overview&&!st)return;
      if(st){
        setAdminBootstrapSecret(st.bootstrapSecret ?? "");
        setVersionHistoryEnabled(st.versionHistoryEnabled ?? null);
        if (st.historyRetentionDays) setHistoryRetentionDays(st.historyRetentionDays);
        if (st.maxVersionsPerFile) setMaxVersionsPerFile(st.maxVersionsPerFile);
        setSavedPluginLimit(st.maxPluginVersions ?? null);
        setMaxPluginVersions(String(st.maxPluginVersions ?? ""));
        if (st.maxBackups) setMaxBackups(st.maxBackups);
      }
      if(request!==latest.current.overview)return;
      setOverview(ov);
      setPlugins(pl.plugins ?? []);
      setBackups(bk.backups ?? []);
      setModules(pages);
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
      const request=++latest.current.files;
      try {
        const data = (await apiFetch(
          `/api/v1/vaults/${encodeURIComponent(vaultId)}/files`
        )) as { files: FileRecord[] };
        if(request===latest.current.files)setFiles(data.files ?? []);
      } catch (err) {
        setError(`加载文件失败：${String(err)}`);
      }
    },
    [apiFetch, currentUser]
  );

  const loadVersions = async (file: FileRecord) => {
    const request=++latest.current.versions;
    setSelectedFile(file);
    try {
      const data = (await apiFetch(
        `/api/v1/vaults/${encodeURIComponent(selectedVault)}/files/${encodeURIComponent(file.fileId)}/versions`
      )) as { versions: FileVersion[] };
      if(request===latest.current.versions)setVersions(data.versions ?? []);
    } catch (err) {
      setError(`加载版本历史失败：${String(err)}`);
    }
  };

  useEffect(() => {
    if (currentUser) void loadAll();
  }, [currentUser, loadAll]);

  useEffect(() => {
    if (currentUser && tab === "files" && selectedVault) {
      latest.current.versions++;setSelectedFile(null);setVersions([]);
      void loadFiles(selectedVault);
    }
  }, [currentUser, tab, selectedVault, loadFiles]);

  useEffect(()=>{
    if(!currentUser||!revision)return;
    void loadAll(true);
    if(tab==="files"){
      void loadFiles(selectedVault);
      if(selectedFile)void loadVersions(selectedFile);
    }
  },[revision]);

  useEffect(()=>{
    if(tab==="module"&&!activeModule)setTab("plugins");
    if(tab==="ribbon"&&!legacyRibbon){
      if(modules.some(m=>m.pluginId==="nexus-ribbon")){
        setModuleId("nexus-ribbon");setTab("module");
      }else setTab("plugins");
    }
  },[activeModule,legacyRibbon,modules,tab]);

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
          versionHistoryEnabled: versionHistoryEnabled ?? undefined,
          historyRetentionDays,
          maxVersionsPerFile,
          maxPluginVersions: savedPluginLimit === null ? undefined : Number(maxPluginVersions),
          maxBackups
        })
      });
      if (savedPluginLimit !== null) setSavedPluginLimit(Number(maxPluginVersions));
      setNotice(
        "已保存存储策略，将在下次清理时生效"
      );
    } catch (err) {
      setError(`保存存储设置失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingSettings(false);
    }
  };

  const handleRunGC = async () => {
    setError("");
    if (savedPluginLimit && !window.confirm(`按已保存的策略清理历史版本和快照，每个插件保留最近 ${savedPluginLimit} 个版本，另保留启用或锁定的版本。清理后无法回滚到已移除的版本。继续吗？`)) return;
    setRunningGC(true);
    try {
      const report = (await apiFetch("/api/v1/admin/gc?immediate=1", {
        method: "POST"
      })) as {
        prunedVersions: number;
        prunedPluginVersions?: number;
        prunedBackups: number;
        prunedBlobs: number;
        freedBytes: number;
      };
      setNotice(
        `清理完成：回收 ${report.prunedVersions} 个文件版本、${report.prunedPluginVersions ?? 0} 个插件版本、${report.prunedBlobs} 个孤儿对象、${report.prunedBackups} 份旧快照，共释放 ${formatBytes(report.freedBytes)}`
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

          <div className="toast-stack">{authError}</div>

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

        <nav className="nav-list" aria-label="主导航">
          <div className="nav-group" role="group" aria-label="系统功能">
            <span className="nav-heading" aria-hidden="true">系统功能</span>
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
          </div>
          {(legacyRibbon || modules.length > 0) && (
            <div className="nav-group" role="group" aria-label="插件功能">
              <span className="nav-heading" aria-hidden="true">插件功能</span>
              {legacyRibbon&&<button className={`nav-item ${tab === "ribbon" ? "active" : ""}`} onClick={()=>setTab("ribbon")}>
                <span className="nav-item-left"><Glyph name="panel-left"/> 工具栏管理</span>
              </button>}
              {modules.map(page=>{
                const id=page.pluginId;
                const active=tab==="module" && moduleId===id;
                const open=!!expanded[id];
                const select=(next:"panel"|"settings")=>{
                  setModuleId(id); setSection(next); setTab("module");
                };
                if(!page.splitNavigation)return (
                  <button key={id} title={page.title+" · "+page.version}
                    className={`nav-item ${active?"active":""}`} onClick={()=>select("panel")}>
                    <span className="nav-item-left"><Glyph name={page.icon||"box"}/> {page.title}</span>
                  </button>
                );
                return <div key={id} className="nav-branch">
                  <button title={page.title+" · "+page.version} aria-expanded={open}
                    className={`nav-item ${active&&!open?"active":""}`}
                    onClick={()=>setExpanded(prev=>({...prev,[id]:!prev[id]}))}>
                    <span className="nav-item-left"><Glyph name={page.icon||"box"}/> {page.title}</span>
                    <Glyph name={open?"down":"right"} size={15}/>
                  </button>
                  {open&&<div className="nav-children">
                    {(["panel","settings"] as const).map(key=>(
                      <button key={key} className={`nav-item ${active&&section===key?"active":""}`}
                        aria-current={active&&section===key?"page":undefined} onClick={()=>select(key)}>
                        <span className="nav-item-left">{key==="panel"?<IconDashboard/>:<IconSettings/>}
                          {key==="panel"?"面板":"设置"}
                        </span>
                      </button>
                    ))}
                  </div>}
                </div>;
              })}
            </div>
          )}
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
            <h2>{tab==="module"?activeModule?.title+(activeModule?.splitNavigation?(section==="panel"?" / 面板":" / 设置"):""):TAB_TITLES[tab]}</h2>
            <span className={`status-pill ${live ? "" : "offline"}`}>
              <span className="pulse-dot" />
              {live ? "实时更新中" : "自动重连中"}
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
            <button className="btn btn-secondary" onClick={() => {void loadAll();refreshModules(n=>n+1)}}>
              <IconRefresh /> 刷新
            </button>
          </div>
        </header>

        <div className="toast-stack">{error}{notice}</div>
        <main className="content">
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
                  {overview?.storageUsage ? (
                    <div className="kpi-sub" title="相同内容只计一次，优先计入当前文件，其次为插件包和历史版本">
                      当前文件 {formatBytes(overview.storageUsage.files)} · 历史 {formatBytes(overview.storageUsage.history)}
                      <br />插件包 {formatBytes(overview.storageUsage.plugins)} · 其他 {formatBytes(overview.storageUsage.other)}
                    </div>
                  ) : <div className="kpi-sub">SHA-256 内容寻址去重</div>}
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
                    上传后自动签名并推送至在线设备。包含管理页的插件会自动出现在左侧菜单。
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

          {tab==="module"&&activeModule&&<>
            {(overview?.vaults.length??0)>1&&<select className="select" aria-label="插件仓库范围" value={selectedVault} onChange={e=>setSelectedVault(e.target.value)}>
              {overview?.vaults.map(v=><option key={v.id} value={v.id}>{v.name}</option>)}
            </select>}
            <ModuleFrame key={activeModule.pluginId+activeModule.digest+selectedVault} info={activeModule} api={apiFetch}
              apiBase={apiBase} token={token}
              revision={revision+manualRefresh} context={{vault:selectedVault,theme,section:activeModule.splitNavigation?section:undefined,
                devices:(overview?.devices??[]).map(({id,name,online,platform})=>({id,name,online,platform}))}}/>
          </>}
          {tab === "ribbon" && (
            <RibbonPanel revision={revision+manualRefresh} key={selectedVault} api={apiFetch} vault={selectedVault}
              vaults={overview?.vaults??[]} select={setSelectedVault} />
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
                        {!versions.length && <tr><td colSpan={3} className="empty-state">暂无可恢复的历史版本</td></tr>}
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
                      <h3 className="card-title">文件版本与存储管理</h3>
                      <p className="card-desc">
                        每 24 小时按已保存的策略清理历史版本、旧插件包和快照。
                      </p>
                    </div>
                  </div>
                </div>

                <form onSubmit={(e) => void handleSaveRetention(e)}>
                  <div className="field">
                    <div style={{display:"flex", justifyContent:"space-between", alignItems:"center"}}>
                      <strong>文件版本管理</strong>
                      <button type="button" role="switch" aria-label="文件版本管理"
                        aria-checked={!!versionHistoryEnabled}
                        disabled={versionHistoryEnabled === null || savingSettings}
                        className={`switch-track ${versionHistoryEnabled ? "is-on" : ""}`}
                        onClick={() => setVersionHistoryEnabled(value => !value)}>
                        <span className="switch-thumb" />
                      </button>
                    </div>
                    <p className="card-desc">{versionHistoryEnabled === null ? "等待服务端提供版本管理设置，请检查服务端是否已更新。" :
                      versionHistoryEnabled ? "开启后为所有仓库保存文件历史，可按以下策略恢复旧版本。" :
                      "关闭后所有仓库继续同步，期间的修改不会生成可恢复版本。已有历史仍按以下策略清理，整库快照不受影响。"}</p>
                  </div>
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
                    <label htmlFor="plugin-version-limit">每个插件保留的最近版本数</label>
                    <input id="plugin-version-limit" className="input" type="number" min={0} required
                      disabled={savedPluginLimit === null || savingSettings || runningGC}
                      value={maxPluginVersions} onChange={e => setMaxPluginVersions(e.target.value)} />
                    <p className="card-desc">{savedPluginLimit === null ? "请更新并重启服务端以设置插件保留数量。" :
                      "按发布时间计算，稳定版和开发版合计。当前生效和平台锁定的版本额外保留。填 0 保留全部。"}</p>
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
                      保存存储设置
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={runningGC || savingSettings || (savedPluginLimit !== null && String(savedPluginLimit) !== maxPluginVersions)}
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
