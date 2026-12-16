package registry

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path"
	"strings"
	"time"
)

type manifestFile struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Version       string `json:"version"`
	Description   string `json:"description"`
	Author        string `json:"author"`
	MinAppVersion string `json:"minAppVersion"`
	IsDesktopOnly bool   `json:"isDesktopOnly"`
}

// GetOrCreateServerSigningKey returns a persistent server-managed Ed25519 keypair stored in system_settings.
func (s *Service) GetOrCreateServerSigningKey(ctx context.Context) (pubHex string, priv ed25519.PrivateKey, err error) {
	var privHex string
	err = s.db.QueryRowContext(ctx, `SELECT value FROM system_settings WHERE key = 'server_signing_ed25519_priv'`).Scan(&privHex)
	if err == nil && privHex != "" {
		rawPriv, decErr := hex.DecodeString(privHex)
		if decErr == nil && len(rawPriv) == ed25519.PrivateKeySize {
			p := ed25519.PrivateKey(rawPriv)
			pub := p.Public().(ed25519.PublicKey)
			return hex.EncodeToString(pub), p, nil
		}
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", nil, err
	}

	pub, newPriv, genErr := ed25519.GenerateKey(rand.Reader)
	if genErr != nil {
		return "", nil, fmt.Errorf("generate server signing key: %w", genErr)
	}
	now := time.Now().UTC().Format(time.RFC3339)
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO system_settings (key, value, updated_at)
		VALUES ('server_signing_ed25519_priv', ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
	`, hex.EncodeToString(newPriv), now)
	if err != nil {
		return "", nil, err
	}
	return hex.EncodeToString(pub), newPriv, nil
}

// PublishFromZip extracts manifest.json, main.js, and optional styles.css from a zip archive,
// signs the release automatically with the server's Ed25519 key, and publishes it.
func (s *Service) PublishFromZip(ctx context.Context, zipBytes []byte, channel string, overwrite bool) (*ReleaseMeta, error) {
	if channel == "" {
		channel = "stable"
	}
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		return nil, fmt.Errorf("invalid zip archive: %w", err)
	}

	var manifestBytes, mainBytes, stylesBytes []byte
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		// Ignore macOS __MACOSX metadata files
		if strings.HasPrefix(f.Name, "__MACOSX/") {
			continue
		}
		base := path.Base(strings.ReplaceAll(f.Name, "\\", "/"))
		switch base {
		case "manifest.json", "main.js", "styles.css":
			rc, err := f.Open()
			if err != nil {
				return nil, fmt.Errorf("read %s from zip: %w", base, err)
			}
			content, readErr := io.ReadAll(io.LimitReader(rc, 30<<20))
			_ = rc.Close()
			if readErr != nil {
				return nil, readErr
			}
			switch base {
			case "manifest.json":
				manifestBytes = content
			case "main.js":
				mainBytes = content
			case "styles.css":
				stylesBytes = content
			}
		}
	}

	if len(manifestBytes) == 0 || len(mainBytes) == 0 {
		return nil, errors.New("压缩包中缺少 manifest.json 或 main.js")
	}

	var m manifestFile
	if err := json.Unmarshal(manifestBytes, &m); err != nil {
		return nil, fmt.Errorf("manifest.json 格式无效: %w", err)
	}
	if m.ID == "" || m.Version == "" {
		return nil, errors.New("manifest.json 必须包含 id 和 version 字段")
	}
	if m.Name == "" {
		m.Name = m.ID
	}

	if overwrite {
		// Remove existing release with same version so developer can re-upload same version easily
		_, _ = s.db.ExecContext(ctx, `DELETE FROM plugin_releases WHERE plugin_id = ? AND version = ?`, m.ID, m.Version)
		col := "active_stable_version"
		if channel == "dev" {
			col = "active_dev_version"
		}
		_, _ = s.db.ExecContext(ctx, fmt.Sprintf(`UPDATE plugins SET %s = '' WHERE plugin_id = ? AND %s = ?`, col, col), m.ID, m.Version)
	}

	pubHex, privKey, err := s.GetOrCreateServerSigningKey(ctx)
	if err != nil {
		return nil, err
	}

	mainSHA := sha256Hex(mainBytes)
	manifestSHA := sha256Hex(manifestBytes)
	stylesSHA := ""
	if len(stylesBytes) > 0 {
		stylesSHA = sha256Hex(stylesBytes)
	}

	canonical := strings.Join([]string{
		"nexus-plugin-v1",
		m.ID,
		m.Version,
		channel,
		mainSHA,
		manifestSHA,
		stylesSHA,
	}, "\n")
	sigHex := hex.EncodeToString(ed25519.Sign(privKey, []byte(canonical)))

	input := PublishInput{
		PluginID:         m.ID,
		Name:             m.Name,
		Description:      m.Description,
		Author:           m.Author,
		Version:          m.Version,
		Channel:          channel,
		MinAppVersion:    m.MinAppVersion,
		IsDesktopOnly:    m.IsDesktopOnly,
		MainJsBase64:     base64.StdEncoding.EncodeToString(mainBytes),
		ManifestBase64:   base64.StdEncoding.EncodeToString(manifestBytes),
		SignatureEd25519: sigHex,
		PublicKeyEd25519: pubHex,
	}
	if len(stylesBytes) > 0 {
		input.StylesCssBase64 = base64.StdEncoding.EncodeToString(stylesBytes)
	}

	return s.Publish(ctx, input)
}
