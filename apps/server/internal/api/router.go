package api

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/nexus-sync/nexus/apps/server/internal/auth"
	"github.com/nexus-sync/nexus/apps/server/internal/backup"
	"github.com/nexus-sync/nexus/apps/server/internal/registry"
	"github.com/nexus-sync/nexus/apps/server/internal/storage"
	syncsvc "github.com/nexus-sync/nexus/apps/server/internal/sync"
	"github.com/nexus-sync/nexus/apps/server/internal/ws"
)

const maxBlobSizeBytes = 100 << 20 // 100 MiB per blob upload

type Server struct {
	authSvc       *auth.Service
	syncSvc       *syncsvc.Service
	registrySvc   *registry.Service
	backupSvc     *backup.Service
	publishSecret string
	consoleDir    string
	hub           *ws.Hub
	mux           *http.ServeMux
}

func NewServer(
	authSvc *auth.Service,
	syncSvc *syncsvc.Service,
	registrySvc *registry.Service,
	backupSvc *backup.Service,
	publishSecret string,
	consoleDir string,
	hub *ws.Hub,
) *Server {
	s := &Server{
		authSvc:       authSvc,
		syncSvc:       syncSvc,
		registrySvc:   registrySvc,
		backupSvc:     backupSvc,
		publishSecret: publishSecret,
		consoleDir:    consoleDir,
		hub:           hub,
		mux:           http.NewServeMux(),
	}
	s.routes()
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Nexus-Publish-Secret")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	s.mux.ServeHTTP(w, r)
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /api/v1/admin/events", s.consoleEvents)
	s.mux.HandleFunc("GET /api/v1/admin/modules", s.consoleModules)
	s.mux.HandleFunc("GET /api/v1/admin/modules/{plugin}/{digest}", s.consoleDocument)
	s.mux.HandleFunc("GET /api/v1/admin/modules/{plugin}/{digest}/storage/{vaultId}", s.consoleStorage)
	s.mux.HandleFunc("PUT /api/v1/admin/modules/{plugin}/{digest}/storage/{vaultId}", s.consoleStorage)
	s.mux.HandleFunc("GET /api/v1/health", s.handleHealth)
	s.mux.HandleFunc("GET /api/v1/auth/status", s.handleAuthStatus)
	s.mux.HandleFunc("POST /api/v1/auth/register", s.handleRegisterUser)
	s.mux.HandleFunc("POST /api/v1/auth/login", s.handleLoginUser)
	s.mux.HandleFunc("POST /api/v1/auth/logout", s.handleLogoutUser)
	s.mux.HandleFunc("POST /api/v1/devices/register", s.handleRegisterDevice)
	s.mux.HandleFunc("GET /api/v1/devices", s.handleListDevices)
	s.mux.HandleFunc("POST /api/v1/devices/{id}/revoke", s.handleRevokeDevice)
	s.mux.HandleFunc("GET /api/v1/ws", s.handleWS)

	// V0.2 Sync endpoints
	s.mux.HandleFunc("PUT /api/v1/vaults/{vaultId}/blobs/{sha256}", s.handlePutBlob)
	s.mux.HandleFunc("GET /api/v1/vaults/{vaultId}/blobs/{sha256}", s.handleGetBlob)
	s.mux.HandleFunc("POST /api/v1/vaults/{vaultId}/files/push", s.handlePushFile)
	s.mux.HandleFunc("GET /api/v1/vaults/{vaultId}/changes", s.handleListChanges)

	// V0.3 Private Plugin Registry endpoints
	s.mux.HandleFunc("POST /api/v1/registry/plugins/publish", s.handlePublishPlugin)
	s.mux.HandleFunc("POST /api/v1/registry/plugins/upload-zip", s.handleUploadPluginZip)
	s.mux.HandleFunc("POST /api/v1/registry/plugins/{pluginId}/rollback", s.handleRollbackPlugin)
	s.mux.HandleFunc("POST /api/v1/registry/plugins/{pluginId}/policy", s.handleSetPluginPolicy)
	s.mux.HandleFunc("POST /api/v1/registry/plugins/{pluginId}/toggle", s.handleTogglePluginGlobal)
	s.mux.HandleFunc("POST /api/v1/registry/plugins/{pluginId}/device-policy", s.handleSetPluginDevicePolicy)
	s.mux.HandleFunc("GET /api/v1/registry/desired", s.handleDesiredPlugins)
	s.mux.HandleFunc("GET /api/v1/registry/blobs/{sha256}", s.handleGetRegistryBlob)

	// V1.0 Admin, Version History, Restore & Backup endpoints
	s.mux.HandleFunc("GET /api/v1/admin/overview", s.handleAdminOverview)
	s.mux.HandleFunc("GET /api/v1/admin/ribbon/{vaultId}", s.ribbon)
	s.mux.HandleFunc("PUT /api/v1/admin/ribbon/{vaultId}", s.ribbon)
	s.mux.HandleFunc("GET /api/v1/admin/plugins", s.handleAdminPlugins)
	s.mux.HandleFunc("GET /api/v1/admin/settings", s.handleGetAdminSettings)
	s.mux.HandleFunc("PUT /api/v1/admin/settings", s.handleUpdateAdminSettings)
	s.mux.HandleFunc("POST /api/v1/admin/gc", s.handleRunGC)
	s.mux.HandleFunc("GET /api/v1/vaults/{vaultId}/files", s.handleListFiles)
	s.mux.HandleFunc("GET /api/v1/vaults/{vaultId}/files/content", s.handleGetFileContent)
	s.mux.HandleFunc("POST /api/v1/vaults/{vaultId}/files/upload", s.handleUploadFile)
	s.mux.HandleFunc("DELETE /api/v1/vaults/{vaultId}/files", s.handleDeleteFile)
	s.mux.HandleFunc("GET /api/v1/vaults/{vaultId}/files/{fileId}/versions", s.handleListFileVersions)
	s.mux.HandleFunc("POST /api/v1/vaults/{vaultId}/files/{fileId}/restore", s.handleRestoreFileVersion)
	s.mux.HandleFunc("POST /api/v1/vaults/{vaultId}/backup", s.handleCreateBackup)
	s.mux.HandleFunc("GET /api/v1/backups", s.handleListBackups)

	// Serve Nexus Console web UI if built console directory exists
	if s.consoleDir != "" {
		s.mux.Handle("/", s.consoleFileHandler())
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"status":          "ok",
		"protocolVersion": ws.ProtocolVersion,
		"serverTime":      time.Now().UTC().Format(time.RFC3339),
	})
}

func (s *Server) handleAuthStatus(w http.ResponseWriter, r *http.Request) {
	initialized, err := s.authSvc.HasUsers(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to check auth status")
		return
	}
	user := s.authenticateUserRequest(r)
	writeJSON(w, http.StatusOK, map[string]any{
		"initialized":   initialized,
		"authenticated": user != nil,
		"user":          user,
	})
}

func (s *Server) handleRegisterUser(w http.ResponseWriter, r *http.Request) {
	var input auth.RegisterUserInput
	if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}
	res, err := s.authSvc.RegisterUser(r.Context(), input)
	if err != nil {
		switch {
		case errors.Is(err, auth.ErrInvalidInput):
			writeError(w, http.StatusBadRequest, err.Error())
		case errors.Is(err, auth.ErrInvalidBootstrapSecret):
			writeError(w, http.StatusForbidden, "注册新账号需要正确的 Bootstrap Secret")
		case errors.Is(err, auth.ErrUserExists):
			writeError(w, http.StatusConflict, "用户名已存在")
		default:
			writeError(w, http.StatusInternalServerError, "failed to register user")
		}
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func (s *Server) handleLoginUser(w http.ResponseWriter, r *http.Request) {
	var input auth.LoginInput
	if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}
	res, err := s.authSvc.LoginUser(r.Context(), input)
	if err != nil {
		if errors.Is(err, auth.ErrInvalidCredentials) {
			writeError(w, http.StatusUnauthorized, "用户名或密码错误")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to login")
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleLogoutUser(w http.ResponseWriter, r *http.Request) {
	token := extractBearerToken(r)
	_ = s.authSvc.LogoutSession(r.Context(), token)
	writeJSON(w, http.StatusOK, map[string]any{"loggedOut": true})
}

func (s *Server) handleRegisterDevice(w http.ResponseWriter, r *http.Request) {
	var input auth.RegisterInput
	if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}

	res, err := s.authSvc.RegisterDevice(r.Context(), input)
	if err != nil {
		switch {
		case errors.Is(err, auth.ErrInvalidBootstrapSecret):
			writeError(w, http.StatusUnauthorized, err.Error())
		case errors.Is(err, auth.ErrInvalidPlatform):
			writeError(w, http.StatusBadRequest, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "failed to register device")
		}
		return
	}
	s.hub.NotifyConsole()
	writeJSON(w, http.StatusCreated, res)
}

func (s *Server) handleListDevices(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeAdminOrDevice(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	devices, err := s.authSvc.ListDevices(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list devices")
		return
	}
	for i := range devices {
		devices[i].Online = s.hub.IsOnline(devices[i].ID)
	}
	writeJSON(w, http.StatusOK, map[string]any{"devices": devices})
}

func (s *Server) handleRevokeDevice(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeAdminOrDevice(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	deviceID := r.PathValue("id")
	if err := s.authSvc.RevokeDevice(r.Context(), deviceID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to revoke device")
		return
	}
	s.hub.Disconnect(deviceID)
	s.hub.NotifyConsole()
	writeJSON(w, http.StatusOK, map[string]any{"revoked": true, "deviceId": deviceID})
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	device, err := s.authenticateRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	s.hub.ServeWS(w, r, device)
}

func (s *Server) handlePutBlob(w http.ResponseWriter, r *http.Request) {
	if _, err := s.authenticateRequest(r); err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	sha := r.PathValue("sha256")
	body := http.MaxBytesReader(w, r.Body, maxBlobSizeBytes)
	data, err := io.ReadAll(body)
	if err != nil {
		writeError(w, http.StatusBadRequest, "failed to read blob body")
		return
	}
	if err := s.syncSvc.Blobs().Put(sha, data); err != nil {
		switch {
		case errors.Is(err, storage.ErrInvalidHash), errors.Is(err, storage.ErrHashMismatch):
			writeError(w, http.StatusBadRequest, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "failed to store blob")
		}
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"sha256": sha, "size": len(data)})
}

func (s *Server) handleGetBlob(w http.ResponseWriter, r *http.Request) {
	if _, err := s.authenticateRequest(r); err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	sha := r.PathValue("sha256")
	data, err := s.syncSvc.Blobs().Get(sha)
	if err != nil {
		switch {
		case errors.Is(err, storage.ErrInvalidHash):
			writeError(w, http.StatusBadRequest, err.Error())
		case errors.Is(err, storage.ErrBlobNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "failed to read blob")
		}
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Content-SHA256", sha)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func (s *Server) handlePushFile(w http.ResponseWriter, r *http.Request) {
	device, err := s.authenticateRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	vaultID := r.PathValue("vaultId")
	var input syncsvc.PushInput
	if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}

	res, err := s.syncSvc.PushFile(r.Context(), vaultID, device.ID, input)
	if err != nil {
		var conflictErr *syncsvc.ConflictError
		switch {
		case errors.As(err, &conflictErr):
			writeJSON(w, http.StatusConflict, map[string]any{
				"error":      "conflict",
				"serverFile": conflictErr.ServerFile,
			})
		case errors.Is(err, syncsvc.ErrInvalidPath), errors.Is(err, syncsvc.ErrBlobMissing):
			writeError(w, http.StatusBadRequest, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "failed to push file")
		}
		return
	}

	if res.Event.Seq > 0 {
		s.hub.BroadcastExcept(device.ID, "sync.change", map[string]any{
			"vaultId": vaultID,
			"event":   res.Event,
		})
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleListChanges(w http.ResponseWriter, r *http.Request) {
	if _, err := s.authenticateRequest(r); err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	vaultID := r.PathValue("vaultId")
	sinceSeq, _ := strconv.ParseInt(r.URL.Query().Get("since"), 10, 64)
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))

	changes, err := s.syncSvc.ListChanges(r.Context(), vaultID, sinceSeq, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list changes")
		return
	}
	writeJSON(w, http.StatusOK, changes)
}

func (s *Server) authorizePublisher(r *http.Request) bool {
	if s.authenticateUserRequest(r) != nil {
		return true
	}
	provided := r.Header.Get("X-Nexus-Publish-Secret")
	if provided == "" || s.publishSecret == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(s.publishSecret)) == 1
}

func (s *Server) handlePublishPlugin(w http.ResponseWriter, r *http.Request) {
	if !s.authorizePublisher(r) {
		writeError(w, http.StatusForbidden, "publish secret required")
		return
	}
	var input registry.PublishInput
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBlobSizeBytes)).Decode(&input); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}

	rel, err := s.registrySvc.Publish(r.Context(), input)
	if err != nil {
		switch {
		case errors.Is(err, registry.ErrInvalidPluginID),
			errors.Is(err, registry.ErrInvalidSignature),
			errors.Is(err, registry.ErrInvalidChannel):
			writeError(w, http.StatusBadRequest, err.Error())
		case errors.Is(err, registry.ErrDowngradeNotAllowed):
			writeError(w, http.StatusConflict, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, err.Error())
		}
		return
	}

	s.hub.BroadcastExcept("", "plugin.update", map[string]any{
		"pluginId": rel.PluginID,
		"version":  rel.Version,
		"action":   "release",
	})
	writeJSON(w, http.StatusCreated, rel)
}

func (s *Server) handleUploadPluginZip(w http.ResponseWriter, r *http.Request) {
	if !s.authorizePublisher(r) {
		writeError(w, http.StatusForbidden, "admin login or publish secret required")
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, 50<<20) // 50 MiB max zip
	if err := r.ParseMultipartForm(50 << 20); err != nil {
		writeError(w, http.StatusBadRequest, "请上传有效的 .zip 压缩包（最大 50MB）")
		return
	}

	file, _, err := r.FormFile("file")
	if err != nil {
		writeError(w, http.StatusBadRequest, "缺少 file 上传字段")
		return
	}
	defer file.Close()

	zipBytes, err := io.ReadAll(file)
	if err != nil {
		writeError(w, http.StatusBadRequest, "读取压缩包失败")
		return
	}

	channel := r.FormValue("channel")
	if channel == "" {
		channel = "stable"
	}
	overwrite := r.FormValue("overwrite") == "true" || r.FormValue("overwrite") == "1"

	rel, err := s.registrySvc.PublishFromZip(r.Context(), zipBytes, channel, overwrite)
	if err != nil {
		if errors.Is(err, registry.ErrDowngradeNotAllowed) {
			writeError(w, http.StatusConflict, "该版本已存在或低于当前版本（可勾选「覆盖同版本」后重试）")
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	s.hub.BroadcastExcept("", "plugin.update", map[string]any{
		"pluginId": rel.PluginID,
		"version":  rel.Version,
		"action":   "release",
	})
	writeJSON(w, http.StatusCreated, rel)
}

func (s *Server) handleRollbackPlugin(w http.ResponseWriter, r *http.Request) {
	if !s.authorizePublisher(r) {
		writeError(w, http.StatusForbidden, "publish secret required")
		return
	}
	pluginID := r.PathValue("pluginId")
	var req struct {
		TargetVersion string `json:"targetVersion"`
		Channel       string `json:"channel"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}
	rel, err := s.registrySvc.Rollback(r.Context(), pluginID, req.Channel, req.TargetVersion)
	if err != nil {
		if errors.Is(err, registry.ErrReleaseNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	s.hub.BroadcastExcept("", "plugin.update", map[string]any{
		"pluginId": rel.PluginID,
		"version":  rel.Version,
		"action":   "rollback",
	})
	writeJSON(w, http.StatusOK, rel)
}

func (s *Server) handleSetPluginPolicy(w http.ResponseWriter, r *http.Request) {
	if !s.authorizePublisher(r) {
		writeError(w, http.StatusForbidden, "publish secret required")
		return
	}
	pluginID := r.PathValue("pluginId")
	var input registry.PolicyInput
	if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}
	input.PluginID = pluginID
	if err := s.registrySvc.SetPolicy(r.Context(), input); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.hub.BroadcastExcept("", "plugin.update", map[string]any{
		"pluginId": pluginID,
		"version":  input.PinnedVersion,
		"action":   "policy",
	})
	writeJSON(w, http.StatusOK, map[string]any{"updated": true})
}

func (s *Server) handleTogglePluginGlobal(w http.ResponseWriter, r *http.Request) {
	if !s.authorizePublisher(r) {
		writeError(w, http.StatusForbidden, "admin login or publish secret required")
		return
	}
	pluginID := r.PathValue("pluginId")
	var req struct {
		Enabled bool `json:"enabled"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}
	if err := s.registrySvc.SetGlobalEnabled(r.Context(), pluginID, req.Enabled); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.hub.BroadcastExcept("", "plugin.update", map[string]any{
		"pluginId": pluginID,
		"action":   "policy",
	})
	writeJSON(w, http.StatusOK, map[string]any{"updated": true, "globalEnabled": req.Enabled})
}

func (s *Server) handleSetPluginDevicePolicy(w http.ResponseWriter, r *http.Request) {
	if !s.authorizePublisher(r) {
		writeError(w, http.StatusForbidden, "admin login or publish secret required")
		return
	}
	pluginID := r.PathValue("pluginId")
	var req struct {
		DeviceID string `json:"deviceId"`
		Enabled  bool   `json:"enabled"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}
	if err := s.registrySvc.SetDevicePolicy(r.Context(), pluginID, req.DeviceID, req.Enabled); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	s.hub.BroadcastExcept("", "plugin.update", map[string]any{
		"pluginId": pluginID,
		"action":   "policy",
	})
	writeJSON(w, http.StatusOK, map[string]any{"updated": true, "deviceId": req.DeviceID, "enabled": req.Enabled})
}

func (s *Server) handleDesiredPlugins(w http.ResponseWriter, r *http.Request) {
	device, err := s.authenticateRequest(r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	platform := r.URL.Query().Get("platform")
	if platform == "" {
		platform = device.Platform
	}
	desired, err := s.registrySvc.DesiredForDevice(r.Context(), device.ID, platform)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to compute desired plugins")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"platform": platform,
		"plugins":  desired,
	})
}

func (s *Server) handleGetRegistryBlob(w http.ResponseWriter, r *http.Request) {
	if _, err := s.authenticateRequest(r); err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	sha := r.PathValue("sha256")
	data, err := s.registrySvc.Blobs().Get(sha)
	if err != nil {
		switch {
		case errors.Is(err, storage.ErrInvalidHash):
			writeError(w, http.StatusBadRequest, err.Error())
		case errors.Is(err, storage.ErrBlobNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "failed to read plugin blob")
		}
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Content-SHA256", sha)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

func (s *Server) authorizeAdminOrDevice(r *http.Request) bool {
	if s.authorizePublisher(r) {
		return true
	}
	_, err := s.authenticateRequest(r)
	return err == nil
}

func (s *Server) handleAdminOverview(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeAdminOrDevice(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	ctx := r.Context()
	vaults, err := s.syncSvc.ListVaults(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list vaults")
		return
	}
	devices, err := s.authSvc.ListDevices(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list devices")
		return
	}
	onlineCount := 0
	for i := range devices {
		devices[i].Online = s.hub.IsOnline(devices[i].ID)
		if devices[i].Online {
			onlineCount++
		}
	}
	plugins, err := s.registrySvc.ListPlugins(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list plugins")
		return
	}
	activity, err := s.syncSvc.RecentActivity(ctx, 20)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list activity")
		return
	}
	usage, err := s.syncSvc.StorageUsage(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to measure storage")
		return
	}
	totalFiles := 0
	for _, v := range vaults {
		totalFiles += v.FileCount
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"status":         "running",
		"vaults":         vaults,
		"totalFiles":     totalFiles,
		"devices":        devices,
		"onlineDevices":  onlineCount,
		"pluginCount":    len(plugins),
		"storageBytes":   usage["total"],
		"storageUsage":   usage,
		"recentActivity": activity,
		"serverTime":     time.Now().UTC().Format(time.RFC3339),
	})
}

func (s *Server) handleAdminPlugins(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeAdminOrDevice(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	plugins, err := s.registrySvc.ListPlugins(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list plugins")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"plugins": plugins})
}

func (s *Server) handleGetAdminSettings(w http.ResponseWriter, r *http.Request) {
	if !s.authorizePublisher(r) {
		writeError(w, http.StatusUnauthorized, "admin login required")
		return
	}
	secret, err := s.authSvc.GetBootstrapSecret(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load settings")
		return
	}
	retention := backup.DefaultRetentionPolicy()
	if s.backupSvc != nil {
		retention = s.backupSvc.GetRetentionPolicy(r.Context())
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"bootstrapSecret":       secret,
		"versionHistoryEnabled": retention.VersionHistoryEnabled,
		"historyRetentionDays":  retention.HistoryRetentionDays,
		"maxVersionsPerFile":    retention.MaxVersionsPerFile,
		"maxPluginVersions":     retention.MaxPluginVersions,
		"maxBackups":            retention.MaxBackups,
	})
}

func (s *Server) handleUpdateAdminSettings(w http.ResponseWriter, r *http.Request) {
	if !s.authorizePublisher(r) {
		writeError(w, http.StatusUnauthorized, "admin login required")
		return
	}
	var req struct {
		BootstrapSecret       *string `json:"bootstrapSecret"`
		VersionHistoryEnabled *bool   `json:"versionHistoryEnabled"`
		HistoryRetentionDays  *int    `json:"historyRetentionDays"`
		MaxVersionsPerFile    *int    `json:"maxVersionsPerFile"`
		MaxPluginVersions     *int    `json:"maxPluginVersions"`
		MaxBackups            *int    `json:"maxBackups"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload")
		return
	}

	if req.BootstrapSecret != nil {
		if err := s.authSvc.SetBootstrapSecret(r.Context(), strings.TrimSpace(*req.BootstrapSecret)); err != nil {
			if errors.Is(err, auth.ErrWeakBootstrapSecret) {
				writeError(w, http.StatusBadRequest, "密钥长度至少需要 6 位字符")
				return
			}
			writeError(w, http.StatusInternalServerError, "failed to save bootstrap secret")
			return
		}
	}

	if s.backupSvc != nil && (req.VersionHistoryEnabled != nil || req.HistoryRetentionDays != nil || req.MaxVersionsPerFile != nil || req.MaxPluginVersions != nil || req.MaxBackups != nil) {
		cur := s.backupSvc.GetRetentionPolicy(r.Context())
		if req.VersionHistoryEnabled != nil {
			cur.VersionHistoryEnabled = *req.VersionHistoryEnabled
		}
		if req.HistoryRetentionDays != nil {
			cur.HistoryRetentionDays = *req.HistoryRetentionDays
		}
		if req.MaxVersionsPerFile != nil {
			cur.MaxVersionsPerFile = *req.MaxVersionsPerFile
		}
		if req.MaxPluginVersions != nil {
			cur.MaxPluginVersions = *req.MaxPluginVersions
		}
		if req.MaxBackups != nil {
			cur.MaxBackups = *req.MaxBackups
		}
		if err := s.backupSvc.SaveRetentionPolicy(r.Context(), cur); err != nil {
			writeError(w, http.StatusBadRequest, "插件保留数量不能为负数，其他保留数量至少为 1")
			return
		}
	}

	secret, _ := s.authSvc.GetBootstrapSecret(r.Context())
	retention := backup.DefaultRetentionPolicy()
	if s.backupSvc != nil {
		retention = s.backupSvc.GetRetentionPolicy(r.Context())
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"updated":               true,
		"bootstrapSecret":       secret,
		"versionHistoryEnabled": retention.VersionHistoryEnabled,
		"historyRetentionDays":  retention.HistoryRetentionDays,
		"maxVersionsPerFile":    retention.MaxVersionsPerFile,
		"maxPluginVersions":     retention.MaxPluginVersions,
		"maxBackups":            retention.MaxBackups,
	})
}

func (s *Server) handleRunGC(w http.ResponseWriter, r *http.Request) {
	if !s.authorizePublisher(r) {
		writeError(w, http.StatusUnauthorized, "admin login required")
		return
	}
	if s.backupSvc == nil {
		writeError(w, http.StatusNotImplemented, "backup service disabled")
		return
	}
	minAge := 5 * time.Minute
	if r.URL.Query().Get("immediate") == "1" {
		minAge = 0
	}
	report, err := s.backupSvc.RunGC(r.Context(), minAge)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.hub.NotifyConsole()
	writeJSON(w, http.StatusOK, report)
}

func (s *Server) handleListFiles(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeAdminOrDevice(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	vaultID := r.PathValue("vaultId")
	files, err := s.syncSvc.ListActiveFiles(r.Context(), vaultID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list files")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"vaultId": vaultID, "files": files})
}

func isProtectedSyncPath(p string) bool {
	return strings.HasPrefix(p, ".obsidian/") || strings.HasPrefix(p, "__env/") || strings.HasPrefix(p, "__dir__/")
}

func detectPreviewContentType(path string, data []byte) string {
	ext := strings.ToLower(filepath.Ext(path))
	switch ext {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".avif":
		return "image/avif"
	case ".bmp":
		return "image/bmp"
	case ".svg":
		return "image/svg+xml"
	case ".ico":
		return "image/x-icon"
	case ".mp4", ".m4v":
		return "video/mp4"
	case ".webm":
		return "video/webm"
	case ".mov":
		return "video/quicktime"
	case ".ogv":
		return "video/ogg"
	case ".mp3":
		return "audio/mpeg"
	case ".m4a":
		return "audio/mp4"
	case ".wav":
		return "audio/wav"
	case ".ogg", ".oga", ".opus":
		return "audio/ogg"
	case ".flac":
		return "audio/flac"
	case ".aac":
		return "audio/aac"
	case ".pdf":
		return "application/pdf"
	}
	if ct := mime.TypeByExtension(ext); ct != "" {
		return ct
	}
	if len(data) > 0 {
		return http.DetectContentType(data)
	}
	return "application/octet-stream"
}

func (s *Server) handleGetFileContent(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeAdminOrDevice(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	vaultID := r.PathValue("vaultId")
	reqPath := strings.TrimSpace(r.URL.Query().Get("path"))
	if reqPath == "" || isProtectedSyncPath(reqPath) {
		writeError(w, http.StatusBadRequest, "invalid file path")
		return
	}
	file, err := s.syncSvc.GetActiveFileByPath(r.Context(), vaultID, reqPath)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if file == nil {
		writeError(w, http.StatusNotFound, "file not found")
		return
	}
	data, err := s.syncSvc.Blobs().Get(file.SHA256)
	if err != nil {
		if errors.Is(err, storage.ErrBlobNotFound) {
			writeError(w, http.StatusNotFound, "file content not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to read file content")
		return
	}
	ct := detectPreviewContentType(file.Path, data)
	w.Header().Set("Content-Type", ct)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Disposition", fmt.Sprintf("inline; filename=%q", filepath.Base(file.Path)))
	http.ServeContent(w, r, filepath.Base(file.Path), time.UnixMilli(file.Mtime), bytes.NewReader(data))
}

func (s *Server) handleDeleteFile(w http.ResponseWriter, r *http.Request) {
	if !s.authorizePublisher(r) {
		writeError(w, http.StatusUnauthorized, "admin login required")
		return
	}
	vaultID := r.PathValue("vaultId")
	reqPath := strings.TrimSpace(r.URL.Query().Get("path"))
	if reqPath == "" || isProtectedSyncPath(reqPath) {
		writeError(w, http.StatusBadRequest, "invalid file path")
		return
	}
	file, err := s.syncSvc.GetActiveFileByPath(r.Context(), vaultID, reqPath)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if file == nil {
		writeError(w, http.StatusNotFound, "file not found")
		return
	}
	res, err := s.syncSvc.PushFile(r.Context(), vaultID, "nexus-console", syncsvc.PushInput{
		FileID:      file.FileID,
		Path:        file.Path,
		BaseVersion: file.Version,
		SHA256:      file.SHA256,
		Size:        0,
		Mtime:       time.Now().UnixMilli(),
		Deleted:     true,
	})
	if err != nil {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	if res.Event.Seq > 0 {
		s.hub.BroadcastExcept("", "sync.change", map[string]any{
			"vaultId": vaultID,
			"event":   res.Event,
		})
	}
	s.hub.NotifyConsole()
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleUploadFile(w http.ResponseWriter, r *http.Request) {
	if !s.authorizePublisher(r) {
		writeError(w, http.StatusUnauthorized, "admin login required")
		return
	}
	vaultID := r.PathValue("vaultId")
	reqPath := strings.TrimSpace(r.URL.Query().Get("path"))
	if reqPath == "" || isProtectedSyncPath(reqPath) {
		writeError(w, http.StatusBadRequest, "invalid file path")
		return
	}

	limited := io.LimitReader(r.Body, maxBlobSizeBytes+1)
	data, err := io.ReadAll(limited)
	if err != nil {
		writeError(w, http.StatusBadRequest, "failed to read request body")
		return
	}
	if len(data) > maxBlobSizeBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "file exceeds 100 MiB limit")
		return
	}

	sum := sha256.Sum256(data)
	shaHex := hex.EncodeToString(sum[:])
	if err := s.syncSvc.Blobs().Put(shaHex, data); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to store blob")
		return
	}

	existing, err := s.syncSvc.GetActiveFileByPath(r.Context(), vaultID, reqPath)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	input := syncsvc.PushInput{
		Path:   reqPath,
		SHA256: shaHex,
		Size:   int64(len(data)),
		Mtime:  time.Now().UnixMilli(),
	}
	if existing != nil {
		input.FileID = existing.FileID
		input.BaseVersion = existing.Version
	}

	res, err := s.syncSvc.PushFile(r.Context(), vaultID, "nexus-console", input)
	if err != nil {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	if res.Event.Seq > 0 {
		s.hub.BroadcastExcept("", "sync.change", map[string]any{
			"vaultId": vaultID,
			"event":   res.Event,
		})
	}
	s.hub.NotifyConsole()
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleListFileVersions(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeAdminOrDevice(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	vaultID := r.PathValue("vaultId")
	fileID := r.PathValue("fileId")
	versions, err := s.syncSvc.ListFileVersions(r.Context(), vaultID, fileID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list file versions")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"fileId": fileID, "versions": versions})
}

func (s *Server) handleRestoreFileVersion(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeAdminOrDevice(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	vaultID := r.PathValue("vaultId")
	fileID := r.PathValue("fileId")
	var req struct {
		Version int64 `json:"version"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.Version <= 0 {
		writeError(w, http.StatusBadRequest, "invalid target version")
		return
	}

	res, err := s.syncSvc.RestoreFileVersion(r.Context(), vaultID, fileID, req.Version, "nexus-console")
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if res.Event.Seq > 0 {
		s.hub.BroadcastExcept("", "sync.change", map[string]any{
			"vaultId": vaultID,
			"event":   res.Event,
		})
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleCreateBackup(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeAdminOrDevice(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if s.backupSvc == nil {
		writeError(w, http.StatusNotImplemented, "backup service disabled")
		return
	}
	vaultID := r.PathValue("vaultId")
	info, err := s.backupSvc.CreateVaultSnapshot(r.Context(), vaultID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.hub.NotifyConsole()
	writeJSON(w, http.StatusCreated, info)
}

func (s *Server) handleListBackups(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeAdminOrDevice(r) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if s.backupSvc == nil {
		writeJSON(w, http.StatusOK, map[string]any{"backups": []any{}})
		return
	}
	list, err := s.backupSvc.ListBackups()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"backups": list})
}

func (s *Server) consoleFileHandler() http.Handler {
	fs := http.FileServer(http.Dir(s.consoleDir))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			http.NotFound(w, r)
			return
		}
		target := filepath.Join(s.consoleDir, filepath.Clean(r.URL.Path))
		if info, err := os.Stat(target); err == nil && !info.IsDir() {
			fs.ServeHTTP(w, r)
			return
		}
		indexFile := filepath.Join(s.consoleDir, "index.html")
		if _, err := os.Stat(indexFile); err == nil {
			http.ServeFile(w, r, indexFile)
			return
		}
		http.NotFound(w, r)
	})
}

func (s *Server) authenticateUserRequest(r *http.Request) *auth.User {
	token := extractBearerToken(r)
	if token == "" {
		return nil
	}
	u, err := s.authSvc.AuthenticateUserSession(r.Context(), token)
	if err != nil {
		return nil
	}
	return u
}

func extractBearerToken(r *http.Request) string {
	if header := r.Header.Get("Authorization"); strings.HasPrefix(header, "Bearer ") {
		return strings.TrimPrefix(header, "Bearer ")
	}
	if q := r.URL.Query().Get("token"); q != "" {
		return q
	}
	return ""
}

func (s *Server) authenticateRequest(r *http.Request) (*auth.Device, error) {
	return s.authSvc.Authenticate(r.Context(), extractBearerToken(r))
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}
