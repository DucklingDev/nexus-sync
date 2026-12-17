package api

import (
	"context"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/nexus-sync/nexus/apps/server/internal/auth"
	"github.com/nexus-sync/nexus/apps/server/internal/backup"
	"github.com/nexus-sync/nexus/apps/server/internal/database"
	"github.com/nexus-sync/nexus/apps/server/internal/registry"
	"github.com/nexus-sync/nexus/apps/server/internal/storage"
	syncsvc "github.com/nexus-sync/nexus/apps/server/internal/sync"
	"github.com/nexus-sync/nexus/apps/server/internal/ws"
)

func TestPluginRetention(t *testing.T) {
	ctx := context.Background()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	db, err := database.Open(":memory:")
	check(err)
	defer db.Close()
	blobs, err := storage.NewBlobStore(t.TempDir())
	check(err)
	svc := syncsvc.NewService(db, blobs)
	backups, err := backup.NewService(t.TempDir(), db, svc)
	check(err)
	a := auth.NewService(db, "example")
	session, err := a.RegisterUser(ctx, auth.RegisterUserInput{Username: "admin", Password: "test-password"})
	check(err)
	reg := registry.NewService(db, blobs)
	server := NewServer(a, svc, reg, backups, "test-secret", "", ws.NewHub(a))
	settings := func(body string, status, expected int) {
		t.Helper()
		method := "PUT"
		if body == "" {
			method = "GET"
		}
		r := httptest.NewRequest(method, "/api/v1/admin/settings", strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+session.Token)
		w := httptest.NewRecorder()
		server.ServeHTTP(w, r)
		if w.Code != status || status == 200 && !strings.Contains(w.Body.String(), fmt.Sprintf(`"maxPluginVersions":%d`, expected)) {
			t.Fatalf("settings status %d", w.Code)
		}
	}
	settings("", 200, 3)
	settings(`{"maxPluginVersions":-1}`, 400, 0)
	settings(`{"maxPluginVersions":0}`, 200, 0)
	settings(`{"maxBackups":2}`, 200, 0)
	var removed *registry.ReleaseMeta
	for i := 1; i <= 7; i++ {
		channel := "stable"
		if i == 2 {
			channel = "dev"
		}
		rel, err := reg.PublishFromZip(ctx, moduleZip(t, fmt.Sprintf("1.0.%d", i), "<b>module</b>"), channel, false)
		check(err)
		if i == 4 {
			removed = rel
		}
	}
	_, err = reg.Rollback(ctx, "example", "stable", "1.0.1")
	check(err)
	check(reg.SetPolicy(ctx, registry.PolicyInput{PluginID: "example", Platform: "ios", Enabled: true, PinnedVersion: "1.0.3"}))
	run := func(want int) {
		t.Helper()
		report, err := backups.RunGC(ctx, 0)
		check(err)
		if report.PrunedPluginVersions != want {
			t.Fatal(report)
		}
	}
	run(0)
	settings(`{"maxPluginVersions":3}`, 200, 3)
	run(1)
	run(0)
	if blobs.Exists(removed.ManifestSHA256) || !blobs.Exists(removed.MainJsSHA256) {
		t.Fatal("incorrect unique or shared blob cleanup")
	}
	var count int
	check(db.QueryRow("SELECT count(*) FROM console_modules").Scan(&count))
	if count != 6 {
		t.Fatal(count)
	}
	for _, v := range []string{"1.0.1", "1.0.2", "1.0.3", "1.0.5", "1.0.6", "1.0.7"} {
		_, err := reg.GetRelease(ctx, "example", v)
		check(err)
	}
}
