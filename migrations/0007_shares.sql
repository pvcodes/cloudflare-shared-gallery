-- Migration 0007: public share links for media.
-- A share is an unguessable token that grants read-only access to one image
-- without a session. Shares can expire; expired shares are never served.
-- Shares are soft-revoked by deleting the row (no hard delete of media).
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
