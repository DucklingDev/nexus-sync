package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/nexus-sync/nexus/apps/server/internal/auth"
	"github.com/nexus-sync/nexus/apps/server/internal/database"
	"github.com/nexus-sync/nexus/apps/server/internal/ws"
)

func TestAPIEndToEnd(t *testing.T) {
	db, err := database.Open(":memory:")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	authSvc := auth.NewService(db, "test-secret")
	hub := ws.NewHub(authSvc)
	srv := httptest.NewServer(NewServer(authSvc, hub))
	defer srv.Close()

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
	regBody, _ := json.Marshal(auth.RegisterInput{
		BootstrapSecret: "test-secret",
		DeviceName:      "Mac mini M4",
		Platform:        "macos",
		PluginVersion:   "0.1.0",
	})
	regResp, err := http.Post(srv.URL+"/api/v1/devices/register", "application/json", bytes.NewReader(regBody))
	if err != nil {
		t.Fatalf("POST register: %v", err)
	}
	defer regResp.Body.Close()
	if regResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", regResp.StatusCode)
	}

	var registered auth.RegisterResult
	if err := json.NewDecoder(regResp.Body).Decode(&registered); err != nil {
		t.Fatalf("decode register response: %v", err)
	}

	// 3. Connect WebSocket with token query param (same as Obsidian mobile/desktop)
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
	if err := json.Unmarshal(welcomeBytes, &welcome); err != nil {
		t.Fatalf("unmarshal welcome: %v", err)
	}
	if welcome.Type != "welcome" {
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
		t.Fatalf("expected pong message, got %q (err=%v)", pong.Type, err)
	}

	// 4. List devices and verify online status
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/devices", nil)
	req.Header.Set("Authorization", "Bearer "+registered.Token)
	listResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET devices: %v", err)
	}
	defer listResp.Body.Close()
	if listResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", listResp.StatusCode)
	}
	var listBody struct {
		Devices []auth.Device `json:"devices"`
	}
	if err := json.NewDecoder(listResp.Body).Decode(&listBody); err != nil {
		t.Fatalf("decode devices: %v", err)
	}
	if len(listBody.Devices) != 1 || !listBody.Devices[0].Online {
		t.Fatalf("expected 1 online device, got %+v", listBody.Devices)
	}

	// 5. Revoke device and confirm subsequent auth fails
	revokeReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/devices/"+registered.Device.ID+"/revoke", nil)
	revokeReq.Header.Set("Authorization", "Bearer "+registered.Token)
	revokeResp, err := http.DefaultClient.Do(revokeReq)
	if err != nil {
		t.Fatalf("POST revoke: %v", err)
	}
	defer revokeResp.Body.Close()
	if revokeResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on revoke, got %d", revokeResp.StatusCode)
	}

	afterReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/devices", nil)
	afterReq.Header.Set("Authorization", "Bearer "+registered.Token)
	afterResp, err := http.DefaultClient.Do(afterReq)
	if err != nil {
		t.Fatalf("GET devices after revoke: %v", err)
	}
	defer afterResp.Body.Close()
	if afterResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 after revoke, got %d", afterResp.StatusCode)
	}
}
