package backup

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	syncsvc "github.com/nexus-sync/nexus/apps/server/internal/sync"
)

type BackupInfo struct {
	Filename  string `json:"filename"`
	VaultID   string `json:"vaultId"`
	FileCount int    `json:"fileCount"`
	SizeBytes int64  `json:"sizeBytes"`
	CreatedAt string `json:"createdAt"`
}

type Service struct {
	backupDir string
	db        *sql.DB
	syncSvc   *syncsvc.Service
}

func NewService(backupDir string, db *sql.DB, syncSvc *syncsvc.Service) (*Service, error) {
	if err := os.MkdirAll(backupDir, 0o755); err != nil {
		return nil, fmt.Errorf("create backup dir: %w", err)
	}
	return &Service{backupDir: backupDir, db: db, syncSvc: syncSvc}, nil
}

func (s *Service) CreateVaultSnapshot(ctx context.Context, vaultID string) (*BackupInfo, error) {
	files, err := s.syncSvc.ListActiveFiles(ctx, vaultID)
	if err != nil {
		return nil, err
	}

	now := time.Now().UTC()
	safeVault := strings.ReplaceAll(vaultID, "/", "_")
	filename := fmt.Sprintf("nexus-backup-%s-%s.tar.gz", safeVault, now.Format("20060102-150405"))
	fullPath := filepath.Join(s.backupDir, filename)

	f, err := os.Create(fullPath)
	if err != nil {
		return nil, fmt.Errorf("create snapshot file: %w", err)
	}

	gw := gzip.NewWriter(f)
	tw := tar.NewWriter(gw)

	manifestBytes, err := json.MarshalIndent(map[string]any{
		"vaultId":   vaultID,
		"createdAt": now.Format(time.RFC3339),
		"files":     files,
	}, "", "  ")
	if err != nil {
		_ = tw.Close()
		_ = gw.Close()
		_ = f.Close()
		return nil, err
	}

	if err := writeTarEntry(tw, "manifest.json", manifestBytes, now); err != nil {
		_ = tw.Close()
		_ = gw.Close()
		_ = f.Close()
		return nil, err
	}

	writtenBlobs := make(map[string]bool)
	for _, rec := range files {
		if writtenBlobs[rec.SHA256] {
			continue
		}
		blobData, err := s.syncSvc.Blobs().Get(rec.SHA256)
		if err != nil {
			continue
		}
		if err := writeTarEntry(tw, "blobs/"+rec.SHA256, blobData, now); err != nil {
			_ = tw.Close()
			_ = gw.Close()
			_ = f.Close()
			return nil, err
		}
		writtenBlobs[rec.SHA256] = true
	}

	if err := tw.Close(); err != nil {
		_ = gw.Close()
		_ = f.Close()
		return nil, err
	}
	if err := gw.Close(); err != nil {
		_ = f.Close()
		return nil, err
	}
	if err := f.Close(); err != nil {
		return nil, err
	}

	info, err := os.Stat(fullPath)
	if err != nil {
		return nil, err
	}

	return &BackupInfo{
		Filename:  filename,
		VaultID:   vaultID,
		FileCount: len(files),
		SizeBytes: info.Size(),
		CreatedAt: now.Format(time.RFC3339),
	}, nil
}

func (s *Service) ListBackups() ([]BackupInfo, error) {
	entries, err := os.ReadDir(s.backupDir)
	if err != nil {
		return nil, err
	}
	out := make([]BackupInfo, 0)
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".tar.gz") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		out = append(out, BackupInfo{
			Filename:  e.Name(),
			SizeBytes: info.Size(),
			CreatedAt: info.ModTime().UTC().Format(time.RFC3339),
		})
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].CreatedAt > out[j].CreatedAt
	})
	return out, nil
}

func writeTarEntry(tw *tar.Writer, name string, data []byte, modTime time.Time) error {
	hdr := &tar.Header{
		Name:    name,
		Mode:    0o644,
		Size:    int64(len(data)),
		ModTime: modTime,
	}
	if err := tw.WriteHeader(hdr); err != nil {
		return err
	}
	_, err := tw.Write(data)
	return err
}
