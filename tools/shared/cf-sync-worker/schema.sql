-- Cloudflare D1 (SQLite) schema for personal tools cloud sync and MyList reminders.
-- Note: worker.js also auto-runs these CREATE TABLE IF NOT EXISTS statements on cold start,
-- so Dashboard deployments work without manually running this SQL file.

-- Synced application state documents (e.g. mylist, mymind, aiwenji)
CREATE TABLE IF NOT EXISTS sync_docs (
    app_id     TEXT PRIMARY KEY,
    payload    TEXT NOT NULL,
    version    INTEGER NOT NULL DEFAULT 1,
    timezone   TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
);

-- Per-installation opt-ins. Revoked IDs remain with an empty sync_key.
CREATE TABLE IF NOT EXISTS mylist_push_clients (
    client_id  TEXT PRIMARY KEY,
    endpoint   TEXT UNIQUE,
    p256dh     TEXT NOT NULL DEFAULT '',
    auth       TEXT NOT NULL DEFAULT '',
    sync_key   TEXT NOT NULL DEFAULT '',
    enabled_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_mylist_push_sync_key ON mylist_push_clients(sync_key);

-- Per-installation scheduled reminder deduplication
CREATE TABLE IF NOT EXISTS reminder_logs (
    reminder_key TEXT PRIMARY KEY,
    app_id       TEXT NOT NULL,
    item_id      TEXT NOT NULL,
    sent_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reminder_logs_sent_at ON reminder_logs(sent_at);

-- mini-ob incremental sync tables (D1 + optional R2 bucket OB_IMAGES)
CREATE TABLE IF NOT EXISTS ob_meta (
    key   TEXT PRIMARY KEY,
    value INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ob_vaults (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    seq        INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_ob_vaults_seq ON ob_vaults(seq);

CREATE TABLE IF NOT EXISTS ob_notes (
    id           TEXT PRIMARY KEY,
    vault_id     TEXT NOT NULL,
    path         TEXT NOT NULL,
    content      TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    version      INTEGER NOT NULL DEFAULT 1,
    seq          INTEGER NOT NULL DEFAULT 0,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    deleted_at   INTEGER
);

CREATE INDEX IF NOT EXISTS idx_ob_notes_seq ON ob_notes(seq);
CREATE INDEX IF NOT EXISTS idx_ob_notes_vault ON ob_notes(vault_id);

-- Fallback content-addressed image storage when R2 bucket OB_IMAGES is not bound
CREATE TABLE IF NOT EXISTS ob_images (
    id         TEXT PRIMARY KEY,
    mime       TEXT NOT NULL,
    size       INTEGER NOT NULL,
    data       TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

-- Historical note snapshots archived on server-side updates/deletes
CREATE TABLE IF NOT EXISTS ob_note_revisions (
    id           TEXT PRIMARY KEY,
    note_id      TEXT NOT NULL,
    vault_id     TEXT NOT NULL,
    path         TEXT NOT NULL,
    content      TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    version      INTEGER NOT NULL DEFAULT 1,
    created_at   INTEGER NOT NULL,
    deleted_at   INTEGER
);

CREATE INDEX IF NOT EXISTS idx_ob_revisions_note ON ob_note_revisions(note_id, created_at DESC);
