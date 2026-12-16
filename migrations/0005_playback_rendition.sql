-- Migration 0005: optional web-playback rendition for large videos.
-- Originals stay in r2_key for download/archive; playback_r2_key points to a
-- smaller browser-friendly MP4 (e.g. 1080p H.264 faststart) when available.
ALTER TABLE images ADD COLUMN playback_r2_key TEXT;
CREATE UNIQUE INDEX idx_images_playback_r2_key ON images(playback_r2_key) WHERE playback_r2_key IS NOT NULL;
