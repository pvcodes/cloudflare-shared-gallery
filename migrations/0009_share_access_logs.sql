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
