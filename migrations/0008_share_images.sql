-- Migration 0008: share multiple images under one token.
-- A share is an unguessable token that grants read-only access to one or more
-- images without a session. share_images is the source of truth for which
-- images a token unlocks; shares.image_id is kept as the cover/first image.
-- Shares can expire; expired shares are never served.
-- Shares are revoked by deleting the shares row (cascade removes share_images).
CREATE TABLE share_images (
  share_id   TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
  image_id   TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE,
  added_at   INTEGER NOT NULL,
  PRIMARY KEY (share_id, image_id)
);
CREATE INDEX idx_share_images_share_id ON share_images(share_id);
CREATE INDEX idx_share_images_image_id ON share_images(image_id);
