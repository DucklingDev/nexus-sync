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

func TestRetentionPolicyAndBlobGC(t *testing.T) {
	srv, _ := newTestServer(t)
	mac := registerTestDevice(t, srv.URL, "Mac mini M4", "macos")

	pushVersion := func(fileID string, baseVer int64, text string) syncsvc.PushResult {
		data := []byte(text)
		sum := sha256.Sum256(data)
		sha := hex.EncodeToString(sum[:])

		putReq, _ := http.NewRequest(http.MethodPut, srv.URL+"/api/v1/vaults/Nexus/blobs/"+sha, bytes.NewReader(data))
		putReq.Header.Set("Authorization", "Bearer "+mac.Token)
		putResp, _ := http.DefaultClient.Do(putReq)
		_ = putResp.Body.Close()

		body, _ := json.Marshal(syncsvc.PushInput{
			FileID:      fileID,
			Path:        "notes/gc-test.md",
			BaseVersion: baseVer,
			SHA256:      sha,
			Size:        int64(len(data)),
			Mtime:       time.Now().UnixMilli(),
		})
		pushReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/vaults/Nexus/files/push", bytes.NewReader(body))
		pushReq.Header.Set("Authorization", "Bearer "+mac.Token)
		pushResp, _ := http.DefaultClient.Do(pushReq)
		defer pushResp.Body.Close()
		var res syncsvc.PushResult
		_ = json.NewDecoder(pushResp.Body).Decode(&res)
		return res
	}

	// Push 4 distinct versions (4 distinct blobs)
	v1 := pushVersion("", 0, "Version 1 - old payload to be pruned")
	v2 := pushVersion(v1.File.FileID, 1, "Version 2 - old payload to be pruned")
	v3 := pushVersion(v1.File.FileID, 2, "Version 3 - retained")
	v4 := pushVersion(v1.File.FileID, 3, "Version 4 - latest active")
	if v4.File.Version != 4 {
		t.Fatalf("expected v4, got %d", v4.File.Version)
	}

	// Set retention policy: keep at most 2 versions per file
	policyBody, _ := json.Marshal(map[string]int{
		"historyRetentionDays": 90,
		"maxVersionsPerFile":   2,
		"maxBackups":           5,
	})
	setReq, _ := http.NewRequest(http.MethodPut, srv.URL+"/api/v1/admin/settings", bytes.NewReader(policyBody))
	setReq.Header.Set("X-Nexus-Publish-Secret", "publish-secret")
	setResp, err := http.DefaultClient.Do(setReq)
	if err != nil || setResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT retention policy failed: err=%v status=%v", err, setResp.StatusCode)
	}
	_ = setResp.Body.Close()

	// Trigger immediate GC
	gcReq, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/v1/admin/gc?immediate=1", nil)
	gcReq.Header.Set("X-Nexus-Publish-Secret", "publish-secret")
	gcResp, err := http.DefaultClient.Do(gcReq)
	if err != nil || gcResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/v1/admin/gc failed: err=%v status=%v", err, gcResp.StatusCode)
	}
	var report backup.GCReport
	_ = json.NewDecoder(gcResp.Body).Decode(&report)
	_ = gcResp.Body.Close()

	if report.PrunedVersions != 2 || report.PrunedBlobs != 2 || report.FreedBytes <= 0 {
		t.Fatalf("expected 2 pruned versions & 2 pruned blobs, got %+v", report)
	}

	// Verify v1 & v2 blobs are reclaimed (404), while v3 & v4 blobs remain intact (200)
	checkBlob := func(sha string, expectedStatus int) {
		r, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/vaults/Nexus/blobs/"+sha, nil)
		r.Header.Set("Authorization", "Bearer "+mac.Token)
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatalf("GET blob %s: %v", sha, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != expectedStatus {
			t.Fatalf("blob %s expected status %d, got %d", sha, expectedStatus, resp.StatusCode)
		}
	}

	checkBlob(v1.File.SHA256, http.StatusNotFound)
	checkBlob(v2.File.SHA256, http.StatusNotFound)
	checkBlob(v3.File.SHA256, http.StatusOK)
	checkBlob(v4.File.SHA256, http.StatusOK)
}
