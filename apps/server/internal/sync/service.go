package sync

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/nexus-sync/nexus/apps/server/internal/storage"
)

var (
	ErrInvalidPath = errors.New("invalid vault file path")
	ErrBlobMissing = errors.New("file blob must be uploaded before pushing metadata")
)

type ConflictError struct {
	ServerFile FileRecord
}

func (e *ConflictError) Error() string {
	return fmt.Sprintf("version conflict on %s (server version %d)", e.ServerFile.Path, e.ServerFile.Version)
}

type FileRecord struct {
	FileID            string `json:"fileId"`
	VaultID           string `json:"vaultId"`
	Path              string `json:"path"`
	Version           int64  `json:"version"`
	SHA256            string `json:"sha256"`
	Size              int64  `json:"size"`
	Mtime             int64  `json:"mtime"`
	Deleted           bool   `json:"deleted"`
	UpdatedByDeviceID string `json:"updatedByDeviceId"`
	UpdatedAt         string `json:"updatedAt"`
}

type ChangeEvent struct {
	Seq       int64  `json:"seq"`
	VaultID   string `json:"vaultId"`
	FileID    string `json:"fileId"`
	Action    string `json:"action"`
	Path      string `json:"path"`
	OldPath   string `json:"oldPath,omitempty"`
	Version   int64  `json:"version"`
	SHA256    string `json:"sha256"`
	Size      int64  `json:"size"`
	Mtime     int64  `json:"mtime"`
	Deleted   bool   `json:"deleted"`
	DeviceID  string `json:"deviceId"`
	CreatedAt string `json:"createdAt"`
}

type PushInput struct {
	FileID      string `json:"fileId,omitempty"`
	Path        string `json:"path"`
	OldPath     string `json:"oldPath,omitempty"`
	BaseVersion int64  `json:"baseVersion"`
	SHA256      string `json:"sha256"`
	Size        int64  `json:"size"`
	Mtime       int64  `json:"mtime"`
	Deleted     bool   `json:"deleted,omitempty"`
}

type PushResult struct {
	File  FileRecord  `json:"file"`
	Seq   int64       `json:"seq"`
	Event ChangeEvent `json:"-"`
}

type ChangesResponse struct {
	VaultID   string        `json:"vaultId"`
	LatestSeq int64         `json:"latestSeq"`
	Changes   []ChangeEvent `json:"changes"`
}

type Service struct {
	db    *sql.DB
	blobs *storage.BlobStore
}

func NewService(db *sql.DB, blobs *storage.BlobStore) *Service {
	return &Service{db: db, blobs: blobs}
}

func (s *Service) Blobs() *storage.BlobStore {
	return s.blobs
}

func (s *Service) EnsureVault(ctx context.Context, vaultID string) error {
	now := time.Now().UTC().Format(time.RFC3339)
	_, err := s.db.ExecContext(ctx, `
		INSERT OR IGNORE INTO vaults (id, name, created_at)
		VALUES (?, ?, ?)
	`, vaultID, vaultID, now)
	return err
}

func (s *Service) PushFile(ctx context.Context, vaultID, deviceID string, input PushInput) (*PushResult, error) {
	path, err := sanitizePath(input.Path)
	if err != nil {
		return nil, err
	}
	if !input.Deleted && !s.blobs.Exists(input.SHA256) {
		return nil, ErrBlobMissing
	}
	if err := s.EnsureVault(ctx, vaultID); err != nil {
		return nil, fmt.Errorf("ensure vault: %w", err)
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback()

	existing, err := findExistingFile(ctx, tx, vaultID, input.FileID, path)
	if err != nil {
		return nil, err
	}

	now := time.Now().UTC().Format(time.RFC3339)

	if existing != nil {
		if input.BaseVersion != existing.Version {
			// Idempotent retry check: same content & state at same path
			if input.Deleted == existing.Deleted && input.SHA256 == existing.SHA256 && path == existing.Path {
				latestSeq, _ := getLatestSeq(ctx, tx, vaultID)
				return &PushResult{File: *existing, Seq: latestSeq}, nil
			}
			return nil, &ConflictError{ServerFile: *existing}
		}

		// If renaming onto another active path, check for path collision
		if !input.Deleted && path != existing.Path {
			if occupant, err := findActiveByPath(ctx, tx, vaultID, path); err != nil {
				return nil, err
			} else if occupant != nil && occupant.FileID != existing.FileID {
				return nil, &ConflictError{ServerFile: *occupant}
			}
		}

		nextVersion := existing.Version + 1
		action := "upsert"
		oldPath := ""
		if input.Deleted {
			action = "delete"
		} else if path != existing.Path {
			action = "rename"
			oldPath = existing.Path
		}

		deletedInt := boolToInt(input.Deleted)
		_, err = tx.ExecContext(ctx, `
			UPDATE files
			SET path = ?, version = ?, sha256 = ?, size = ?, mtime = ?, deleted = ?, updated_by_device_id = ?, updated_at = ?
			WHERE file_id = ?
		`, path, nextVersion, input.SHA256, input.Size, input.Mtime, deletedInt, deviceID, now, existing.FileID)
		if err != nil {
			return nil, fmt.Errorf("update file: %w", err)
		}

		if err := insertVersion(ctx, tx, vaultID, existing.FileID, nextVersion, path, input.SHA256, input.Size, input.Mtime, deletedInt, deviceID, now); err != nil {
			return nil, err
		}

		event := ChangeEvent{
			VaultID:   vaultID,
			FileID:    existing.FileID,
			Action:    action,
			Path:      path,
			OldPath:   oldPath,
			Version:   nextVersion,
			SHA256:    input.SHA256,
			Size:      input.Size,
			Mtime:     input.Mtime,
			Deleted:   input.Deleted,
			DeviceID:  deviceID,
			CreatedAt: now,
		}
		seq, err := insertEvent(ctx, tx, &event)
		if err != nil {
			return nil, err
		}
		event.Seq = seq

		if err := tx.Commit(); err != nil {
			return nil, fmt.Errorf("commit tx: %w", err)
		}

		return &PushResult{
			File: FileRecord{
				FileID:            existing.FileID,
				VaultID:           vaultID,
				Path:              path,
				Version:           nextVersion,
				SHA256:            input.SHA256,
				Size:              input.Size,
				Mtime:             input.Mtime,
				Deleted:           input.Deleted,
				UpdatedByDeviceID: deviceID,
				UpdatedAt:         now,
			},
			Seq:   seq,
			Event: event,
		}, nil
	}

	// Creating a new file record
	fileID := input.FileID
	if fileID == "" {
		fileID, err = randomID()
		if err != nil {
			return nil, fmt.Errorf("generate file id: %w", err)
		}
	}

	action := "upsert"
	if input.Deleted {
		action = "delete"
	}
	deletedInt := boolToInt(input.Deleted)

	_, err = tx.ExecContext(ctx, `
		INSERT INTO files (file_id, vault_id, path, version, sha256, size, mtime, deleted, updated_by_device_id, updated_at)
		VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
	`, fileID, vaultID, path, input.SHA256, input.Size, input.Mtime, deletedInt, deviceID, now)
	if err != nil {
		return nil, fmt.Errorf("insert file: %w", err)
	}

	if err := insertVersion(ctx, tx, vaultID, fileID, 1, path, input.SHA256, input.Size, input.Mtime, deletedInt, deviceID, now); err != nil {
		return nil, err
	}

	event := ChangeEvent{
		VaultID:   vaultID,
		FileID:    fileID,
		Action:    action,
		Path:      path,
		Version:   1,
		SHA256:    input.SHA256,
		Size:      input.Size,
		Mtime:     input.Mtime,
		Deleted:   input.Deleted,
		DeviceID:  deviceID,
		CreatedAt: now,
	}
	seq, err := insertEvent(ctx, tx, &event)
	if err != nil {
		return nil, err
	}
	event.Seq = seq

	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("commit tx: %w", err)
	}

	return &PushResult{
		File: FileRecord{
			FileID:            fileID,
			VaultID:           vaultID,
			Path:              path,
			Version:           1,
			SHA256:            input.SHA256,
			Size:              input.Size,
			Mtime:             input.Mtime,
			Deleted:           input.Deleted,
			UpdatedByDeviceID: deviceID,
			UpdatedAt:         now,
		},
		Seq:   seq,
		Event: event,
	}, nil
}

func (s *Service) ListChanges(ctx context.Context, vaultID string, sinceSeq int64, limit int) (*ChangesResponse, error) {
	if limit <= 0 || limit > 1000 {
		limit = 500
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT seq, vault_id, file_id, action, path, old_path, version, sha256, size, mtime, deleted, device_id, created_at,
        e.deleted = 0 AND EXISTS (
            SELECT 1 FROM files f WHERE f.file_id=e.file_id AND f.version>e.version
        ) AND NOT EXISTS (
            SELECT 1 FROM file_versions v WHERE v.vault_id=e.vault_id AND v.file_id=e.file_id AND v.version=e.version
        )
        FROM sync_events e
		WHERE vault_id = ? AND seq > ?
		ORDER BY seq ASC
		`, vaultID, sinceSeq)
	if err != nil {
		return nil, fmt.Errorf("query changes: %w", err)
	}
	defer rows.Close()

	changes := make([]ChangeEvent, 0)
	latestSeq := sinceSeq
	// Obsolete events without a retained blob cannot be downloaded by offline
	// devices. Carry skipped renames into the next deliverable change.
	origins := map[string]string{}
	for len(changes) < limit && rows.Next() {
		var superseded bool
		var e ChangeEvent
		var deletedInt int
		if err := rows.Scan(&e.Seq, &e.VaultID, &e.FileID, &e.Action, &e.Path, &e.OldPath, &e.Version, &e.SHA256, &e.Size, &e.Mtime, &deletedInt, &e.DeviceID, &e.CreatedAt, &superseded); err != nil {
			return nil, err
		}
		e.Deleted = deletedInt != 0
		if superseded {
			if e.OldPath != "" && origins[e.FileID] == "" {
				origins[e.FileID] = e.OldPath
			}
			continue
		}
		if old := origins[e.FileID]; old != "" {
			delete(origins, e.FileID)
			if !e.Deleted {
				e.Action, e.OldPath = "rename", old
				if old == e.Path {
					e.Action, e.OldPath = "upsert", ""
				}
			}
		}
		latestSeq = e.Seq
		changes = append(changes, e)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	return &ChangesResponse{
		VaultID:   vaultID,
		LatestSeq: latestSeq,
		Changes:   changes,
	}, nil
}

type VaultSummary struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	FileCount int    `json:"fileCount"`
	CreatedAt string `json:"createdAt"`
}

type FileVersionRecord struct {
	Version   int64  `json:"version"`
	Path      string `json:"path"`
	SHA256    string `json:"sha256"`
	Size      int64  `json:"size"`
	Mtime     int64  `json:"mtime"`
	Deleted   bool   `json:"deleted"`
	DeviceID  string `json:"deviceId"`
	CreatedAt string `json:"createdAt"`
}

func (s *Service) ListVaults(ctx context.Context) ([]VaultSummary, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT v.id, v.name, v.created_at,
		       (SELECT COUNT(*) FROM files f WHERE f.vault_id = v.id AND f.deleted = 0) AS file_count
		FROM vaults v
		ORDER BY v.created_at ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]VaultSummary, 0)
	for rows.Next() {
		var v VaultSummary
		if err := rows.Scan(&v.ID, &v.Name, &v.CreatedAt, &v.FileCount); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

func (s *Service) ListActiveFiles(ctx context.Context, vaultID string) ([]FileRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT file_id, vault_id, path, version, sha256, size, mtime, deleted, updated_by_device_id, updated_at
		FROM files
		WHERE vault_id = ? AND deleted = 0
		ORDER BY path ASC
	`, vaultID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]FileRecord, 0)
	for rows.Next() {
		var f FileRecord
		var deletedInt int
		if err := rows.Scan(&f.FileID, &f.VaultID, &f.Path, &f.Version, &f.SHA256, &f.Size, &f.Mtime, &deletedInt, &f.UpdatedByDeviceID, &f.UpdatedAt); err != nil {
			return nil, err
		}
		f.Deleted = deletedInt != 0
		out = append(out, f)
	}
	return out, rows.Err()
}

func (s *Service) GetActiveFileByPath(ctx context.Context, vaultID, rawPath string) (*FileRecord, error) {
	path, err := sanitizePath(rawPath)
	if err != nil {
		return nil, err
	}
	var f FileRecord
	var deletedInt int
	err = s.db.QueryRowContext(ctx, `
		SELECT file_id, vault_id, path, version, sha256, size, mtime, deleted, updated_by_device_id, updated_at
		FROM files
		WHERE vault_id = ? AND path = ? AND deleted = 0
		LIMIT 1
	`, vaultID, path).Scan(&f.FileID, &f.VaultID, &f.Path, &f.Version, &f.SHA256, &f.Size, &f.Mtime, &deletedInt, &f.UpdatedByDeviceID, &f.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	f.Deleted = deletedInt != 0
	return &f, nil
}

func (s *Service) ListFileVersions(ctx context.Context, vaultID, fileID string) ([]FileVersionRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT version, path, sha256, size, mtime, deleted, device_id, created_at
		FROM file_versions
		WHERE vault_id = ? AND file_id = ?
		ORDER BY version DESC
	`, vaultID, fileID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]FileVersionRecord, 0)
	for rows.Next() {
		var v FileVersionRecord
		var deletedInt int
		if err := rows.Scan(&v.Version, &v.Path, &v.SHA256, &v.Size, &v.Mtime, &deletedInt, &v.DeviceID, &v.CreatedAt); err != nil {
			return nil, err
		}
		v.Deleted = deletedInt != 0
		out = append(out, v)
	}
	return out, rows.Err()
}

func (s *Service) RestoreFileVersion(ctx context.Context, vaultID, fileID string, targetVersion int64, actorDeviceID string) (*PushResult, error) {
	var target FileVersionRecord
	var deletedInt int
	err := s.db.QueryRowContext(ctx, `
		SELECT version, path, sha256, size, mtime, deleted, device_id, created_at
		FROM file_versions
		WHERE vault_id = ? AND file_id = ? AND version = ?
	`, vaultID, fileID, targetVersion).Scan(&target.Version, &target.Path, &target.SHA256, &target.Size, &target.Mtime, &deletedInt, &target.DeviceID, &target.CreatedAt)
	if err != nil {
		return nil, fmt.Errorf("target version not found: %w", err)
	}
	target.Deleted = deletedInt != 0

	var currentVersion int64
	if err := s.db.QueryRowContext(ctx, `SELECT version FROM files WHERE vault_id = ? AND file_id = ?`, vaultID, fileID).Scan(&currentVersion); err != nil {
		return nil, fmt.Errorf("file not found: %w", err)
	}

	return s.PushFile(ctx, vaultID, actorDeviceID, PushInput{
		FileID:      fileID,
		Path:        target.Path,
		BaseVersion: currentVersion,
		SHA256:      target.SHA256,
		Size:        target.Size,
		Mtime:       time.Now().UnixMilli(),
		Deleted:     target.Deleted,
	})
}

func (s *Service) RecentActivity(ctx context.Context, limit int) ([]ChangeEvent, error) {
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT seq, vault_id, file_id, action, path, old_path, version, sha256, size, mtime, deleted, device_id, created_at
		FROM sync_events
		ORDER BY seq DESC
		LIMIT ?
	`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]ChangeEvent, 0)
	for rows.Next() {
		var e ChangeEvent
		var deletedInt int
		if err := rows.Scan(&e.Seq, &e.VaultID, &e.FileID, &e.Action, &e.Path, &e.OldPath, &e.Version, &e.SHA256, &e.Size, &e.Mtime, &deletedInt, &e.DeviceID, &e.CreatedAt); err != nil {
			return nil, err
		}
		e.Deleted = deletedInt != 0
		out = append(out, e)
	}
	return out, rows.Err()
}

func findExistingFile(ctx context.Context, tx *sql.Tx, vaultID, fileID, path string) (*FileRecord, error) {
	if fileID != "" {
		f, err := findByFileID(ctx, tx, vaultID, fileID)
		if err != nil || f != nil {
			return f, err
		}
	}
	return findActiveByPath(ctx, tx, vaultID, path)
}

func findByFileID(ctx context.Context, tx *sql.Tx, vaultID, fileID string) (*FileRecord, error) {
	var f FileRecord
	var deletedInt int
	err := tx.QueryRowContext(ctx, `
		SELECT file_id, vault_id, path, version, sha256, size, mtime, deleted, updated_by_device_id, updated_at
		FROM files WHERE vault_id = ? AND file_id = ?
	`, vaultID, fileID).Scan(&f.FileID, &f.VaultID, &f.Path, &f.Version, &f.SHA256, &f.Size, &f.Mtime, &deletedInt, &f.UpdatedByDeviceID, &f.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	f.Deleted = deletedInt != 0
	return &f, nil
}

func findActiveByPath(ctx context.Context, tx *sql.Tx, vaultID, path string) (*FileRecord, error) {
	var f FileRecord
	var deletedInt int
	err := tx.QueryRowContext(ctx, `
		SELECT file_id, vault_id, path, version, sha256, size, mtime, deleted, updated_by_device_id, updated_at
		FROM files WHERE vault_id = ? AND path = ? AND deleted = 0
	`, vaultID, path).Scan(&f.FileID, &f.VaultID, &f.Path, &f.Version, &f.SHA256, &f.Size, &f.Mtime, &deletedInt, &f.UpdatedByDeviceID, &f.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	f.Deleted = deletedInt != 0
	return &f, nil
}

func insertVersion(ctx context.Context, tx *sql.Tx, vaultID, fileID string, version int64, path, sha string, size, mtime int64, deletedInt int, deviceID, createdAt string) error {
	_, err := tx.ExecContext(ctx, `
		INSERT INTO file_versions (vault_id, file_id, version, path, sha256, size, mtime, deleted, device_id, created_at)
		SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM system_settings WHERE key = 'version_history_enabled' AND value = '0')
    `, vaultID, fileID, version, path, sha, size, mtime, deletedInt, deviceID, createdAt)
	return err
}

func insertEvent(ctx context.Context, tx *sql.Tx, e *ChangeEvent) (int64, error) {
	res, err := tx.ExecContext(ctx, `
		INSERT INTO sync_events (vault_id, file_id, action, path, old_path, version, sha256, size, mtime, deleted, device_id, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, e.VaultID, e.FileID, e.Action, e.Path, e.OldPath, e.Version, e.SHA256, e.Size, e.Mtime, boolToInt(e.Deleted), e.DeviceID, e.CreatedAt)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

func getLatestSeq(ctx context.Context, tx *sql.Tx, vaultID string) (int64, error) {
	var seq sql.NullInt64
	err := tx.QueryRowContext(ctx, `SELECT MAX(seq) FROM sync_events WHERE vault_id = ?`, vaultID).Scan(&seq)
	if err != nil || !seq.Valid {
		return 0, err
	}
	return seq.Int64, nil
}

func sanitizePath(raw string) (string, error) {
	p := strings.ReplaceAll(raw, "\\", "/")
	p = strings.Trim(p, "/")
	if p == "" {
		return "", ErrInvalidPath
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", ErrInvalidPath
		}
	}
	return p, nil
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func randomID() (string, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}
