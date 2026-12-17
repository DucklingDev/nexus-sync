package storage

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var (
	ErrInvalidHash  = errors.New("invalid sha256 hash")
	ErrHashMismatch = errors.New("content sha256 mismatch")
	ErrBlobNotFound = errors.New("blob not found")
	sha256Pattern   = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

// BlobStore stores immutable file blobs addressed by their lowercase hex SHA-256 digest.
type BlobStore struct {
	rootDir string
}

func NewBlobStore(rootDir string) (*BlobStore, error) {
	if err := os.MkdirAll(rootDir, 0o755); err != nil {
		return nil, fmt.Errorf("create blob root: %w", err)
	}
	return &BlobStore{rootDir: rootDir}, nil
}

func (s *BlobStore) blobPath(hash string) (string, error) {
	if !sha256Pattern.MatchString(hash) {
		return "", ErrInvalidHash
	}
	return filepath.Join(s.rootDir, hash[:2], hash), nil
}

func (s *BlobStore) Exists(hash string) bool {
	p, err := s.blobPath(hash)
	if err != nil {
		return false
	}
	info, err := os.Stat(p)
	return err == nil && !info.IsDir()
}

func (s *BlobStore) Put(expectedHash string, data []byte) error {
	p, err := s.blobPath(expectedHash)
	if err != nil {
		return err
	}
	sum := sha256.Sum256(data)
	actual := hex.EncodeToString(sum[:])
	if actual != expectedHash {
		return ErrHashMismatch
	}
	if s.Exists(expectedHash) {
		return nil
	}

	dir := filepath.Dir(p)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("create blob subdir: %w", err)
	}

	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return fmt.Errorf("create temp blob: %w", err)
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return fmt.Errorf("write temp blob: %w", err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("close temp blob: %w", err)
	}
	if err := os.Rename(tmpPath, p); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("commit blob: %w", err)
	}
	return nil
}

func (s *BlobStore) Get(hash string) ([]byte, error) {
	p, err := s.blobPath(hash)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(p)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrBlobNotFound
	}
	return data, err
}

func (s *BlobStore) TotalBytes() int64 {
	totals, _ := s.BytesByCategory(nil)
	return totals["total"]
}

func (s *BlobStore) BytesByCategory(categories map[string]string) (map[string]int64, error) {
	totals := map[string]int64{"total": 0, "files": 0, "history": 0, "plugins": 0, "other": 0}
	err := filepath.Walk(s.rootDir, func(_ string, info os.FileInfo, err error) error {
		if os.IsNotExist(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if !info.IsDir() {
			key := categories[info.Name()]
			if key == "" {
				key = "other"
			}
			totals[key] += info.Size()
			totals["total"] += info.Size()
		}
		return nil
	})
	return totals, err
}

// PruneUnreferenced deletes blob files not present in keepSet that are older than minAge.
func (s *BlobStore) PruneUnreferenced(keepSet map[string]struct{}, minAge time.Duration) (prunedCount int, freedBytes int64, err error) {
	cutoff := time.Now().Add(-minAge)
	walkErr := filepath.Walk(s.rootDir, func(path string, info os.FileInfo, wErr error) error {
		if wErr != nil || info.IsDir() {
			return nil
		}
		name := info.Name()
		if strings.HasPrefix(name, ".tmp-") || !sha256Pattern.MatchString(name) {
			return nil
		}
		if _, referenced := keepSet[name]; referenced {
			return nil
		}
		if minAge > 0 && info.ModTime().After(cutoff) {
			return nil
		}
		size := info.Size()
		if removeErr := os.Remove(path); removeErr == nil {
			prunedCount++
			freedBytes += size
		}
		return nil
	})
	return prunedCount, freedBytes, walkErr
}
