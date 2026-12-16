package api

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/nexus-sync/nexus/apps/server/internal/auth"
	"github.com/nexus-sync/nexus/apps/server/internal/backup"
	"github.com/nexus-sync/nexus/apps/server/internal/database"
	"github.com/nexus-sync/nexus/apps/server/internal/registry"
	"github.com/nexus-sync/nexus/apps/server/internal/storage"
	syncsvc "github.com/nexus-sync/nexus/apps/server/internal/sync"
	"github.com/nexus-sync/nexus/apps/server/internal/ws"
)

func newTestServer(t *testing.T) (*httptest.Server, *auth.Service) {
	t.Helper()
	db, err := database.Open(":memory:")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	blobs, err := storage.NewBlobStore(t.TempDir())
	if err != nil {
		t.Fatalf("init blob store: %v", err)
	}

	authSvc := auth.NewService(db, "test-secret")
	syncService := syncsvc.NewService(db, blobs)
	registrySvc := registry.NewService(db, blobs)
	backupSvc, err := backup.NewService(t.TempDir(), db, syncService)
	if err != nil {
		t.Fatalf("init backup service: %v", err)
	}
	hub := ws.NewHub(authSvc)
	srv := httptest.NewServer(NewServer(authSvc, syncService, registrySvc, backupSvc, "publish-secret", "", hub))
	t.Cleanup(srv.Close)
	return srv, authSvc
}

func registerTestDevice(t *testing.T, srvURL, name, platform string) auth.RegisterResult {
	t.Helper()
	body, _ := json.Marshal(auth.RegisterInput{
		BootstrapSecret: "test-secret",
		DeviceName:      name,
		Platform:        platform,
		PluginVersion:   "0.2.0",
	})
	resp, err := http.Post(srvURL+"/api/v1/devices/register", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("register device: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", resp.StatusCode)
	}
	var res auth.RegisterResult
	if err := json.NewDecoder(resp.Body).Decode(&res); err != nil {
		t.Fatalf("decode register: %v", err)
	}
	return res
}

func TestAPIEndToEnd(t *testing.T) {
	srv, _ := newTestServer(t)

	// 1. Health check
	resp, err := http.Get(srv.URL + "/api/v1/health")
	if err != nil {
		t.Fatalf("GET health: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}

	// 2. Register device
	registered := registerTestDevice(t, srv.URL, "Mac mini M4", "macos")

	// 3. Connect WebSocket
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/ws?token=" + registered.Token
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer conn.Close()

	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, welcomeBytes, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read welcome: %v", err)
	}
	var welcome ws.Message
	if err := json.Unmarshal(welcomeBytes, &welcome); err != nil || welcome.Type != "welcome" {
		t.Fatalf("expected welcome message, got %q", welcome.Type)
	}

	// Send ping and expect pong
	pingBytes, _ := json.Marshal(ws.Message{Type: "ping", TS: time.Now().UnixMilli()})
	if err := conn.WriteMessage(websocket.TextMessage, pingBytes); err != nil {
		t.Fatalf("write ping: %v", err)
	}
	_, pongBytes, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read pong: %v", err)
	}
	var pong ws.Message
	if err := json.Unmarshal(pongBytes, &pong); err != nil || pong.Type != "pong" {
		t.Fatalf("expected pong message, got %q", pong.Type)
	}

	// 4. List devices and verify online status
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/devices", nil)
	req.Header.Set("Authorization", "Bearer "+registered.Token)
	listResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET devices: %v", err)
	}
	defer listResp.Body.Close()
	var listBody struct {
		Devices []auth.Device `json:"devices"`
	}
	_ = json.NewDecoder(listResp.Body).Decode(&listBody)
	if len(listBody.Devices) != 1 || !listBody.Devices[0].Online {
		t.Fatalf("expected 1 online device, got %+v", listBody.Devices)
	}

	// 5. Revoke device and confirm subsequent auth fails
	revokeReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/devices/"+registered.Device.ID+"/revoke", nil)
	revokeReq.Header.Set("Authorization", "Bearer "+registered.Token)
	revokeResp, _ := http.DefaultClient.Do(revokeReq)
	_ = revokeResp.Body.Close()

	afterReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/devices", nil)
	afterReq.Header.Set("Authorization", "Bearer "+registered.Token)
	afterResp, _ := http.DefaultClient.Do(afterReq)
	defer afterResp.Body.Close()
	if afterResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 after revoke, got %d", afterResp.StatusCode)
	}
}

func TestSyncRealtimeBroadcastAndConflict(t *testing.T) {
	srv, _ := newTestServer(t)
	mac := registerTestDevice(t, srv.URL, "Mac mini M4", "macos")
	phone := registerTestDevice(t, srv.URL, "vivo X200s", "android")

	// Connect phone WebSocket to receive real-time sync.change broadcasts
	phoneWSURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/ws?token=" + phone.Token
	phoneConn, _, err := websocket.DefaultDialer.Dial(phoneWSURL, nil)
	if err != nil {
		t.Fatalf("dial phone ws: %v", err)
	}
	defer phoneConn.Close()
	_ = phoneConn.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, _, _ = phoneConn.ReadMessage() // consume welcome

	// Mac uploads blob
	content := []byte("今天学习 ICT。")
	sum := sha256.Sum256(content)
	shaHex := hex.EncodeToString(sum[:])

	putReq, _ := http.NewRequest(http.MethodPut, srv.URL+"/api/v1/vaults/Nexus/blobs/"+shaHex, bytes.NewReader(content))
	putReq.Header.Set("Authorization", "Bearer "+mac.Token)
	putResp, err := http.DefaultClient.Do(putReq)
	if err != nil || putResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT blob failed: err=%v status=%v", err, putResp.StatusCode)
	}
	_ = putResp.Body.Close()

	// Mac pushes file v1
	pushBody, _ := json.Marshal(syncsvc.PushInput{
		Path:        "notes/ict.md",
		BaseVersion: 0,
		SHA256:      shaHex,
		Size:        int64(len(content)),
		Mtime:       time.Now().UnixMilli(),
	})
	pushReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/vaults/Nexus/files/push", bytes.NewReader(pushBody))
	pushReq.Header.Set("Authorization", "Bearer "+mac.Token)
	pushReq.Header.Set("Content-Type", "application/json")
	pushResp, err := http.DefaultClient.Do(pushReq)
	if err != nil || pushResp.StatusCode != http.StatusOK {
		t.Fatalf("POST push v1 failed: err=%v status=%v", err, pushResp.StatusCode)
	}
	var pushV1 syncsvc.PushResult
	_ = json.NewDecoder(pushResp.Body).Decode(&pushV1)
	_ = pushResp.Body.Close()
	if pushV1.File.Version != 1 || pushV1.Seq != 1 {
		t.Fatalf("unexpected v1 push result: %+v", pushV1)
	}

	// Phone receives real-time sync.change over WebSocket
	_, broadcastBytes, err := phoneConn.ReadMessage()
	if err != nil {
		t.Fatalf("phone did not receive sync.change: %v", err)
	}
	var broadcastMsg ws.Message
	if err := json.Unmarshal(broadcastBytes, &broadcastMsg); err != nil || broadcastMsg.Type != "sync.change" {
		t.Fatalf("expected sync.change broadcast, got %q", broadcastMsg.Type)
	}

	// Phone downloads blob and verifies bytes
	getBlobReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/vaults/Nexus/blobs/"+shaHex, nil)
	getBlobReq.Header.Set("Authorization", "Bearer "+phone.Token)
	getBlobResp, err := http.DefaultClient.Do(getBlobReq)
	if err != nil || getBlobResp.StatusCode != http.StatusOK {
		t.Fatalf("GET blob failed: err=%v", err)
	}
	downloaded, _ := io.ReadAll(getBlobResp.Body)
	_ = getBlobResp.Body.Close()
	if !bytes.Equal(downloaded, content) {
		t.Fatalf("downloaded blob mismatch")
	}

	// Phone tries to push stale baseVersion=0 with different content -> 409 Conflict
	contentV2 := []byte("今天学习 ICT。\n晚上复盘 NQ。")
	sumV2 := sha256.Sum256(contentV2)
	shaV2 := hex.EncodeToString(sumV2[:])

	putV2, _ := http.NewRequest(http.MethodPut, srv.URL+"/api/v1/vaults/Nexus/blobs/"+shaV2, bytes.NewReader(contentV2))
	putV2.Header.Set("Authorization", "Bearer "+phone.Token)
	putV2Resp, _ := http.DefaultClient.Do(putV2)
	_ = putV2Resp.Body.Close()

	conflictBody, _ := json.Marshal(syncsvc.PushInput{
		FileID:      pushV1.File.FileID,
		Path:        "notes/ict.md",
		BaseVersion: 0,
		SHA256:      shaV2,
		Size:        int64(len(contentV2)),
		Mtime:       time.Now().UnixMilli(),
	})
	conflictReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/vaults/Nexus/files/push", bytes.NewReader(conflictBody))
	conflictReq.Header.Set("Authorization", "Bearer "+phone.Token)
	conflictResp, err := http.DefaultClient.Do(conflictReq)
	if err != nil {
		t.Fatalf("conflict push error: %v", err)
	}
	defer conflictResp.Body.Close()
	if conflictResp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 Conflict, got %d", conflictResp.StatusCode)
	}

	// Mac renames file while preserving fileId -> v2
	renameBody, _ := json.Marshal(syncsvc.PushInput{
		FileID:      pushV1.File.FileID,
		Path:        "trading/ict.md",
		OldPath:     "notes/ict.md",
		BaseVersion: 1,
		SHA256:      shaHex,
		Size:        int64(len(content)),
		Mtime:       time.Now().UnixMilli(),
	})
	renameReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/vaults/Nexus/files/push", bytes.NewReader(renameBody))
	renameReq.Header.Set("Authorization", "Bearer "+mac.Token)
	renameResp, err := http.DefaultClient.Do(renameReq)
	if err != nil || renameResp.StatusCode != http.StatusOK {
		t.Fatalf("rename push failed: err=%v status=%v", err, renameResp.StatusCode)
	}
	_ = renameResp.Body.Close()

	// Pull incremental changes since seq=0
	changesReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/vaults/Nexus/changes?since=0", nil)
	changesReq.Header.Set("Authorization", "Bearer "+phone.Token)
	changesResp, err := http.DefaultClient.Do(changesReq)
	if err != nil || changesResp.StatusCode != http.StatusOK {
		t.Fatalf("GET changes failed")
	}
	defer changesResp.Body.Close()
	var changes syncsvc.ChangesResponse
	_ = json.NewDecoder(changesResp.Body).Decode(&changes)
	if changes.LatestSeq != 2 || len(changes.Changes) != 2 || changes.Changes[1].Action != "rename" || changes.Changes[1].OldPath != "notes/ict.md" {
		t.Fatalf("unexpected changes log: %+v", changes)
	}
}
