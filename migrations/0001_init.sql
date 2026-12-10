-- One row per thread: an issue, pull request or discussion, or a notification
-- about something with no number (a release, a security advisory).
--
-- Timestamps are second-precision UTC strings ('2026-12-10T18:34:28Z'), so
-- comparing the strings compares the times.
CREATE TABLE threads (
  id               TEXT PRIMARY KEY,   -- 'owner/repo#123', or 'n:<notification id>'
  repo             TEXT NOT NULL,
  kind             TEXT NOT NULL,      -- issue | pr | discussion | release | other
  number           INTEGER,
  title            TEXT NOT NULL DEFAULT '',
  url              TEXT,
  state            TEXT,               -- open | closed | merged
  draft            INTEGER NOT NULL DEFAULT 0,
  author           TEXT,
  author_kind      TEXT,               -- owner | human | bot
  created_at       TEXT,

  -- The last thing a person other than the owner said.
  human_at         TEXT,
  human_login      TEXT,
  human_what       TEXT,
  human_excerpt    TEXT,
  human_url        TEXT,
  owner_at         TEXT,               -- the owner's own last comment or review
  event_at         TEXT,               -- newest event of any kind that we have seen
  mention          INTEGER NOT NULL DEFAULT 0,

  ci_state         TEXT,
  ci_sha           TEXT,
  ci_failed_at     TEXT,
  merge_state      TEXT,
  review_decision  TEXT,
  ready            INTEGER NOT NULL DEFAULT 0,

  -- GitHub's notification for this thread, when there is one.
  notif_id         TEXT,
  notif_reason     TEXT,
  notif_updated_at TEXT,

  -- Derived by src/state.js.
  attention_at     TEXT,
  attention_why    TEXT,

  -- The owner's own state. Only the API writes these.
  done_at          TEXT,
  read_at          TEXT,

  needs_refresh    INTEGER NOT NULL DEFAULT 0,
  refreshed_at     TEXT,
  swept_at         TEXT,
  fails            INTEGER NOT NULL DEFAULT 0,
  gone             INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX threads_attention ON threads (attention_at) WHERE attention_at IS NOT NULL;
CREATE INDEX threads_pending   ON threads (needs_refresh) WHERE needs_refresh = 1;
CREATE INDEX threads_ready     ON threads (ready) WHERE ready = 1;
CREATE INDEX threads_done      ON threads (done_at) WHERE done_at IS NOT NULL;

CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
