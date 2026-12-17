-- Migration 0006: content-addressable dedup for imported media.
-- Every import computes SHA-256 of the file before upload; if a row with the
-- same hash already exists, the upload is skipped instead of duplicating R2
-- objects and D1 rows.
ALTER TABLE images ADD COLUMN content_hash TEXT;
CREATE UNIQUE INDEX idx_images_content_hash ON images(content_hash) WHERE content_hash IS NOT NULL;
