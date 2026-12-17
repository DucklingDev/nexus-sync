package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/nexus-sync/nexus/apps/server/internal/api"
	"github.com/nexus-sync/nexus/apps/server/internal/auth"
	"github.com/nexus-sync/nexus/apps/server/internal/backup"
	"github.com/nexus-sync/nexus/apps/server/internal/database"
	"github.com/nexus-sync/nexus/apps/server/internal/registry"
	"github.com/nexus-sync/nexus/apps/server/internal/storage"
	syncsvc "github.com/nexus-sync/nexus/apps/server/internal/sync"
	"github.com/nexus-sync/nexus/apps/server/internal/ws"
)

func main() {
	addr := envOr("NEXUS_ADDR", ":8787")
	dataDir := envOr("NEXUS_DATA_DIR", "./data")
	bootstrapSecret := envOr("NEXUS_BOOTSTRAP_SECRET", "dev-bootstrap-secret")
	publishSecret := envOr("NEXUS_PUBLISH_SECRET", bootstrapSecret)
	consoleDir := envOr("NEXUS_CONSOLE_DIR", "../console/dist")

	db, err := database.Open(filepath.Join(dataDir, "nexus.db"))
	if err != nil {
		log.Fatalf("init database: %v", err)
	}
	defer db.Close()

	blobs, err := storage.NewBlobStore(filepath.Join(dataDir, "blobs"))
	if err != nil {
		log.Fatalf("init blob store: %v", err)
	}

	authSvc := auth.NewService(db, bootstrapSecret)
	syncService := syncsvc.NewService(db, blobs)
	registrySvc := registry.NewService(db, blobs)
	backupSvc, err := backup.NewService(filepath.Join(dataDir, "backups"), db, syncService)
	if err != nil {
		log.Fatalf("init backup service: %v", err)
	}
	hub := ws.NewHub(authSvc)
	handler := api.NewServer(authSvc, syncService, registrySvc, backupSvc, publishSecret, consoleDir, hub)

	// Background daily GC scheduler for expired versions, old snapshots, and orphan blobs
	gcStop := make(chan struct{})
	go func() {
		ticker := time.NewTicker(24 * time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				report, err := backupSvc.RunGC(context.Background(), 5*time.Minute)
				if err != nil {
					log.Printf("scheduled GC failed: %v", err)
				} else if report.PrunedVersions > 0 || report.PrunedBlobs > 0 || report.PrunedBackups > 0 || report.PrunedPluginVersions > 0 {
					hub.NotifyConsole()
					log.Printf("scheduled GC complete: pruned %d file versions, %d plugin versions, %d blobs, %d backups (freed %d bytes)",
						report.PrunedVersions, report.PrunedPluginVersions, report.PrunedBlobs, report.PrunedBackups, report.FreedBytes)
				}
			case <-gcStop:
				return
			}
		}
	}()

	srv := &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("Nexus Server listening on %s (dataDir=%s)", addr, dataDir)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("server error: %v", err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop
	close(gcStop)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	log.Println("Shutting down Nexus Server...")
	if err := srv.Shutdown(ctx); err != nil {
		log.Printf("graceful shutdown error: %v", err)
	}
}

func envOr(key, fallback string) string {
	if val := os.Getenv(key); val != "" {
		return val
	}
	return fallback
}
