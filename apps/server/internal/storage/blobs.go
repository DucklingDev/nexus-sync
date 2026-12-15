package storage

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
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
	var total int64
	_ = filepath.Walk(s.rootDir, func(_ string, info os.FileInfo, err error) error {
		if err == nil && !info.IsDir() {
			total += info.Size()
		}
		return nil
	})
	return total
}
