package api

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/nexus-sync/nexus/apps/server/internal/backup"
	syncsvc "github.com/nexus-sync/nexus/apps/server/internal/sync"
)

func TestAdminOverviewVersionRestoreAndBackup(t *testing.T) {
	srv, _ := newTestServer(t)
	mac := registerTestDevice(t, srv.URL, "Mac mini M4", "macos")

	uploadAndPush := func(fileID string, baseVer int64, text string) syncsvc.PushResult {
		data := []byte(text)
		sum := sha256.Sum256(data)
		sha := hex.EncodeToString(sum[:])

		putReq, _ := http.NewRequest(http.MethodPut, srv.URL+"/api/v1/vaults/Nexus/blobs/"+sha, bytes.NewReader(data))
		putReq.Header.Set("Authorization", "Bearer "+mac.Token)
		putResp, err := http.DefaultClient.Do(putReq)
		if err != nil || putResp.StatusCode != http.StatusOK {
			t.Fatalf("put blob failed: %v", err)
		}
		_ = putResp.Body.Close()

		body, _ := json.Marshal(syncsvc.PushInput{
			FileID:      fileID,
			Path:        "journal/day1.md",
			BaseVersion: baseVer,
			SHA256:      sha,
			Size:        int64(len(data)),
			Mtime:       time.Now().UnixMilli(),
		})
		pushReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/vaults/Nexus/files/push", bytes.NewReader(body))
		pushReq.Header.Set("Authorization", "Bearer "+mac.Token)
		pushResp, err := http.DefaultClient.Do(pushReq)
		if err != nil || pushResp.StatusCode != http.StatusOK {
			t.Fatalf("push failed: err=%v status=%v", err, pushResp.StatusCode)
		}
		defer pushResp.Body.Close()
		var res syncsvc.PushResult
		_ = json.NewDecoder(pushResp.Body).Decode(&res)
		return res
	}

	v1 := uploadAndPush("", 0, "Version 1 content")
	v2 := uploadAndPush(v1.File.FileID, 1, "Version 2 content")
	if v2.File.Version != 2 {
		t.Fatalf("expected v2, got %d", v2.File.Version)
	}

	// 1. Admin overview using publish secret
	ovReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/admin/overview", nil)
	ovReq.Header.Set("X-Nexus-Publish-Secret", "publish-secret")
	ovResp, err := http.DefaultClient.Do(ovReq)
	if err != nil || ovResp.StatusCode != http.StatusOK {
		t.Fatalf("GET overview failed: err=%v status=%v", err, ovResp.StatusCode)
	}
	var overview struct {
		TotalFiles   int   `json:"totalFiles"`
		StorageBytes int64 `json:"storageBytes"`
	}
	_ = json.NewDecoder(ovResp.Body).Decode(&overview)
	_ = ovResp.Body.Close()
	if overview.TotalFiles != 1 || overview.StorageBytes <= 0 {
		t.Fatalf("unexpected overview: %+v", overview)
	}

	// 2. List file versions and restore v1 -> creates v3 matching v1 sha256
	verReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/vaults/Nexus/files/"+v1.File.FileID+"/versions", nil)
	verReq.Header.Set("X-Nexus-Publish-Secret", "publish-secret")
	verResp, _ := http.DefaultClient.Do(verReq)
	var verList struct {
		Versions []syncsvc.FileVersionRecord `json:"versions"`
	}
	_ = json.NewDecoder(verResp.Body).Decode(&verList)
	_ = verResp.Body.Close()
	if len(verList.Versions) != 2 {
		t.Fatalf("expected 2 versions, got %d", len(verList.Versions))
	}

	restoreBody, _ := json.Marshal(map[string]int64{"version": 1})
	resReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/vaults/Nexus/files/"+v1.File.FileID+"/restore", bytes.NewReader(restoreBody))
	resReq.Header.Set("X-Nexus-Publish-Secret", "publish-secret")
	resResp, err := http.DefaultClient.Do(resReq)
	if err != nil || resResp.StatusCode != http.StatusOK {
		t.Fatalf("restore failed: err=%v status=%v", err, resResp.StatusCode)
	}
	var restored syncsvc.PushResult
	_ = json.NewDecoder(resResp.Body).Decode(&restored)
	_ = resResp.Body.Close()
	if restored.File.Version != 3 || restored.File.SHA256 != v1.File.SHA256 {
		t.Fatalf("expected restored v3 matching v1 sha, got %+v", restored.File)
	}

	// 3. Create full vault snapshot backup
	bkReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/vaults/Nexus/backup", nil)
	bkReq.Header.Set("X-Nexus-Publish-Secret", "publish-secret")
	bkResp, err := http.DefaultClient.Do(bkReq)
	if err != nil || bkResp.StatusCode != http.StatusCreated {
		t.Fatalf("create backup failed: err=%v status=%v", err, bkResp.StatusCode)
	}
	var bkInfo backup.BackupInfo
	_ = json.NewDecoder(bkResp.Body).Decode(&bkInfo)
	_ = bkResp.Body.Close()
	if bkInfo.FileCount != 1 || bkInfo.SizeBytes <= 0 {
		t.Fatalf("unexpected backup info: %+v", bkInfo)
	}
}
