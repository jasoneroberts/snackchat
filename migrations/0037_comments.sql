-- Comments on check-ins. Anyone who can see a check-in can comment on it.
-- Deleting the check-in or the person removes their comments with them.
--
-- "X commented on your check-in" pushes share the like switch
-- (users.like_alerts), so there's no new column on users.
CREATE TABLE comments (
  id          TEXT PRIMARY KEY,
  checkin_id  TEXT NOT NULL REFERENCES checkins(id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
-- A check-in's comments in the order they were written, and the count in the feed.
CREATE INDEX comments_by_checkin ON comments (checkin_id, created_at);
-- For "what has this person written" (their data export) and deleting accounts.
CREATE INDEX comments_by_user ON comments (user_id);

-- Let people report a comment. reports.target_type has had a CHECK list since
-- 0001, and SQLite can't change a CHECK in place, so the table is rebuilt
-- with 'comment' added: copy the rows across, swap the tables, put the
-- indexes back. Nothing else points at reports, so dropping the old one is safe.
CREATE TABLE reports_new (
  id           TEXT PRIMARY KEY,
  reporter_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type  TEXT NOT NULL CHECK (target_type IN ('snack', 'checkin', 'photo', 'user', 'comment')),
  target_id    TEXT NOT NULL,
  reason       TEXT NOT NULL,
  resolved     INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  note         TEXT,
  resolved_at  INTEGER,
  outcome      TEXT
);
INSERT INTO reports_new (id, reporter_id, target_type, target_id, reason, resolved, created_at, note, resolved_at, outcome)
  SELECT id, reporter_id, target_type, target_id, reason, resolved, created_at, note, resolved_at, outcome FROM reports;
DROP TABLE reports;
ALTER TABLE reports_new RENAME TO reports;
CREATE INDEX reports_open ON reports (resolved, created_at);
CREATE INDEX reports_target ON reports (target_type, target_id);
