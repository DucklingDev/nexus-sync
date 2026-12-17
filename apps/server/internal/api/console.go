package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"
)

func (s *Server) consoleSession(w http.ResponseWriter, r *http.Request) bool {
	w.Header().Set("Cache-Control", "no-store")
	if s.authenticateUserRequest(r) == nil {
		writeError(w, 401, "请重新登录")
		return false
	}
	return true
}

func (s *Server) consoleEvents(w http.ResponseWriter, r *http.Request) {
	if !s.consoleSession(w, r) {
		return
	}
	flush, ok := w.(http.Flusher)
	if !ok {
		writeError(w, 500, "stream unavailable")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("X-Accel-Buffering", "no")
	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()
	ch := s.hub.Changes()
	send := func(line string) bool {
		if _, err := fmt.Fprint(w, line+"\n\n"); err != nil {
			return false
		}
		flush.Flush()
		return true
	}
	if !send("data: ready") {
		return
	}
	for {
		select {
		case <-r.Context().Done():
			return
		case <-heartbeat.C:
			if s.authenticateUserRequest(r) == nil || !send(": ping") {
				return
			}
		case <-ch:
			ch = s.hub.Changes()
			if !send("data: change") {
				return
			}
		}
	}
}

func (s *Server) consoleModules(w http.ResponseWriter, r *http.Request) {
	if !s.consoleSession(w, r) {
		return
	}
	list, err := s.registrySvc.ConsoleModules(r.Context())
	if err != nil {
		writeError(w, 500, "读取插件页面失败")
		return
	}
	writeJSON(w, 200, list)
}
func (s *Server) consoleDocument(w http.ResponseWriter, r *http.Request) {
	if !s.consoleSession(w, r) {
		return
	}
	doc, err := s.registrySvc.ConsoleDocument(r.Context(), r.PathValue("plugin"), r.PathValue("digest"))
	if err != nil {
		writeError(w, 404, "插件页面已更新或停用")
		return
	}
	writeJSON(w, 200, map[string]string{"html": doc})
}

var moduleKey = regexp.MustCompile("^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$")

func (s *Server) consoleStorage(w http.ResponseWriter, r *http.Request) {
	if !s.consoleSession(w, r) {
		return
	}
	id := r.PathValue("plugin")
	if !s.registrySvc.ConsoleActive(r.Context(), id, r.PathValue("digest")) {
		writeError(w, 404, "插件已更新或停用")
		return
	}
	// Preserve the existing Ribbon namespace and its stricter layout validation.
	if id == "nexus-ribbon" {
		s.ribbon(w, r)
		return
	}
	vault := r.PathValue("vaultId")
	if !moduleKey.MatchString(id) || id == "ribbon" || id == "attachments" || id == "bookmarks" || id == "inbox" {
		writeError(w, 403, "保留命名空间")
		return
	}
	prefix := "__env/global/nexus-data/" + id + "/"
	files, err := s.syncSvc.ListActiveFiles(r.Context(), vault)
	if err != nil {
		writeError(w, 500, "读取仓库失败")
		return
	}
	if r.Method == http.MethodGet {
		entries := map[string]any{}
		total := int64(0)
		for _, f := range files {
			if !strings.HasPrefix(f.Path, prefix) || !strings.HasSuffix(f.Path, ".json") {
				continue
			}
			key := strings.TrimSuffix(strings.TrimPrefix(f.Path, prefix), ".json")
			if !moduleKey.MatchString(key) {
				continue
			}
			total += f.Size
			if total > 8<<20 {
				writeError(w, 413, "插件配置过大")
				return
			}
			data, err := s.syncSvc.Blobs().Get(f.SHA256)
			if err != nil || !json.Valid(data) {
				writeError(w, 422, "插件配置已加密或不可读")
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
		Value   json.RawMessage
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req) != nil || !moduleKey.MatchString(req.Key) || len(req.Value) == 0 || req.Version < 0 {
		writeError(w, 400, "无效的配置")
		return
	}
	path := prefix + req.Key + ".json"
	var version int64
	for _, f := range files {
		if f.Path == path {
			version = f.Version
			break
		}
	}
	if version != req.Version {
		writeError(w, 409, "配置已更新，请重新读取")
		return
	}
	s.saveConsoleJSON(w, r, vault, path, version, req.Value)
}
