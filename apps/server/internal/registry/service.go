package registry

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/nexus-sync/nexus/apps/server/internal/storage"
)

var (
	ErrInvalidPluginID     = errors.New("invalid plugin id")
	ErrInvalidSignature    = errors.New("invalid ed25519 plugin signature")
	ErrDowngradeNotAllowed = errors.New("publishing lower or equal version is blocked (use rollback)")
	ErrReleaseNotFound     = errors.New("plugin release not found")
	ErrInvalidChannel      = errors.New("invalid release channel (must be stable or dev)")
)

type ReleaseMeta struct {
	PluginID         string `json:"pluginId"`
	Name             string `json:"name"`
	Description      string `json:"description"`
	Author           string `json:"author"`
	Version          string `json:"version"`
	Channel          string `json:"channel"`
	MinAppVersion    string `json:"minAppVersion"`
	IsDesktopOnly    bool   `json:"isDesktopOnly"`
	MainJsSHA256     string `json:"mainJsSha256"`
	ManifestSHA256   string `json:"manifestSha256"`
	StylesCssSHA256  string `json:"stylesCssSha256,omitempty"`
	SignatureEd25519 string `json:"signatureEd25519"`
	PublicKeyEd25519 string `json:"publicKeyEd25519"`
	ReleasedAt       string `json:"releasedAt"`
}

type PublishInput struct {
	module           *ConsoleModule
	overwrite        bool
	PluginID         string `json:"pluginId"`
	Name             string `json:"name"`
	Description      string `json:"description"`
	Author           string `json:"author"`
	Version          string `json:"version"`
	Channel          string `json:"channel"`
	MinAppVersion    string `json:"minAppVersion"`
	IsDesktopOnly    bool   `json:"isDesktopOnly"`
	MainJsBase64     string `json:"mainJsBase64"`
	ManifestBase64   string `json:"manifestBase64"`
	StylesCssBase64  string `json:"stylesCssBase64,omitempty"`
	SignatureEd25519 string `json:"signatureEd25519"`
	PublicKeyEd25519 string `json:"publicKeyEd25519"`
}

type PolicyInput struct {
	PluginID      string `json:"pluginId"`
	Platform      string `json:"platform"`
	Enabled       bool   `json:"enabled"`
	PinnedVersion string `json:"pinnedVersion,omitempty"`
	Channel       string `json:"channel"`
}

type DesiredPluginState struct {
	PluginID       string       `json:"pluginId"`
	Action         string       `json:"action"` // "install" or "uninstall"
	AllowDowngrade bool         `json:"allowDowngrade,omitempty"`
	Release        *ReleaseMeta `json:"release,omitempty"`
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

type PluginSummary struct {
	PluginID            string          `json:"pluginId"`
	Name                string          `json:"name"`
	Description         string          `json:"description"`
	Author              string          `json:"author"`
	IsDesktopOnly       bool            `json:"isDesktopOnly"`
	GlobalEnabled       bool            `json:"globalEnabled"`
	ActiveStableVersion string          `json:"activeStableVersion"`
	ActiveDevVersion    string          `json:"activeDevVersion"`
	DevicePolicies      map[string]bool `json:"devicePolicies"`
	UpdatedAt           string          `json:"updatedAt"`
}

func (s *Service) ListPlugins(ctx context.Context) ([]PluginSummary, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT plugin_id, name, description, author, is_desktop_only, global_enabled, active_stable_version, active_dev_version, updated_at
		FROM plugins
		ORDER BY plugin_id ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]PluginSummary, 0)
	for rows.Next() {
		var p PluginSummary
		var desktopInt, globalInt int
		if err := rows.Scan(&p.PluginID, &p.Name, &p.Description, &p.Author, &desktopInt, &globalInt, &p.ActiveStableVersion, &p.ActiveDevVersion, &p.UpdatedAt); err != nil {
			return nil, err
		}
		p.IsDesktopOnly = desktopInt != 0
		p.GlobalEnabled = globalInt != 0
		p.DevicePolicies = make(map[string]bool)
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// Attach per-device overrides
	polRows, err := s.db.QueryContext(ctx, `SELECT plugin_id, device_id, enabled FROM plugin_device_policies`)
	if err == nil {
		defer polRows.Close()
		byPlugin := make(map[string]int, len(out))
		for i := range out {
			byPlugin[out[i].PluginID] = i
		}
		for polRows.Next() {
			var pid, did string
			var en int
			if err := polRows.Scan(&pid, &did, &en); err == nil {
				if idx, ok := byPlugin[pid]; ok {
					out[idx].DevicePolicies[did] = en != 0
				}
			}
		}
	}

	return out, nil
}

func (s *Service) SetGlobalEnabled(ctx context.Context, pluginID string, enabled bool) error {
	if !isValidPluginID(pluginID) {
		return ErrInvalidPluginID
	}
	now := time.Now().UTC().Format(time.RFC3339)
	res, err := s.db.ExecContext(ctx, `
		UPDATE plugins SET global_enabled = ?, updated_at = ? WHERE plugin_id = ?
	`, boolToInt(enabled), now, pluginID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrReleaseNotFound
	}
	return nil
}

func (s *Service) SetDevicePolicy(ctx context.Context, pluginID, deviceID string, enabled bool) error {
	if !isValidPluginID(pluginID) {
		return ErrInvalidPluginID
	}
	if strings.TrimSpace(deviceID) == "" {
		return errors.New("deviceId is required")
	}
	now := time.Now().UTC().Format(time.RFC3339)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO plugin_device_policies (plugin_id, device_id, enabled, updated_at)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(plugin_id, device_id) DO UPDATE SET
			enabled = excluded.enabled,
			updated_at = excluded.updated_at
	`, pluginID, deviceID, boolToInt(enabled), now)
	return err
}

func (s *Service) Publish(ctx context.Context, input PublishInput) (*ReleaseMeta, error) {
	if !isValidPluginID(input.PluginID) {
		return nil, ErrInvalidPluginID
	}
	if input.Channel == "" {
		input.Channel = "stable"
	}
	if input.Channel != "stable" && input.Channel != "dev" {
		return nil, ErrInvalidChannel
	}
	if input.MinAppVersion == "" {
		input.MinAppVersion = "1.6.0"
	}

	mainBytes, err := base64.StdEncoding.DecodeString(input.MainJsBase64)
	if err != nil || len(mainBytes) == 0 {
		return nil, fmt.Errorf("decode main.js: %w", err)
	}
	manifestBytes, err := base64.StdEncoding.DecodeString(input.ManifestBase64)
	if err != nil || len(manifestBytes) == 0 {
		return nil, fmt.Errorf("decode manifest.json: %w", err)
	}

	var stylesBytes []byte
	var stylesSHA string
	if input.StylesCssBase64 != "" {
		stylesBytes, err = base64.StdEncoding.DecodeString(input.StylesCssBase64)
		if err != nil {
			return nil, fmt.Errorf("decode styles.css: %w", err)
		}
		stylesSHA = sha256Hex(stylesBytes)
	}

	mainSHA := sha256Hex(mainBytes)
	manifestSHA := sha256Hex(manifestBytes)

	// Verify Ed25519 signature before persisting anything
	if !VerifyPluginSignature(input.PublicKeyEd25519, input.SignatureEd25519, input.PluginID, input.Version, input.Channel, mainSHA, manifestSHA, stylesSHA) {
		return nil, ErrInvalidSignature
	}

	// Anti-downgrade check against current active version on the same channel
	currentActive, err := s.getActiveVersion(ctx, input.PluginID, input.Channel)
	if err != nil {
		return nil, err
	}
	if currentActive != "" && compareSemver(input.Version, currentActive) <= 0 && !(input.overwrite && input.Version == currentActive) {
		return nil, ErrDowngradeNotAllowed
	}

	// Persist immutable blobs
	if err := s.blobs.Put(mainSHA, mainBytes); err != nil {
		return nil, fmt.Errorf("store main.js blob: %w", err)
	}
	if err := s.blobs.Put(manifestSHA, manifestBytes); err != nil {
		return nil, fmt.Errorf("store manifest.json blob: %w", err)
	}
	if stylesSHA != "" {
		if err := s.blobs.Put(stylesSHA, stylesBytes); err != nil {
			return nil, fmt.Errorf("store styles.css blob: %w", err)
		}
	}

	now := time.Now().UTC().Format(time.RFC3339)
	desktopInt := boolToInt(input.IsDesktopOnly)

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	_, err = tx.ExecContext(ctx, `
		INSERT INTO plugins (plugin_id, name, description, author, is_desktop_only, active_stable_version, active_dev_version, allow_downgrade, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
		ON CONFLICT(plugin_id) DO UPDATE SET
			name = excluded.name,
			description = excluded.description,
			author = excluded.author,
			is_desktop_only = excluded.is_desktop_only,
			active_stable_version = CASE WHEN ? = 'stable' THEN ? ELSE plugins.active_stable_version END,
			active_dev_version = CASE WHEN ? = 'dev' THEN ? ELSE plugins.active_dev_version END,
			allow_downgrade = 0,
			updated_at = excluded.updated_at
	`,
		input.PluginID, input.Name, input.Description, input.Author, desktopInt,
		conditionalStr(input.Channel == "stable", input.Version),
		conditionalStr(input.Channel == "dev", input.Version),
		now, now,
		input.Channel, input.Version,
		input.Channel, input.Version,
	)
	if err != nil {
		return nil, fmt.Errorf("upsert plugin: %w", err)
	}

	if input.overwrite {
		if _, err = tx.ExecContext(ctx, "DELETE FROM plugin_releases WHERE plugin_id=? AND version=? AND channel=?", input.PluginID, input.Version, input.Channel); err != nil {
			return nil, err
		}
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO plugin_releases (plugin_id, version, channel, min_app_version, is_desktop_only, main_js_sha256, manifest_sha256, styles_css_sha256, signature_ed25519, public_key_ed25519, released_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, input.PluginID, input.Version, input.Channel, input.MinAppVersion, desktopInt, mainSHA, manifestSHA, stylesSHA, strings.ToLower(input.SignatureEd25519), strings.ToLower(input.PublicKeyEd25519), now)
	if err != nil {
		return nil, fmt.Errorf("insert plugin release: %w", err)
	}

	if m := input.module; m != nil {
		_, err = tx.ExecContext(ctx, "INSERT INTO console_modules(plugin_id,version,title,icon,digest,document) VALUES(?,?,?,?,?,?)", input.PluginID, input.Version, m.Title, m.Icon, m.Digest, m.Document)
		if err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}

	return &ReleaseMeta{
		PluginID:         input.PluginID,
		Name:             input.Name,
		Description:      input.Description,
		Author:           input.Author,
		Version:          input.Version,
		Channel:          input.Channel,
		MinAppVersion:    input.MinAppVersion,
		IsDesktopOnly:    input.IsDesktopOnly,
		MainJsSHA256:     mainSHA,
		ManifestSHA256:   manifestSHA,
		StylesCssSHA256:  stylesSHA,
		SignatureEd25519: strings.ToLower(input.SignatureEd25519),
		PublicKeyEd25519: strings.ToLower(input.PublicKeyEd25519),
		ReleasedAt:       now,
	}, nil
}

func (s *Service) Rollback(ctx context.Context, pluginID, channel, targetVersion string) (*ReleaseMeta, error) {
	if channel == "" {
		channel = "stable"
	}
	if channel != "stable" && channel != "dev" {
		return nil, ErrInvalidChannel
	}

	rel, err := s.GetRelease(ctx, pluginID, targetVersion)
	if err != nil {
		return nil, err
	}

	now := time.Now().UTC().Format(time.RFC3339)
	col := "active_stable_version"
	if channel == "dev" {
		col = "active_dev_version"
	}
	// GC may have removed the target after GetRelease.
	result, err := s.db.ExecContext(ctx, fmt.Sprintf(`
  UPDATE plugins SET %s = ?, allow_downgrade = 1, updated_at = ? WHERE plugin_id = ?
  AND EXISTS (SELECT 1 FROM plugin_releases WHERE plugin_id = ? AND version = ?)
 `, col), targetVersion, now, pluginID, pluginID, targetVersion)
	if err != nil {
		return nil, err
	}
	if n, err := result.RowsAffected(); err != nil {
		return nil, err
	} else if n == 0 {
		return nil, ErrReleaseNotFound
	}
	return rel, nil
}

func (s *Service) SetPolicy(ctx context.Context, input PolicyInput) error {
	if !isValidPluginID(input.PluginID) {
		return ErrInvalidPluginID
	}
	if input.Channel == "" {
		input.Channel = "stable"
	}
	now := time.Now().UTC().Format(time.RFC3339)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO plugin_policies (plugin_id, platform, enabled, pinned_version, channel, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(plugin_id, platform) DO UPDATE SET
			enabled = excluded.enabled,
			pinned_version = excluded.pinned_version,
			channel = excluded.channel,
			updated_at = excluded.updated_at
	`, input.PluginID, input.Platform, boolToInt(input.Enabled), input.PinnedVersion, input.Channel, now)
	return err
}

func (s *Service) GetRelease(ctx context.Context, pluginID, version string) (*ReleaseMeta, error) {
	var r ReleaseMeta
	var desktopInt int
	err := s.db.QueryRowContext(ctx, `
		SELECT p.plugin_id, p.name, p.description, p.author, r.version, r.channel, r.min_app_version, r.is_desktop_only,
		       r.main_js_sha256, r.manifest_sha256, r.styles_css_sha256, r.signature_ed25519, r.public_key_ed25519, r.released_at
		FROM plugin_releases r
		JOIN plugins p ON p.plugin_id = r.plugin_id
		WHERE r.plugin_id = ? AND r.version = ?
	`, pluginID, version).Scan(
		&r.PluginID, &r.Name, &r.Description, &r.Author, &r.Version, &r.Channel, &r.MinAppVersion, &desktopInt,
		&r.MainJsSHA256, &r.ManifestSHA256, &r.StylesCssSHA256, &r.SignatureEd25519, &r.PublicKeyEd25519, &r.ReleasedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrReleaseNotFound
	}
	if err != nil {
		return nil, err
	}
	r.IsDesktopOnly = desktopInt != 0
	return &r, nil
}

func (s *Service) DesiredForPlatform(ctx context.Context, platform string) ([]DesiredPluginState, error) {
	return s.DesiredForDevice(ctx, "", platform)
}

func (s *Service) DesiredForDevice(ctx context.Context, deviceID, platform string) ([]DesiredPluginState, error) {
	isMobile := platform == "android" || platform == "ios"

	rows, err := s.db.QueryContext(ctx, `
		SELECT p.plugin_id, p.is_desktop_only, p.global_enabled, p.active_stable_version, p.active_dev_version, p.allow_downgrade,
		       pol.enabled, pol.pinned_version, pol.channel,
		       dpol.enabled
		FROM plugins p
		LEFT JOIN plugin_policies pol ON pol.plugin_id = p.plugin_id AND pol.platform = ?
		LEFT JOIN plugin_device_policies dpol ON dpol.plugin_id = p.plugin_id AND dpol.device_id = ?
		ORDER BY p.plugin_id ASC
	`, platform, deviceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	type rowData struct {
		pluginID        string
		desktopOnly     bool
		globalEnabled   bool
		stableVer       string
		devVer          string
		allowDowngrade  bool
		hasPolicy       bool
		policyEnabled   bool
		pinnedVer       string
		channel         string
		hasDevicePolicy bool
		devicePolicyOn  bool
	}

	var items []rowData
	for rows.Next() {
		var rd rowData
		var desktopInt, globalInt, downgradeInt int
		var polEnabled, devPolEnabled sql.NullInt64
		var polPinned, polChannel sql.NullString
		if err := rows.Scan(&rd.pluginID, &desktopInt, &globalInt, &rd.stableVer, &rd.devVer, &downgradeInt, &polEnabled, &polPinned, &polChannel, &devPolEnabled); err != nil {
			return nil, err
		}
		rd.desktopOnly = desktopInt != 0
		rd.globalEnabled = globalInt != 0
		rd.allowDowngrade = downgradeInt != 0
		rd.hasPolicy = polEnabled.Valid
		rd.policyEnabled = !polEnabled.Valid || polEnabled.Int64 != 0
		rd.pinnedVer = polPinned.String
		rd.channel = "stable"
		if polChannel.Valid && polChannel.String != "" {
			rd.channel = polChannel.String
		}
		rd.hasDevicePolicy = devPolEnabled.Valid
		rd.devicePolicyOn = !devPolEnabled.Valid || devPolEnabled.Int64 != 0
		items = append(items, rd)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	result := make([]DesiredPluginState, 0, len(items))
	for _, it := range items {
		// Global kill-switch, platform compatibility check, per-device toggle, or platform policy disable
		if !it.globalEnabled ||
			(isMobile && it.desktopOnly) ||
			(it.hasDevicePolicy && !it.devicePolicyOn) ||
			(it.hasPolicy && !it.policyEnabled) {
			result = append(result, DesiredPluginState{
				PluginID: it.pluginID,
				Action:   "uninstall",
			})
			continue
		}

		targetVer := it.pinnedVer
		if targetVer == "" {
			if it.channel == "dev" && it.devVer != "" {
				targetVer = it.devVer
			} else {
				targetVer = it.stableVer
			}
		}
		if targetVer == "" {
			continue
		}

		rel, err := s.GetRelease(ctx, it.pluginID, targetVer)
		if err != nil {
			continue
		}

		result = append(result, DesiredPluginState{
			PluginID:       it.pluginID,
			Action:         "install",
			AllowDowngrade: it.allowDowngrade || it.pinnedVer != "",
			Release:        rel,
		})
	}

	return result, nil
}

func (s *Service) getActiveVersion(ctx context.Context, pluginID, channel string) (string, error) {
	col := "active_stable_version"
	if channel == "dev" {
		col = "active_dev_version"
	}
	var ver string
	err := s.db.QueryRowContext(ctx, fmt.Sprintf(`SELECT %s FROM plugins WHERE plugin_id = ?`, col), pluginID).Scan(&ver)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return ver, err
}

func VerifyPluginSignature(pubKeyHex, sigHex, pluginID, version, channel, mainSHA, manifestSHA, stylesSHA string) bool {
	pubBytes, err := hex.DecodeString(strings.TrimSpace(pubKeyHex))
	if err != nil || len(pubBytes) != ed25519.PublicKeySize {
		return false
	}
	sigBytes, err := hex.DecodeString(strings.TrimSpace(sigHex))
	if err != nil || len(sigBytes) != ed25519.SignatureSize {
		return false
	}
	canonical := strings.Join([]string{
		"nexus-plugin-v1",
		pluginID,
		version,
		channel,
		mainSHA,
		manifestSHA,
		stylesSHA,
	}, "\n")
	return ed25519.Verify(ed25519.PublicKey(pubBytes), []byte(canonical), sigBytes)
}

func compareSemver(a, b string) int {
	parse := func(v string) [3]int {
		v = strings.TrimPrefix(v, "v")
		if idx := strings.IndexByte(v, '-'); idx >= 0 {
			v = v[:idx]
		}
		parts := strings.Split(v, ".")
		var out [3]int
		for i := 0; i < len(parts) && i < 3; i++ {
			out[i], _ = strconv.Atoi(parts[i])
		}
		return out
	}
	pa, pb := parse(a), parse(b)
	for i := 0; i < 3; i++ {
		if pa[i] < pb[i] {
			return -1
		}
		if pa[i] > pb[i] {
			return 1
		}
	}
	return 0
}

func isValidPluginID(id string) bool {
	if id == "" || len(id) > 64 {
		return false
	}
	for _, r := range id {
		if !((r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_') {
			return false
		}
	}
	return true
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func conditionalStr(cond bool, s string) string {
	if cond {
		return s
	}
	return ""
}
