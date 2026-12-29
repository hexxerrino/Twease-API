-- Migration: images, one row per stored file
CREATE TABLE images (
  id         TEXT PRIMARY KEY NOT NULL,
  image_key  TEXT NOT NULL,            -- shared by all variants of one upload
  type       TEXT NOT NULL DEFAULT 'default',
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  r2_key     TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending'
             CHECK (status IN ('pending', 'ready')),
  sort_key   TEXT COLLATE BINARY,        -- default images define gallery order
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (image_key, type),            -- one of each type per upload
  UNIQUE (user_id, sort_key),
  CHECK ((type = 'default') = (sort_key IS NOT NULL))
);

CREATE INDEX idx_images_user_created ON images (user_id, created_at);
