-- GENERATED convenience copy of the schema. Canonical source: /migrations/*.sql
-- Regenerate by concatenating the migration files in order.

-- Migration 0001: initial schema for Shared Gallery (PRD section 5)

-- images: one row per uploaded original
CREATE TABLE images (
  id              TEXT PRIMARY KEY,
  r2_key          TEXT NOT NULL UNIQUE,      -- key of the original object in R2
  original_name   TEXT NOT NULL,
  content_type    TEXT NOT NULL,
  size_bytes      INTEGER NOT NULL,
  width           INTEGER,
  height          INTEGER,
  caption         TEXT,                      -- doubles as alt text
  uploaded_by     TEXT,                      -- self-declared display name, not an account
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

-- collections: virtual folders
CREATE TABLE collections (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  slug            TEXT NOT NULL UNIQUE,
  description     TEXT,
  cover_image_id  TEXT REFERENCES images(id) ON DELETE SET NULL,
  sort_order      INTEGER NOT NULL DEFAULT 0,
  created_by      TEXT,                      -- self-declared display name
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

-- image_collections: many to many. An image can live in zero, one, or many collections.
CREATE TABLE image_collections (
  image_id        TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE,
  collection_id   TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  added_by        TEXT,                      -- self-declared display name of who tagged it
  added_at        INTEGER NOT NULL,
  PRIMARY KEY (image_id, collection_id)
);

-- Video preview JPEGs live in R2; SQLite stores the cached object key.
CREATE TABLE video_thumbnails (
  image_id     TEXT PRIMARY KEY REFERENCES images(id) ON DELETE CASCADE,
  r2_key       TEXT NOT NULL UNIQUE,
  content_type TEXT NOT NULL DEFAULT 'image/jpeg',
  size_bytes   INTEGER NOT NULL,
  created_at   INTEGER NOT NULL
);

-- login_attempts: lightweight D1-backed throttle for the shared-password login
CREATE TABLE login_attempts (
  ip              TEXT NOT NULL,
  attempted_at    INTEGER NOT NULL
);

CREATE INDEX idx_ic_collection ON image_collections(collection_id);
CREATE INDEX idx_ic_image      ON image_collections(image_id);
CREATE INDEX idx_images_created ON images(created_at DESC);
CREATE INDEX idx_login_ip_time ON login_attempts(ip, attempted_at);

-- Migration 0002: indexed EXIF capture metadata.
-- Originals in R2 always keep their full metadata untouched; these columns
-- surface the capture time and camera in the API and details pane.
ALTER TABLE images ADD COLUMN taken_at INTEGER;
ALTER TABLE images ADD COLUMN camera TEXT;

-- Migration 0003: soft delete for images.
-- Deleting marks the row and keeps the R2 original; nothing is destroyed
-- until the lazy purge removes items deleted more than 30 days ago.
-- Junction rows are kept so restoring also restores collection memberships.
ALTER TABLE images ADD COLUMN deleted_at INTEGER;
ALTER TABLE images ADD COLUMN deleted_by TEXT;
CREATE INDEX idx_images_deleted ON images(deleted_at) WHERE deleted_at IS NOT NULL;

-- Migration 0005: optional web-playback rendition for large videos.
-- Originals stay in r2_key for download/archive; playback_r2_key points to a
-- smaller browser-friendly MP4 (e.g. 1080p H.264 faststart) when available.
ALTER TABLE images ADD COLUMN playback_r2_key TEXT;
CREATE UNIQUE INDEX idx_images_playback_r2_key ON images(playback_r2_key) WHERE playback_r2_key IS NOT NULL;

-- Migration 0006: content-addressable dedup for imported media.
-- Every import computes SHA-256 of the file before upload; if a row with the
-- same hash already exists, the upload is skipped instead of duplicating R2
-- objects and D1 rows.
ALTER TABLE images ADD COLUMN content_hash TEXT;
CREATE UNIQUE INDEX idx_images_content_hash ON images(content_hash) WHERE content_hash IS NOT NULL;

-- Migration 0007: public share links for media.
-- A share is an unguessable token that grants read-only access to one or more
-- images without a session. share_images is the source of truth for which
-- images a token unlocks; shares.image_id is kept as the cover/first image.
-- Shares can expire; expired shares are never served.
-- Shares are soft-revoked by deleting the shares row (cascade removes share_images).
CREATE TABLE shares (
  id           TEXT PRIMARY KEY,
  image_id     TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE,
  token        TEXT NOT NULL UNIQUE,
  expires_at   INTEGER,            -- epoch ms; null = never expires
  created_at   INTEGER NOT NULL,
  created_by   TEXT                -- attribution only, never authorization
);
CREATE INDEX idx_shares_token ON shares(token);
CREATE INDEX idx_shares_image_id ON shares(image_id);

-- Migration 0008: share multiple images under one token.
CREATE TABLE share_images (
  share_id   TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  image_id   TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE,
  added_at   INTEGER NOT NULL,
  PRIMARY KEY (share_id, image_id)
);
CREATE INDEX idx_share_images_share_id ON share_images(share_id);
CREATE INDEX idx_share_images_image_id ON share_images(image_id);

-- Migration 0009: share access logs.
-- Every visitor who opens a public share link must register a name before
-- the media is unlocked. We log visitor_name + ip_addr (mandatory) plus
-- optional user_agent and a free-form visitor_note, so the owner can see who
-- opened each link and when.
CREATE TABLE share_access_logs (
  id           TEXT PRIMARY KEY,
  share_id     TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  visitor_name TEXT NOT NULL,
  visitor_note TEXT,
  ip_addr      TEXT NOT NULL,
  user_agent   TEXT,
  accessed_at  INTEGER NOT NULL
);
CREATE INDEX idx_share_access_logs_share_id ON share_access_logs(share_id);
CREATE INDEX idx_share_access_logs_accessed_at ON share_access_logs(accessed_at);

