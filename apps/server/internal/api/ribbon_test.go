package api

import (
	"context"
	"crypto/sha256"
	"fmt"
	"github.com/nexus-sync/nexus/apps/server/internal/auth"
	"github.com/nexus-sync/nexus/apps/server/internal/database"
	"github.com/nexus-sync/nexus/apps/server/internal/storage"
	syncsvc "github.com/nexus-sync/nexus/apps/server/internal/sync"
	"github.com/nexus-sync/nexus/apps/server/internal/ws"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRibbonLayouts(t *testing.T) {
	db, err := database.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	blobs, err := storage.NewBlobStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a := auth.NewService(db, "bootstrap")
	svc := syncsvc.NewService(db, blobs)
	srv := NewServer(a, svc, nil, nil, "secret", "", ws.NewHub(a))
	session, err := a.RegisterUser(context.Background(), auth.RegisterUserInput{Username: "test-admin", Password: "test-password", BootstrapSecret: "bootstrap"})
	if err != nil {
		t.Fatal(err)
	}
	check := func(method, body, token string, status int) string {
		t.Helper()
		req := httptest.NewRequest(method, "/api/v1/admin/ribbon/Nexus", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		out := httptest.NewRecorder()
		srv.ServeHTTP(out, req)
		if out.Code != status {
			t.Fatalf("status %d: %s", out.Code, out.Body.String())
		}
		return out.Body.String()
	}
	check("GET", "", "", 403)
	check("GET", "", "wrong-token", 403)
	payload := `{"key":"mobile","version":0,"value":{"rows":[{"id":"graph","hidden":true}]}}`
	check("PUT", payload, "", 403)
	check("PUT", strings.Replace(payload, "mobile", "catalog-other", 1), session.Token, 400)
	check("PUT", payload, session.Token, 200)
	if !strings.Contains(check("GET", "", session.Token, 200), `"hidden":true`) {
		t.Fatal("layout missing")
	}
	check("PUT", strings.Replace(payload, "true", "false", 1), session.Token, 409)
	check("PUT", `{"key":"mobile","version":1,"value":{"rows":[]}}`, session.Token, 200)
	files, err := svc.ListActiveFiles(context.Background(), "Nexus")
	if err != nil || len(files) != 1 || files[0].Path != "__env/global/nexus-data/ribbon/mobile.json" || files[0].Version != 2 {
		t.Fatalf("unexpected sync state %v %v", files, err)
	}

	changes, err := svc.ListChanges(context.Background(), "Nexus", 0, 20)
	if err != nil || len(changes.Changes) != 2 || changes.Changes[0].DeviceID != "nexus-console" || changes.Changes[0].Path != ribbonPrefix+"mobile.json" {
		t.Fatalf("unexpected changes: %v %v", changes, err)
	}
	for _, platform := range []string{"mobile", "desktop"} {
		data := []byte(fmt.Sprintf(`{"device":"%s","platform":"%s","tools":[],"commands":[]}`, platform, platform))
		hash := fmt.Sprintf("%x", sha256.Sum256(data))
		if err := blobs.Put(hash, data); err != nil {
			t.Fatal(err)
		}
		_, err := svc.PushFile(context.Background(), "Nexus", platform, syncsvc.PushInput{Path: ribbonPrefix + "catalog-" + platform + ".json", SHA256: hash, Size: int64(len(data))})
		if err != nil {
			t.Fatal(err)
		}
	}
	body := check("GET", "", session.Token, 200)
	if !strings.Contains(body, "catalog-mobile") || !strings.Contains(body, "catalog-desktop") {
		t.Fatal("missing device catalog")
	}
	check("PUT", strings.Replace(payload, "mobile", "device-mobile", 1), session.Token, 200)
	check("PUT", strings.Replace(payload, "mobile", "global", 1), session.Token, 200)
}
