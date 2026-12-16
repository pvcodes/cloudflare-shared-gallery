-- Generated video preview frames live in R2; D1 stores their lookup metadata.
CREATE TABLE video_thumbnails (
  image_id     TEXT PRIMARY KEY REFERENCES images(id) ON DELETE CASCADE,
  r2_key       TEXT NOT NULL UNIQUE,
  content_type TEXT NOT NULL DEFAULT 'image/jpeg',
  size_bytes   INTEGER NOT NULL,
  created_at   INTEGER NOT NULL
);
