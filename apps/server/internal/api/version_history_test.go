package api

import (
	"context"
	"crypto/sha256"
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

func TestVersionHistorySwitch(t *testing.T) {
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
	server := NewServer(a, svc, registry.NewService(db, blobs), backups, "test-secret", "", ws.NewHub(a))
	settings := func(body string, enabled bool) {
		t.Helper()
		method := "PUT"
		if body == "" {
			method = "GET"
		}
		r := httptest.NewRequest(method, "/api/v1/admin/settings", strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+session.Token)
		w := httptest.NewRecorder()
		server.ServeHTTP(w, r)
		if w.Code != 200 || !strings.Contains(w.Body.String(), fmt.Sprintf(`"versionHistoryEnabled":%t`, enabled)) {
			t.Fatalf("settings status %d", w.Code)
		}
	}
	push := func(prev *syncsvc.PushResult, path, data string) *syncsvc.PushResult {
		t.Helper()
		in := syncsvc.PushInput{Path: path, Size: int64(len(data)), SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(data)))}
		if prev != nil {
			in.FileID = prev.File.FileID
			in.BaseVersion = prev.File.Version
		}
		if data == "" {
			in.Deleted = true
			in.SHA256 = prev.File.SHA256
		} else {
			check(blobs.Put(in.SHA256, []byte(data)))
		}
		res, err := svc.PushFile(ctx, "vault", "device", in)
		check(err)
		return res
	}
	settings("", true)
	first := push(nil, "a.md", "one")
	settings(`{"versionHistoryEnabled":false}`, false)
	settings(`{"maxBackups":3}`, false)
	second := push(first, "b.md", "two")
	third := push(second, "b.md", "three")
	history, err := svc.ListFileVersions(ctx, "vault", first.File.FileID)
	check(err)
	if len(history) != 1 || history[0].Version != 1 || third.File.Version != 3 {
		t.Fatal("unexpected history or revision")
	}
	usage, err := svc.StorageUsage(ctx)
	check(err)
	if usage["history"] != 3 || usage["files"] != 5 || usage["other"] != 3 || usage["total"] != 11 {
		t.Fatal(usage)
	}
	_, err = backups.RunGC(ctx, 0)
	check(err)
	if blobs.Exists(second.File.SHA256) || !blobs.Exists(first.File.SHA256) || !blobs.Exists(third.File.SHA256) {
		t.Fatal("wrong GC references")
	}
	changes, err := svc.ListChanges(ctx, "vault", first.Seq, 1)
	check(err)
	if len(changes.Changes) != 1 || changes.Changes[0].OldPath != "a.md" || changes.Changes[0].SHA256 != third.File.SHA256 || changes.LatestSeq != third.Seq {
		t.Fatal(changes)
	}
	settings(`{"versionHistoryEnabled":true}`, true)
	fourth := push(third, "b.md", "four")
	history, err = svc.ListFileVersions(ctx, "vault", first.File.FileID)
	check(err)
	if len(history) != 2 {
		t.Fatal(history)
	}
	push(fourth, "b.md", "")
	_, err = backups.RunGC(ctx, 0)
	check(err)
	if !blobs.Exists(fourth.File.SHA256) {
		t.Fatal("deleted too early")
	}
	_, err = db.Exec("UPDATE file_versions SET created_at='2000-01-01T00:00:00Z'")
	check(err)
	_, err = backups.RunGC(ctx, 0)
	check(err)
	if blobs.Exists(fourth.File.SHA256) {
		t.Fatal("deletion marker pinned expired data")
	}
}
