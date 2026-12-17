package api

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"github.com/nexus-sync/nexus/apps/server/internal/auth"
	"github.com/nexus-sync/nexus/apps/server/internal/database"
	"github.com/nexus-sync/nexus/apps/server/internal/registry"
	"github.com/nexus-sync/nexus/apps/server/internal/storage"
	syncsvc "github.com/nexus-sync/nexus/apps/server/internal/sync"
	"github.com/nexus-sync/nexus/apps/server/internal/ws"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func moduleServer(t *testing.T) (*Server, string) {
	t.Helper()
	db, err := database.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	blobs, err := storage.NewBlobStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a := auth.NewService(db, "example")
	session, err := a.RegisterUser(context.Background(), auth.RegisterUserInput{Username: "admin", Password: "test-password"})
	if err != nil {
		t.Fatal(err)
	}
	return NewServer(a, syncsvc.NewService(db, blobs), registry.NewService(db, blobs), nil, "test-secret", "", ws.NewHub(a)), session.Token
}

func moduleZip(t *testing.T, version, html string) []byte {
	var b bytes.Buffer
	z := zip.NewWriter(&b)
	for k, v := range map[string]string{
		"manifest.json": fmt.Sprintf(`{"id":"example","version":"%s","nexus":{"console":{"enabled":true,"title":"管理示例","entry":"console/index.html"}}}`, version),
		"main.js":       "main", "styles.css": "desktop", "console/index.html": html, "console/index.js": "alert(1)", "console/styles.css": "web",
	} {
		f, err := z.Create("example/" + k)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = f.Write([]byte(v)); err != nil {
			t.Fatal(err)
		}
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

type eventWriter struct {
	*httptest.ResponseRecorder
	lines chan string
}

func (w *eventWriter) Write(p []byte) (int, error) { w.lines <- string(p); return len(p), nil }

func TestConsoleModules(t *testing.T) {
	s, token := moduleServer(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	const root = "/api/v1/admin/modules"
	check := func(method, url, body, key string, status int) string {
		t.Helper()
		req := httptest.NewRequest(method, url, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+key)
		out := httptest.NewRecorder()
		s.ServeHTTP(out, req)
		if out.Code != status {
			t.Fatalf("%s status %d: %s", url, out.Code, out.Body.String())
		}
		return out.Body.String()
	}
	check("GET", root, "", "", 401)
	check("GET", "/api/v1/admin/events", "", "", 401)
	stream := &eventWriter{httptest.NewRecorder(), make(chan string, 8)}
	req := httptest.NewRequest("GET", "/api/v1/admin/events", nil).WithContext(ctx)
	req.Header.Set("Authorization", "Bearer "+token)
	done := make(chan struct{})
	go func() { defer close(done); s.ServeHTTP(stream, req) }()
	event := func(want string) {
		t.Helper()
		select {
		case v := <-stream.lines:
			if v != "data: "+want+"\n\n" {
				t.Fatalf("unexpected event %s", v)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timeout")
		}
	}
	event("ready")
	upload := func(data []byte) {
		var b bytes.Buffer
		form := multipart.NewWriter(&b)
		f, _ := form.CreateFormFile("file", "example.zip")
		f.Write(data)
		form.Close()
		r := httptest.NewRequest(http.MethodPost, "/api/v1/registry/plugins/upload-zip", &b)
		r.Header.Set("Content-Type", form.FormDataContentType())
		r.Header.Set("Authorization", "Bearer "+token)
		out := httptest.NewRecorder()
		s.ServeHTTP(out, r)
		if out.Code != 201 {
			t.Fatal(out.Body.String())
		}
		event("change")
	}
	upload(moduleZip(t, "1.0.0", `<link href="styles.css"><script src="index.js"></script>`))
	var pages []registry.ConsoleModule
	if err := json.Unmarshal([]byte(check("GET", root, "", token, 200)), &pages); err != nil || len(pages) != 1 {
		t.Fatal(pages, err)
	}
	page := root + "/example/" + pages[0].Digest
	check("GET", page, "", "", 401)
	doc := check("GET", page, "", token, 200)
	if !strings.Contains(doc, "data:text/javascript;base64,") || !strings.Contains(doc, "data:text/css;base64,") {
		t.Fatal(doc)
	}
	rel, err := s.registrySvc.GetRelease(ctx, "example", "1.0.0")
	if err != nil {
		t.Fatal(err)
	}
	css, _ := s.registrySvc.Blobs().Get(rel.StylesCssSHA256)
	if string(css) != "desktop" {
		t.Fatal("web assets overwrote client CSS")
	}
	addr := page + "/storage/Nexus"
	check("PUT", addr, `{"key":"../ribbon","value":true}`, token, 400)
	check("PUT", addr, `{"key":"layout","version":0,"value":{"test":true}}`, token, 200)
	event("change")
	check("PUT", addr, `{"key":"layout","version":0,"value":false}`, token, 409)
	if !strings.Contains(check("GET", addr, "", token, 200), `"test":true`) {
		t.Fatal("missing setting")
	}
	if _, err = s.registrySvc.PublishFromZip(ctx, moduleZip(t, "1.0.0", ""), "stable", true); err == nil {
		t.Fatal("accepted invalid overwrite")
	}
	check("GET", page, "", token, 200)
	upload(moduleZip(t, "1.1.0", "new"))
	check("GET", page, "", token, 404)
	if _, err = s.registrySvc.Rollback(ctx, "example", "stable", "1.0.0"); err != nil {
		t.Fatal(err)
	}
	check("GET", page, "", token, 200)
	if err = s.registrySvc.SetGlobalEnabled(ctx, "example", false); err != nil {
		t.Fatal(err)
	}
	check("GET", addr, "", token, 404)
	if strings.TrimSpace(check("GET", root, "", token, 200)) != "[]" {
		t.Fatal("disabled module visible")
	}
	if path := os.Getenv("NEXUS_TEST_RIBBON_ZIP"); path != "" {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		upload(data)
		list, err := s.registrySvc.ConsoleModules(ctx)
		if err != nil || len(list) != 1 || list[0].PluginID != "nexus-ribbon" {
			t.Fatal(list, err)
		}
		r := root + "/nexus-ribbon/" + list[0].Digest
		if !strings.Contains(check("GET", r, "", token, 200), "data:text/javascript;base64,") {
			t.Fatal("missing Ribbon script")
		}
		check("PUT", r+"/storage/Nexus", `{"key":"device-mobile","value":{"rows":[]}}`, token, 200)
		event("change")
		if !strings.Contains(check("GET", "/api/v1/admin/ribbon/Nexus", "", token, 200), "device-mobile") {
			t.Fatal("incompatible Ribbon storage")
		}
	}
	if path := os.Getenv("NEXUS_TEST_ATTACHMENTS_ZIP"); path != "" {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		upload(data)
		list, err := s.registrySvc.ConsoleModules(ctx)
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, module := range list {
			if module.PluginID == "nexus-attachments" {
				found = module.SplitNavigation
				endpoint := root + "/nexus-attachments/" + module.Digest + "/storage/Nexus"
				check("PUT", endpoint, `{"key":"rules","version":0,"value":{"root":"Attachments","mode":"original","auto":false,"excluded":[],"hideFolder":true}}`, token, 200)
				event("change")
				if !strings.Contains(check("GET", endpoint, "", token, 200), `"hideFolder":true`) {
					t.Fatal("missing hide setting")
				}
			} else if module.SplitNavigation {
				t.Fatal("unexpected nested menu")
			}
		}
		if !found {
			t.Fatal("missing split attachment menu")
		}
	}
	cancel()
	<-done
}
