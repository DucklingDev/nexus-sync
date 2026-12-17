package database

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"

	_ "modernc.org/sqlite"
)

const schemaSQL = `
CREATE TABLE IF NOT EXISTS vaults (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL UNIQUE,
	created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	platform TEXT NOT NULL,
	plugin_version TEXT NOT NULL,
	token_hash TEXT NOT NULL UNIQUE,
	revoked INTEGER NOT NULL DEFAULT 0,
	last_seen_at TEXT NOT NULL,
	created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_devices_token_hash ON devices(token_hash);

CREATE TABLE IF NOT EXISTS files (
	file_id TEXT PRIMARY KEY,
	vault_id TEXT NOT NULL,
	path TEXT NOT NULL,
	version INTEGER NOT NULL,
	sha256 TEXT NOT NULL,
	size INTEGER NOT NULL,
	mtime INTEGER NOT NULL,
	deleted INTEGER NOT NULL DEFAULT 0,
	updated_by_device_id TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	FOREIGN KEY (vault_id) REFERENCES vaults(id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_files_active_path
	ON files(vault_id, path) WHERE deleted = 0;

CREATE INDEX IF NOT EXISTS idx_files_vault ON files(vault_id);

CREATE TABLE IF NOT EXISTS file_versions (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	vault_id TEXT NOT NULL,
	file_id TEXT NOT NULL,
	version INTEGER NOT NULL,
	path TEXT NOT NULL,
	sha256 TEXT NOT NULL,
	size INTEGER NOT NULL,
	mtime INTEGER NOT NULL,
	deleted INTEGER NOT NULL DEFAULT 0,
	device_id TEXT NOT NULL,
	created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_file_versions_lookup
	ON file_versions(vault_id, file_id, version DESC);

CREATE TABLE IF NOT EXISTS sync_events (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	vault_id TEXT NOT NULL,
	file_id TEXT NOT NULL,
	action TEXT NOT NULL,
	path TEXT NOT NULL,
	old_path TEXT NOT NULL DEFAULT '',
	version INTEGER NOT NULL,
	sha256 TEXT NOT NULL,
	size INTEGER NOT NULL,
	mtime INTEGER NOT NULL,
	deleted INTEGER NOT NULL DEFAULT 0,
	device_id TEXT NOT NULL,
	created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_events_vault_seq
	ON sync_events(vault_id, seq);

CREATE TABLE IF NOT EXISTS plugins (
	plugin_id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '',
	author TEXT NOT NULL DEFAULT '',
	is_desktop_only INTEGER NOT NULL DEFAULT 0,
	global_enabled INTEGER NOT NULL DEFAULT 1,
	active_stable_version TEXT NOT NULL DEFAULT '',
	active_dev_version TEXT NOT NULL DEFAULT '',
	allow_downgrade INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plugin_releases (
	plugin_id TEXT NOT NULL,
	version TEXT NOT NULL,
	channel TEXT NOT NULL,
	min_app_version TEXT NOT NULL DEFAULT '1.6.0',
	is_desktop_only INTEGER NOT NULL DEFAULT 0,
	main_js_sha256 TEXT NOT NULL,
	manifest_sha256 TEXT NOT NULL,
	styles_css_sha256 TEXT NOT NULL DEFAULT '',
	signature_ed25519 TEXT NOT NULL,
	public_key_ed25519 TEXT NOT NULL,
	released_at TEXT NOT NULL,
	PRIMARY KEY (plugin_id, version),
	FOREIGN KEY (plugin_id) REFERENCES plugins(plugin_id)
);

CREATE TABLE IF NOT EXISTS console_modules (
    plugin_id TEXT NOT NULL,
    version TEXT NOT NULL,
    title TEXT NOT NULL,
    icon TEXT NOT NULL,
    digest TEXT NOT NULL,
    document TEXT NOT NULL,
    PRIMARY KEY(plugin_id,version),
    FOREIGN KEY(plugin_id,version) REFERENCES plugin_releases(plugin_id,version) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS plugin_policies (
	plugin_id TEXT NOT NULL,
	platform TEXT NOT NULL,
	enabled INTEGER NOT NULL DEFAULT 1,
	pinned_version TEXT NOT NULL DEFAULT '',
	channel TEXT NOT NULL DEFAULT 'stable',
	updated_at TEXT NOT NULL,
	PRIMARY KEY (plugin_id, platform),
	FOREIGN KEY (plugin_id) REFERENCES plugins(plugin_id)
);

CREATE TABLE IF NOT EXISTS plugin_device_policies (
	plugin_id TEXT NOT NULL,
	device_id TEXT NOT NULL,
	enabled INTEGER NOT NULL DEFAULT 1,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (plugin_id, device_id),
	FOREIGN KEY (plugin_id) REFERENCES plugins(plugin_id)
);

CREATE TABLE IF NOT EXISTS users (
	id TEXT PRIMARY KEY,
	username TEXT NOT NULL UNIQUE,
	password_hash TEXT NOT NULL,
	role TEXT NOT NULL DEFAULT 'admin',
	created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
	token_hash TEXT PRIMARY KEY,
	user_id TEXT NOT NULL,
	expires_at TEXT NOT NULL,
	created_at TEXT NOT NULL,
	FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS system_settings (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
`

func Open(dbPath string) (*sql.DB, error) {
	if dbPath != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
			return nil, fmt.Errorf("create db directory: %w", err)
		}
	}

	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}

	// SQLite works best with a single writer connection pool in WAL mode.
	db.SetMaxOpenConns(1)

	pragmas := []string{
		"PRAGMA journal_mode = WAL;",
		"PRAGMA busy_timeout = 5000;",
		"PRAGMA foreign_keys = ON;",
		"PRAGMA synchronous = NORMAL;",
	}
	for _, pragma := range pragmas {
		if _, err := db.Exec(pragma); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("apply pragma %q: %w", pragma, err)
		}
	}

	if _, err := db.Exec(schemaSQL); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("migrate schema: %w", err)
	}

	// Safe incremental migration for existing databases created before global_enabled was added.
	_, _ = db.Exec(`ALTER TABLE plugins ADD COLUMN global_enabled INTEGER NOT NULL DEFAULT 1;`)

	return db, nil
}
