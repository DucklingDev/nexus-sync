package api

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	syncsvc "github.com/nexus-sync/nexus/apps/server/internal/sync"
)

const ribbonPrefix = "__env/global/nexus-data/ribbon/"

var layoutKey = regexp.MustCompile("^(global|desktop|mobile|device-[a-zA-Z0-9._-]+)$")
var ribbonColor = regexp.MustCompile("^#[a-fA-F0-9]{6}$")
var catalogKey = regexp.MustCompile("^catalog-[a-zA-Z0-9._-]+$")

func (s *Server) ribbon(w http.ResponseWriter, r *http.Request) {
	if s.authenticateUserRequest(r) == nil {
		writeError(w, 403, "需要管理员登录")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	vault := r.PathValue("vaultId")
	files, err := s.syncSvc.ListActiveFiles(r.Context(), vault)
	if err != nil {
		writeError(w, 500, "无法读取仓库")
		return
	}
	if r.Method == http.MethodGet {
		entries := map[string]any{}
		for _, f := range files {
			if !strings.HasPrefix(f.Path, ribbonPrefix) || !strings.HasSuffix(f.Path, ".json") {
				continue
			}
			key := strings.TrimSuffix(strings.TrimPrefix(f.Path, ribbonPrefix), ".json")
			if !layoutKey.MatchString(key) && !catalogKey.MatchString(key) {
				continue
			}
			data, err := s.syncSvc.Blobs().Get(f.SHA256)
			if err != nil || !json.Valid(data) {
				writeError(w, 422, "工具栏数据已加密或损坏，请使用设备内的 Ribbon 编辑器")
				return
			}
			entries[key] = map[string]any{"version": f.Version, "value": json.RawMessage(data)}
		}
		writeJSON(w, 200, entries)
		return
	}
	var req struct {
		Key     string
		Version int64
		Value   struct {
			Rows []struct {
				ID      string `json:"id"`
				Hidden  bool   `json:"hidden"`
				Label   string `json:"label,omitempty"`
				Icon    string `json:"icon,omitempty"`
				Command string `json:"command,omitempty"`
				Color   string `json:"color,omitempty"`
				Divider bool   `json:"divider,omitempty"`
				Group   string `json:"group,omitempty"`
			} `json:"rows"`
		}
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req) != nil || !layoutKey.MatchString(req.Key) || req.Version < 0 || req.Value.Rows == nil || len(req.Value.Rows) > 1000 {
		writeError(w, 400, "布局格式错误")
		return
	}
	seen := map[string]bool{}
	for _, row := range req.Value.Rows {
		if (row.Color != "" && !ribbonColor.MatchString(row.Color)) || row.ID == "" || seen[row.ID] || ((row.Command != "" || strings.HasPrefix(row.ID, "shortcut:")) && (row.Command == "" || row.ID != "shortcut:"+row.Command)) {
			writeError(w, 400, "按钮标识无效")
			return
		}
		seen[row.ID] = true
	}
	// Reject stale or deleted layouts before writing a blob. PushFile checks
	// the base version again inside its transaction.
	path := ribbonPrefix + req.Key + ".json"
	var version int64
	for _, f := range files {
		if f.Path == path {
			version = f.Version
			break
		}
	}
	if version != req.Version {
		writeError(w, 409, "布局已在其他设备更新，请刷新后再编辑")
		return
	}
	data, err := json.Marshal(req.Value)
	if err != nil {
		writeError(w, 400, "布局无法编码")
		return
	}
	s.saveConsoleJSON(w, r, vault, path, version, data)
}

func (s *Server) saveConsoleJSON(w http.ResponseWriter, r *http.Request, vault, path string, version int64, data []byte) {
	sha := fmt.Sprintf("%x", sha256.Sum256(data))
	if err := s.syncSvc.Blobs().Put(sha, data); err != nil {
		writeError(w, 500, "布局保存失败")
		return
	}
	res, err := s.syncSvc.PushFile(r.Context(), vault, "nexus-console", syncsvc.PushInput{
		Path: path, BaseVersion: version, SHA256: sha, Size: int64(len(data)), Mtime: time.Now().UnixMilli(),
	})
	if err != nil {
		var conflict *syncsvc.ConflictError
		if errors.As(err, &conflict) {
			writeError(w, 409, "布局已在其他设备更新，请刷新后再编辑")
			return
		}
		writeError(w, 500, "布局同步失败")
		return
	}
	if res.Event.Seq > 0 {
		s.hub.BroadcastExcept("nexus-console", "sync.change", map[string]any{"vaultId": vault, "event": res.Event})
	}
	writeJSON(w, 200, map[string]any{"version": res.File.Version, "value": json.RawMessage(data)})
}
