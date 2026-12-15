package auth

import (
	"context"
	"errors"
	"testing"

	"github.com/nexus-sync/nexus/apps/server/internal/database"
)

func TestDeviceLifecycle(t *testing.T) {
	db, err := database.Open(":memory:")
	if err != nil {
		t.Fatalf("open memory db: %v", err)
	}
	defer db.Close()

	svc := NewService(db, "top-secret")
	ctx := context.Background()

	if _, err := svc.RegisterDevice(ctx, RegisterInput{
		BootstrapSecret: "wrong",
		DeviceName:      "Mac",
		Platform:        "macos",
	}); !errors.Is(err, ErrInvalidBootstrapSecret) {
		t.Fatalf("expected ErrInvalidBootstrapSecret, got %v", err)
	}

	res, err := svc.RegisterDevice(ctx, RegisterInput{
		BootstrapSecret: "top-secret",
		DeviceName:      "Mac mini M4",
		Platform:        "macos",
		PluginVersion:   "0.1.0",
	})
	if err != nil {
		t.Fatalf("register device: %v", err)
	}
	if res.Token == "" || res.Device.ID == "" {
		t.Fatalf("expected non-empty device id and token")
	}

	authed, err := svc.Authenticate(ctx, res.Token)
	if err != nil {
		t.Fatalf("authenticate: %v", err)
	}
	if authed.ID != res.Device.ID {
		t.Fatalf("expected device %s, got %s", res.Device.ID, authed.ID)
	}

	if err := svc.RevokeDevice(ctx, res.Device.ID); err != nil {
		t.Fatalf("revoke device: %v", err)
	}

	if _, err := svc.Authenticate(ctx, res.Token); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized after revoke, got %v", err)
	}
}
