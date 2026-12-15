package auth

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"
)

var (
	ErrUserExists         = errors.New("username already exists")
	ErrInvalidCredentials = errors.New("invalid username or password")
	ErrInvalidInput       = errors.New("username (>=3 chars) and password (>=6 chars) are required")
)

type User struct {
	ID        string `json:"id"`
	Username  string `json:"username"`
	Role      string `json:"role"`
	CreatedAt string `json:"createdAt"`
}

type RegisterUserInput struct {
	Username        string `json:"username"`
	Password        string `json:"password"`
	BootstrapSecret string `json:"bootstrapSecret,omitempty"`
}

type LoginInput struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

type AuthSessionResult struct {
	User  User   `json:"user"`
	Token string `json:"token"`
}

func (s *Service) HasUsers(ctx context.Context) (bool, error) {
	var count int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM users`).Scan(&count); err != nil {
		return false, err
	}
	return count > 0, nil
}

func (s *Service) RegisterUser(ctx context.Context, input RegisterUserInput) (*AuthSessionResult, error) {
	username := strings.TrimSpace(input.Username)
	if len(username) < 3 || len(input.Password) < 6 {
		return nil, ErrInvalidInput
	}

	hasUsers, err := s.HasUsers(ctx)
	if err != nil {
		return nil, err
	}
	// First user initializes the server directly; subsequent registrations require bootstrapSecret.
	if hasUsers {
		expectedSecret, err := s.GetBootstrapSecret(ctx)
		if err != nil {
			return nil, err
		}
		if subtle.ConstantTimeCompare([]byte(input.BootstrapSecret), []byte(expectedSecret)) != 1 {
			return nil, ErrInvalidBootstrapSecret
		}
	}

	userID, err := randomHex(16)
	if err != nil {
		return nil, err
	}
	pwHash, err := hashPassword(input.Password)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC().Format(time.RFC3339)

	_, err = s.db.ExecContext(ctx, `
		INSERT INTO users (id, username, password_hash, role, created_at)
		VALUES (?, ?, ?, 'admin', ?)
	`, userID, username, pwHash, now)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "unique") {
			return nil, ErrUserExists
		}
		return nil, fmt.Errorf("insert user: %w", err)
	}

	user := User{
		ID:        userID,
		Username:  username,
		Role:      "admin",
		CreatedAt: now,
	}
	token, err := s.createSession(ctx, user.ID)
	if err != nil {
		return nil, err
	}
	return &AuthSessionResult{User: user, Token: token}, nil
}

func (s *Service) LoginUser(ctx context.Context, input LoginInput) (*AuthSessionResult, error) {
	username := strings.TrimSpace(input.Username)
	if username == "" || input.Password == "" {
		return nil, ErrInvalidCredentials
	}

	var u User
	var storedHash string
	err := s.db.QueryRowContext(ctx, `
		SELECT id, username, password_hash, role, created_at
		FROM users
		WHERE username = ?
	`, username).Scan(&u.ID, &u.Username, &storedHash, &u.Role, &u.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrInvalidCredentials
	}
	if err != nil {
		return nil, err
	}

	if !verifyPassword(input.Password, storedHash) {
		return nil, ErrInvalidCredentials
	}

	token, err := s.createSession(ctx, u.ID)
	if err != nil {
		return nil, err
	}
	return &AuthSessionResult{User: u, Token: token}, nil
}

func (s *Service) AuthenticateUserSession(ctx context.Context, token string) (*User, error) {
	if !strings.HasPrefix(token, "nxu_") {
		return nil, ErrUnauthorized
	}
	tokenHash := hashToken(token)
	var u User
	var expiresAtStr string
	err := s.db.QueryRowContext(ctx, `
		SELECT u.id, u.username, u.role, u.created_at, s.expires_at
		FROM sessions s
		JOIN users u ON u.id = s.user_id
		WHERE s.token_hash = ?
	`, tokenHash).Scan(&u.ID, &u.Username, &u.Role, &u.CreatedAt, &expiresAtStr)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrUnauthorized
	}
	if err != nil {
		return nil, err
	}

	expiresAt, err := time.Parse(time.RFC3339, expiresAtStr)
	if err != nil || time.Now().UTC().After(expiresAt) {
		_, _ = s.db.ExecContext(ctx, `DELETE FROM sessions WHERE token_hash = ?`, tokenHash)
		return nil, ErrUnauthorized
	}
	return &u, nil
}

func (s *Service) LogoutSession(ctx context.Context, token string) error {
	if token == "" {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM sessions WHERE token_hash = ?`, hashToken(token))
	return err
}

func (s *Service) createSession(ctx context.Context, userID string) (string, error) {
	raw, err := randomHex(32)
	if err != nil {
		return "", err
	}
	token := "nxu_" + raw
	now := time.Now().UTC()
	expires := now.Add(30 * 24 * time.Hour)

	_, err = s.db.ExecContext(ctx, `
		INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
		VALUES (?, ?, ?, ?)
	`, hashToken(token), userID, expires.Format(time.RFC3339), now.Format(time.RFC3339))
	if err != nil {
		return "", fmt.Errorf("create session: %w", err)
	}
	return token, nil
}

// PBKDF2-HMAC-SHA256 (100,000 iterations) using Go stdlib only.
const pbkdf2Iterations = 100_000

func hashPassword(password string) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	dk := pbkdf2SHA256([]byte(password), salt, pbkdf2Iterations, 32)
	return fmt.Sprintf("pbkdf2_sha256$%d$%s$%s", pbkdf2Iterations, hex.EncodeToString(salt), hex.EncodeToString(dk)), nil
}

func verifyPassword(password, encoded string) bool {
	parts := strings.Split(encoded, "$")
	if len(parts) != 4 || parts[0] != "pbkdf2_sha256" {
		return false
	}
	salt, err := hex.DecodeString(parts[2])
	if err != nil {
		return false
	}
	expected, err := hex.DecodeString(parts[3])
	if err != nil {
		return false
	}
	actual := pbkdf2SHA256([]byte(password), salt, pbkdf2Iterations, len(expected))
	return subtle.ConstantTimeCompare(actual, expected) == 1
}

func pbkdf2SHA256(password, salt []byte, iter, keyLen int) []byte {
	hashLen := sha256.Size
	numBlocks := (keyLen + hashLen - 1) / hashLen
	out := make([]byte, 0, numBlocks*hashLen)

	var blockBuf [4]byte
	for block := 1; block <= numBlocks; block++ {
		mac := hmac.New(sha256.New, password)
		mac.Write(salt)
		binary.BigEndian.PutUint32(blockBuf[:], uint32(block))
		mac.Write(blockBuf[:])
		u := mac.Sum(nil)
		t := make([]byte, len(u))
		copy(t, u)

		for i := 1; i < iter; i++ {
			mac.Reset()
			mac.Write(u)
			u = mac.Sum(u[:0])
			for j := range t {
				t[j] ^= u[j]
			}
		}
		out = append(out, t...)
	}
	return out[:keyLen]
}
