package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"time"
)

var (
	ErrInvalidBootstrapSecret = errors.New("invalid bootstrap secret")
	ErrUnauthorized           = errors.New("unauthorized device token")
	ErrInvalidPlatform        = errors.New("unsupported device platform")
	ErrWeakBootstrapSecret    = errors.New("bootstrap secret must be at least 6 characters")
)

type Device struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Platform      string `json:"platform"`
	PluginVersion string `json:"pluginVersion"`
	Online        bool   `json:"online"`
	LastSeenAt    string `json:"lastSeenAt"`
	CreatedAt     string `json:"createdAt"`
}

type RegisterInput struct {
	BootstrapSecret string `json:"bootstrapSecret"`
	DeviceName      string `json:"deviceName"`
	Platform        string `json:"platform"`
	PluginVersion   string `json:"pluginVersion"`
}

type RegisterResult struct {
	Device Device `json:"device"`
	Token  string `json:"token"`
}

type Service struct {
	db              *sql.DB
	bootstrapSecret string
}

func NewService(db *sql.DB, bootstrapSecret string) *Service {
	return &Service{
		db:              db,
		bootstrapSecret: bootstrapSecret,
	}
}

func (s *Service) GetBootstrapSecret(ctx context.Context) (string, error) {
	var val string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM system_settings WHERE key = 'bootstrap_secret'`).Scan(&val)
	if errors.Is(err, sql.ErrNoRows) {
		return s.bootstrapSecret, nil
	}
	if err != nil {
		return "", err
	}
	if val == "" {
		return s.bootstrapSecret, nil
	}
	return val, nil
}

func (s *Service) SetBootstrapSecret(ctx context.Context, newSecret string) error {
	if len(newSecret) < 6 {
		return ErrWeakBootstrapSecret
	}
	now := time.Now().UTC().Format(time.RFC3339)
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO system_settings (key, value, updated_at)
		VALUES ('bootstrap_secret', ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
	`, newSecret, now)
	return err
}

func (s *Service) RegisterDevice(ctx context.Context, input RegisterInput) (*RegisterResult, error) {
	expectedSecret, err := s.GetBootstrapSecret(ctx)
	if err != nil {
		return nil, err
	}
	if subtle.ConstantTimeCompare([]byte(input.BootstrapSecret), []byte(expectedSecret)) != 1 {
		return nil, ErrInvalidBootstrapSecret
	}
	if !isValidPlatform(input.Platform) {
		return nil, ErrInvalidPlatform
	}
	if input.DeviceName == "" {
		input.DeviceName = "Unnamed Device"
	}
	if input.PluginVersion == "" {
		input.PluginVersion = "0.1.0"
	}

	deviceID, err := randomHex(16)
	if err != nil {
		return nil, fmt.Errorf("generate device id: %w", err)
	}
	rawToken, err := randomHex(32)
	if err != nil {
		return nil, fmt.Errorf("generate device token: %w", err)
	}

	token := "nxs_" + rawToken
	tokenHash := hashToken(token)
	now := time.Now().UTC().Format(time.RFC3339)

	_, err = s.db.ExecContext(ctx, `
		INSERT INTO devices (id, name, platform, plugin_version, token_hash, revoked, last_seen_at, created_at)
		VALUES (?, ?, ?, ?, ?, 0, ?, ?)
	`, deviceID, input.DeviceName, input.Platform, input.PluginVersion, tokenHash, now, now)
	if err != nil {
		return nil, fmt.Errorf("insert device: %w", err)
	}

	return &RegisterResult{
		Device: Device{
			ID:            deviceID,
			Name:          input.DeviceName,
			Platform:      input.Platform,
			PluginVersion: input.PluginVersion,
			Online:        false,
			LastSeenAt:    now,
			CreatedAt:     now,
		},
		Token: token,
	}, nil
}

func (s *Service) Authenticate(ctx context.Context, token string) (*Device, error) {
	if token == "" {
		return nil, ErrUnauthorized
	}
	tokenHash := hashToken(token)

	var d Device
	var revoked int
	err := s.db.QueryRowContext(ctx, `
		SELECT id, name, platform, plugin_version, revoked, last_seen_at, created_at
		FROM devices
		WHERE token_hash = ?
	`, tokenHash).Scan(&d.ID, &d.Name, &d.Platform, &d.PluginVersion, &revoked, &d.LastSeenAt, &d.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) || revoked != 0 {
		return nil, ErrUnauthorized
	}
	if err != nil {
		return nil, fmt.Errorf("query device by token: %w", err)
	}
	return &d, nil
}

func (s *Service) TouchLastSeen(ctx context.Context, deviceID string) error {
	now := time.Now().UTC().Format(time.RFC3339)
	_, err := s.db.ExecContext(ctx, `UPDATE devices SET last_seen_at = ? WHERE id = ?`, now, deviceID)
	return err
}

func (s *Service) UpdateDevicePluginVersion(ctx context.Context, deviceID, pluginVersion string) error {
	now := time.Now().UTC().Format(time.RFC3339)
	if pluginVersion == "" {
		return s.TouchLastSeen(ctx, deviceID)
	}
	_, err := s.db.ExecContext(ctx, `UPDATE devices SET plugin_version = ?, last_seen_at = ? WHERE id = ?`, pluginVersion, now, deviceID)
	return err
}

func (s *Service) RevokeDevice(ctx context.Context, deviceID string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE devices SET revoked = 1 WHERE id = ?`, deviceID)
	return err
}

func (s *Service) ListDevices(ctx context.Context) ([]Device, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, name, platform, plugin_version, last_seen_at, created_at
		FROM devices
		WHERE revoked = 0
		ORDER BY created_at DESC
	`)
	if err != nil {
		return nil, fmt.Errorf("list devices: %w", err)
	}
	defer rows.Close()

	var devices []Device
	for rows.Next() {
		var d Device
		if err := rows.Scan(&d.ID, &d.Name, &d.Platform, &d.PluginVersion, &d.LastSeenAt, &d.CreatedAt); err != nil {
			return nil, err
		}
		devices = append(devices, d)
	}
	return devices, rows.Err()
}

func isValidPlatform(p string) bool {
	switch p {
	case "macos", "windows", "linux", "android", "ios":
		return true
	default:
		return false
	}
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func randomHex(numBytes int) (string, error) {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}
