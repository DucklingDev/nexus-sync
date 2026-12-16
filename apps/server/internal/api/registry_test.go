package api

import (
	"archive/zip"
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/nexus-sync/nexus/apps/server/internal/registry"
	"github.com/nexus-sync/nexus/apps/server/internal/ws"
)

func signPlugin(t *testing.T, priv ed25519.PrivateKey, pluginID, version, channel string, mainBytes, manifestBytes, stylesBytes []byte) string {
	t.Helper()
	h := func(b []byte) string {
		if len(b) == 0 {
			return ""
		}
		s := sha256.Sum256(b)
		return hex.EncodeToString(s[:])
	}
	canonical := strings.Join([]string{
		"nexus-plugin-v1",
		pluginID,
		version,
		channel,
		h(mainBytes),
		h(manifestBytes),
		h(stylesBytes),
	}, "\n")
	sig := ed25519.Sign(priv, []byte(canonical))
	return hex.EncodeToString(sig)
}

func TestPluginRegistryPublishVerifyRollbackAndPlatformPolicy(t *testing.T) {
	srv, _ := newTestServer(t)
	mac := registerTestDevice(t, srv.URL, "Mac mini M4", "macos")
	phone := registerTestDevice(t, srv.URL, "vivo X200s", "android")

	// Connect Mac WS to receive plugin.update notifications
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/ws?token=" + mac.Token
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, _, _ = conn.ReadMessage() // welcome

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	pubHex := hex.EncodeToString(pub)

	mainV1 := []byte("console.log('nexus-trading v0.1.0');")
	manifestV1 := []byte(`{"id":"nexus-trading","name":"Nexus Trading","version":"0.1.0","isDesktopOnly":true}`)

	// 1. Publish without publish secret -> 403
	reqBody, _ := json.Marshal(registry.PublishInput{
		PluginID:         "nexus-trading",
		Name:             "Nexus Trading",
		Version:          "0.1.0",
		Channel:          "stable",
		IsDesktopOnly:    true,
		MainJsBase64:     base64.StdEncoding.EncodeToString(mainV1),
		ManifestBase64:   base64.StdEncoding.EncodeToString(manifestV1),
		SignatureEd25519: signPlugin(t, priv, "nexus-trading", "0.1.0", "stable", mainV1, manifestV1, nil),
		PublicKeyEd25519: pubHex,
	})
	resp, _ := http.Post(srv.URL+"/api/v1/registry/plugins/publish", "application/json", bytes.NewReader(reqBody))
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without publish secret, got %d", resp.StatusCode)
	}

	// 2. Publish with valid secret & Ed25519 signature -> 201
	pubReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/registry/plugins/publish", bytes.NewReader(reqBody))
	pubReq.Header.Set("Content-Type", "application/json")
	pubReq.Header.Set("X-Nexus-Publish-Secret", "publish-secret")
	pubResp, err := http.DefaultClient.Do(pubReq)
	if err != nil || pubResp.StatusCode != http.StatusCreated {
		t.Fatalf("publish v0.1.0 failed: err=%v status=%v", err, pubResp.StatusCode)
	}
	_ = pubResp.Body.Close()

	// Verify WS plugin.update broadcast
	_, rawMsg, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("expected plugin.update WS broadcast: %v", err)
	}
	var wsMsg ws.Message
	if err := json.Unmarshal(rawMsg, &wsMsg); err != nil || wsMsg.Type != "plugin.update" {
		t.Fatalf("expected plugin.update message, got %q", wsMsg.Type)
	}

	// 3. Anti-downgrade: publishing v0.0.9 should return 409
	downgradeBody, _ := json.Marshal(registry.PublishInput{
		PluginID:         "nexus-trading",
		Name:             "Nexus Trading",
		Version:          "0.0.9",
		Channel:          "stable",
		IsDesktopOnly:    true,
		MainJsBase64:     base64.StdEncoding.EncodeToString(mainV1),
		ManifestBase64:   base64.StdEncoding.EncodeToString(manifestV1),
		SignatureEd25519: signPlugin(t, priv, "nexus-trading", "0.0.9", "stable", mainV1, manifestV1, nil),
		PublicKeyEd25519: pubHex,
	})
	dgReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/registry/plugins/publish", bytes.NewReader(downgradeBody))
	dgReq.Header.Set("X-Nexus-Publish-Secret", "publish-secret")
	dgResp, _ := http.DefaultClient.Do(dgReq)
	_ = dgResp.Body.Close()
	if dgResp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 anti-downgrade, got %d", dgResp.StatusCode)
	}

	// 4. Platform compatibility check: macOS gets install, Android gets uninstall (desktop-only)
	checkDesired := func(token string) []registry.DesiredPluginState {
		r, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/registry/desired", nil)
		r.Header.Set("Authorization", "Bearer "+token)
		res, err := http.DefaultClient.Do(r)
		if err != nil || res.StatusCode != http.StatusOK {
			t.Fatalf("GET desired failed: %v", err)
		}
		defer res.Body.Close()
		var out struct {
			Plugins []registry.DesiredPluginState `json:"plugins"`
		}
		_ = json.NewDecoder(res.Body).Decode(&out)
		return out.Plugins
	}

	macDesired := checkDesired(mac.Token)
	if len(macDesired) != 1 || macDesired[0].Action != "install" || macDesired[0].Release.Version != "0.1.0" {
		t.Fatalf("unexpected mac desired: %+v", macDesired)
	}
	phoneDesired := checkDesired(phone.Token)
	if len(phoneDesired) != 1 || phoneDesired[0].Action != "uninstall" {
		t.Fatalf("expected desktop-only plugin excluded on android, got %+v", phoneDesired)
	}

	// 5. Publish v0.2.0 then rollback to v0.1.0
	mainV2 := []byte("console.log('nexus-trading v0.2.0');")
	v2Body, _ := json.Marshal(registry.PublishInput{
		PluginID:         "nexus-trading",
		Name:             "Nexus Trading",
		Version:          "0.2.0",
		Channel:          "stable",
		IsDesktopOnly:    true,
		MainJsBase64:     base64.StdEncoding.EncodeToString(mainV2),
		ManifestBase64:   base64.StdEncoding.EncodeToString(manifestV1),
		SignatureEd25519: signPlugin(t, priv, "nexus-trading", "0.2.0", "stable", mainV2, manifestV1, nil),
		PublicKeyEd25519: pubHex,
	})
	v2Req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/registry/plugins/publish", bytes.NewReader(v2Body))
	v2Req.Header.Set("X-Nexus-Publish-Secret", "publish-secret")
	v2Resp, _ := http.DefaultClient.Do(v2Req)
	_ = v2Resp.Body.Close()

	rbBody, _ := json.Marshal(map[string]string{"targetVersion": "0.1.0", "channel": "stable"})
	rbReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/registry/plugins/nexus-trading/rollback", bytes.NewReader(rbBody))
	rbReq.Header.Set("X-Nexus-Publish-Secret", "publish-secret")
	rbResp, err := http.DefaultClient.Do(rbReq)
	if err != nil || rbResp.StatusCode != http.StatusOK {
		t.Fatalf("rollback failed: err=%v status=%v", err, rbResp.StatusCode)
	}
	_ = rbResp.Body.Close()

	macAfterRollback := checkDesired(mac.Token)
	if len(macAfterRollback) != 1 || macAfterRollback[0].Release.Version != "0.1.0" || !macAfterRollback[0].AllowDowngrade {
		t.Fatalf("expected rollback to v0.1.0 with allowDowngrade=true, got %+v", macAfterRollback)
	}
}

func TestPluginZipUploadAutoSignAndBroadcast(t *testing.T) {
	srv, _ := newTestServer(t)
	phone := registerTestDevice(t, srv.URL, "vivo X200s", "android")

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/ws?token=" + phone.Token
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, _, _ = conn.ReadMessage() // welcome

	// Create in-memory zip archive with nested folder (like macOS Finder compress)
	var zipBuf bytes.Buffer
	zw := zip.NewWriter(&zipBuf)
	addEntry := func(name, content string) {
		w, _ := zw.Create(name)
		_, _ = w.Write([]byte(content))
	}
	addEntry("nexus-bookmarks/manifest.json", `{"id":"nexus-bookmarks","name":"Nexus Bookmarks","version":"1.0.0","isDesktopOnly":false}`)
	addEntry("nexus-bookmarks/main.js", `console.log("nexus-bookmarks v1.0.0");`)
	addEntry("nexus-bookmarks/styles.css", `.nb-root { color: inherit; }`)
	_ = zw.Close()

	var formBuf bytes.Buffer
	mw := multipart.NewWriter(&formBuf)
	fw, _ := mw.CreateFormFile("file", "nexus-bookmarks-1.0.0.zip")
	_, _ = fw.Write(zipBuf.Bytes())
	_ = mw.WriteField("channel", "stable")
	_ = mw.Close()

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/registry/plugins/upload-zip", &formBuf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("X-Nexus-Publish-Secret", "publish-secret")

	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusCreated {
		t.Fatalf("upload-zip failed: err=%v status=%v", err, resp.StatusCode)
	}
	var rel registry.ReleaseMeta
	_ = json.NewDecoder(resp.Body).Decode(&rel)
	_ = resp.Body.Close()

	if rel.PluginID != "nexus-bookmarks" || rel.Version != "1.0.0" || rel.SignatureEd25519 == "" || rel.PublicKeyEd25519 == "" {
		t.Fatalf("unexpected release meta: %+v", rel)
	}

	// Phone receives real-time WS push automatically!
	_, rawMsg, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("phone did not receive plugin.update broadcast: %v", err)
	}
	var msg ws.Message
	if err := json.Unmarshal(rawMsg, &msg); err != nil || msg.Type != "plugin.update" {
		t.Fatalf("expected plugin.update broadcast, got %q", msg.Type)
	}

	// Register a second device (Mac) to verify global toggle & per-device policy
	mac := registerTestDevice(t, srv.URL, "Mac mini M4", "macos")
	getDesired := func(token string) string {
		r, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/registry/desired", nil)
		r.Header.Set("Authorization", "Bearer "+token)
		res, _ := http.DefaultClient.Do(r)
		defer res.Body.Close()
		var out struct {
			Plugins []registry.DesiredPluginState `json:"plugins"`
		}
		_ = json.NewDecoder(res.Body).Decode(&out)
		if len(out.Plugins) == 0 {
			return ""
		}
		return out.Plugins[0].Action
	}

	// Both devices default to install
	if getDesired(mac.Token) != "install" || getDesired(phone.Token) != "install" {
		t.Fatalf("expected both devices to install initially")
	}

	// Disable globally -> BOTH devices receive uninstall
	offBody, _ := json.Marshal(map[string]bool{"enabled": false})
	offReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/registry/plugins/nexus-bookmarks/toggle", bytes.NewReader(offBody))
	offReq.Header.Set("X-Nexus-Publish-Secret", "publish-secret")
	offResp, _ := http.DefaultClient.Do(offReq)
	_ = offResp.Body.Close()
	if getDesired(mac.Token) != "uninstall" || getDesired(phone.Token) != "uninstall" {
		t.Fatalf("expected both devices to uninstall when globally disabled")
	}

	// Re-enable globally, then disable only for phone -> Mac installs, Phone uninstalls
	onBody, _ := json.Marshal(map[string]bool{"enabled": true})
	onReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/registry/plugins/nexus-bookmarks/toggle", bytes.NewReader(onBody))
	onReq.Header.Set("X-Nexus-Publish-Secret", "publish-secret")
	onResp, _ := http.DefaultClient.Do(onReq)
	_ = onResp.Body.Close()

	devOffBody, _ := json.Marshal(map[string]any{"deviceId": phone.Device.ID, "enabled": false})
	devOffReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/registry/plugins/nexus-bookmarks/device-policy", bytes.NewReader(devOffBody))
	devOffReq.Header.Set("X-Nexus-Publish-Secret", "publish-secret")
	devOffResp, _ := http.DefaultClient.Do(devOffReq)
	_ = devOffResp.Body.Close()

	if getDesired(mac.Token) != "install" || getDesired(phone.Token) != "uninstall" {
		t.Fatalf("expected mac=install and phone=uninstall with per-device policy")
	}
}
