package backup

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

type RetentionPolicy struct {
	HistoryRetentionDays int `json:"historyRetentionDays"`
	MaxVersionsPerFile   int `json:"maxVersionsPerFile"`
	MaxBackups           int `json:"maxBackups"`
}

func DefaultRetentionPolicy() RetentionPolicy {
	return RetentionPolicy{
		HistoryRetentionDays: 90,
		MaxVersionsPerFile:   50,
		MaxBackups:           10,
	}
}

type GCReport struct {
	PrunedVersions int    `json:"prunedVersions"`
	PrunedBackups  int    `json:"prunedBackups"`
	PrunedBlobs    int    `json:"prunedBlobs"`
	FreedBytes     int64  `json:"freedBytes"`
	RanAt          string `json:"ranAt"`
}

func (s *Service) GetRetentionPolicy(ctx context.Context) RetentionPolicy {
	p := DefaultRetentionPolicy()
	if s.db == nil {
		return p
	}
	if v, ok := getIntSetting(ctx, s.db, "history_retention_days"); ok && v >= 1 {
		p.HistoryRetentionDays = v
	}
	if v, ok := getIntSetting(ctx, s.db, "max_versions_per_file"); ok && v >= 1 {
		p.MaxVersionsPerFile = v
	}
	if v, ok := getIntSetting(ctx, s.db, "max_backups"); ok && v >= 1 {
		p.MaxBackups = v
	}
	return p
}

func (s *Service) SaveRetentionPolicy(ctx context.Context, p RetentionPolicy) error {
	if p.HistoryRetentionDays < 1 || p.MaxVersionsPerFile < 1 || p.MaxBackups < 1 {
		return errors.New("retention values must be >= 1")
	}
	now := time.Now().UTC().Format(time.RFC3339)
	pairs := [][2]string{
		{"history_retention_days", strconv.Itoa(p.HistoryRetentionDays)},
		{"max_versions_per_file", strconv.Itoa(p.MaxVersionsPerFile)},
		{"max_backups", strconv.Itoa(p.MaxBackups)},
	}
	for _, kv := range pairs {
		if _, err := s.db.ExecContext(ctx, `
			INSERT INTO system_settings (key, value, updated_at)
			VALUES (?, ?, ?)
			ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
		`, kv[0], kv[1], now); err != nil {
			return err
		}
	}
	return nil
}

// RunGC prunes expired file versions, rotates old snapshot archives, and reclaims unreferenced blobs.
// minBlobAge prevents deleting freshly uploaded blobs whose metadata push is still in flight.
func (s *Service) RunGC(ctx context.Context, minBlobAge time.Duration) (*GCReport, error) {
	db := s.db
	policy := s.GetRetentionPolicy(ctx)
	report := &GCReport{
		RanAt: time.Now().UTC().Format(time.RFC3339),
	}

	// 1. Prune expired file_versions (always preserving each file's current active version)
	cutoff := time.Now().UTC().Add(-time.Duration(policy.HistoryRetentionDays) * 24 * time.Hour).Format(time.RFC3339)
	resByAge, err := db.ExecContext(ctx, `
		DELETE FROM file_versions
		WHERE created_at < ?
		  AND NOT EXISTS (
			SELECT 1 FROM files f
			WHERE f.vault_id = file_versions.vault_id
			  AND f.file_id = file_versions.file_id
			  AND f.version = file_versions.version
		  )
	`, cutoff)
	if err != nil {
		return nil, fmt.Errorf("prune versions by age: %w", err)
	}
	if n, _ := resByAge.RowsAffected(); n > 0 {
		report.PrunedVersions += int(n)
	}

	// 2. Enforce max_versions_per_file per (vault_id, file_id)
	rows, err := db.QueryContext(ctx, `SELECT DISTINCT vault_id, file_id FROM file_versions`)
	if err != nil {
		return nil, fmt.Errorf("list files for version cap: %w", err)
	}
	type vfKey struct{ vaultID, fileID string }
	var keys []vfKey
	for rows.Next() {
		var k vfKey
		if err := rows.Scan(&k.vaultID, &k.fileID); err == nil {
			keys = append(keys, k)
		}
	}
	_ = rows.Close()

	for _, k := range keys {
		resCap, err := db.ExecContext(ctx, `
			DELETE FROM file_versions
			WHERE vault_id = ? AND file_id = ?
			  AND id NOT IN (
				SELECT id FROM file_versions
				WHERE vault_id = ? AND file_id = ?
				ORDER BY version DESC
				LIMIT ?
			  )
			  AND NOT EXISTS (
				SELECT 1 FROM files f
				WHERE f.vault_id = file_versions.vault_id
				  AND f.file_id = file_versions.file_id
				  AND f.version = file_versions.version
			  )
		`, k.vaultID, k.fileID, k.vaultID, k.fileID, policy.MaxVersionsPerFile)
		if err == nil {
			if n, _ := resCap.RowsAffected(); n > 0 {
				report.PrunedVersions += int(n)
			}
		}
	}

	// 3. Rotate old .tar.gz backup snapshots beyond max_backups
	prunedBackups, backupBytes := s.rotateBackups(policy.MaxBackups)
	report.PrunedBackups = prunedBackups
	report.FreedBytes += backupBytes

	// 4. Collect all referenced SHA-256 hashes across active files, retained versions, and plugin releases
	keepSet := make(map[string]struct{})
	collectHashes := func(query string) error {
		qRows, err := db.QueryContext(ctx, query)
		if err != nil {
			return err
		}
		defer qRows.Close()
		for qRows.Next() {
			var h string
			if err := qRows.Scan(&h); err == nil && h != "" {
				keepSet[strings.ToLower(h)] = struct{}{}
			}
		}
		return qRows.Err()
	}

	if err := collectHashes(`SELECT sha256 FROM files WHERE deleted = 0`); err != nil {
		return nil, err
	}
	if err := collectHashes(`SELECT sha256 FROM file_versions`); err != nil {
		return nil, err
	}
	if err := collectHashes(`SELECT main_js_sha256 FROM plugin_releases`); err != nil {
		return nil, err
	}
	if err := collectHashes(`SELECT manifest_sha256 FROM plugin_releases`); err != nil {
		return nil, err
	}
	if err := collectHashes(`SELECT styles_css_sha256 FROM plugin_releases WHERE styles_css_sha256 != ''`); err != nil {
		return nil, err
	}

	// 5. Reclaim unreferenced orphan blobs from disk
	prunedBlobs, blobBytes, err := s.syncSvc.Blobs().PruneUnreferenced(keepSet, minBlobAge)
	if err != nil {
		return nil, fmt.Errorf("prune blobs: %w", err)
	}
	report.PrunedBlobs = prunedBlobs
	report.FreedBytes += blobBytes

	// 6. Checkpoint WAL to keep sqlite WAL file compact
	_, _ = db.ExecContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE);`)

	return report, nil
}

func (s *Service) rotateBackups(maxKeep int) (pruned int, freedBytes int64) {
	entries, err := os.ReadDir(s.backupDir)
	if err != nil {
		return 0, 0
	}
	type fileItem struct {
		name    string
		size    int64
		modTime time.Time
	}
	var list []fileItem
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".tar.gz") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		list = append(list, fileItem{name: e.Name(), size: info.Size(), modTime: info.ModTime()})
	}
	sort.Slice(list, func(i, j int) bool {
		return list[i].modTime.After(list[j].modTime)
	})
	if len(list) <= maxKeep {
		return 0, 0
	}
	for _, old := range list[maxKeep:] {
		if err := os.Remove(filepath.Join(s.backupDir, old.name)); err == nil {
			pruned++
			freedBytes += old.size
		}
	}
	return pruned, freedBytes
}

func getIntSetting(ctx context.Context, db *sql.DB, key string) (int, bool) {
	var raw string
	if err := db.QueryRowContext(ctx, `SELECT value FROM system_settings WHERE key = ?`, key).Scan(&raw); err != nil {
		return 0, false
	}
	v, err := strconv.Atoi(raw)
	if err != nil {
		return 0, false
	}
	return v, true
}
