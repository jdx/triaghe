/**
 * D1 access. Two writers share the `threads` table and must not step on each
 * other: ingest owns what GitHub says, the API owns `done_at` and `read_at`.
 * So ingest never updates those two columns on an existing row.
 */

/** Columns ingest may overwrite when it saves facts about a thread. */
const FACT_COLUMNS = [
  'repo', 'kind', 'number', 'title', 'url', 'state', 'draft', 'author', 'author_kind', 'created_at',
  'human_at', 'human_login', 'human_what', 'human_excerpt', 'human_url', 'owner_at', 'event_at', 'mention',
  'ci_state', 'ci_sha', 'ci_failed_at', 'merge_state', 'review_decision', 'ready',
  'attention_at', 'attention_why', 'refreshed_at', 'swept_at', 'fails', 'gone',
];

/** Set once, when the row is first inserted. */
const INSERT_ONLY = ['id', 'notif_id', 'notif_reason', 'notif_updated_at', 'done_at', 'read_at'];

export const INBOX = `attention_at IS NOT NULL AND (done_at IS NULL OR attention_at > done_at)`;
export const UNREAD = `(read_at IS NULL OR attention_at > read_at)`;
export const ENRICHABLE = `kind IN ('issue', 'pr', 'discussion')`;

export async function getMeta(db, keys) {
  const out = {};
  const { results } = await db
    .prepare(`SELECT key, value FROM meta WHERE key IN (${keys.map(() => '?').join(',')})`)
    .bind(...keys)
    .all();
  for (const r of results) out[r.key] = r.value;
  return out;
}

export async function setMeta(db, values) {
  const stmts = Object.entries(values).map(([k, v]) =>
    db
      .prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .bind(k, String(v ?? '')),
  );
  if (stmts.length) await db.batch(stmts);
}

export async function rowsById(db, ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const { results } = await db
      .prepare(`SELECT * FROM threads WHERE id IN (${chunk.map(() => '?').join(',')})`)
      .bind(...chunk)
      .all();
    for (const r of results) out.set(r.id, r);
  }
  return out;
}

/**
 * Save what ingest learned about a thread.
 *
 * `clearRefresh` is the `notif_updated_at` the caller was working from: the
 * pending flag is only cleared if no newer notification arrived meanwhile.
 * `queueRefresh` sets the flag instead.
 */
export function saveFacts(db, row, { clearRefresh, queueRefresh = false } = {}) {
  const cols = [...INSERT_ONLY, ...FACT_COLUMNS, 'needs_refresh'];
  const sets = FACT_COLUMNS.map((c) => `${c} = excluded.${c}`);
  const binds = cols.map((c) => (c === 'needs_refresh' ? (queueRefresh ? 1 : 0) : row[c] ?? null));
  if (queueRefresh) {
    sets.push(`needs_refresh = 1`);
  } else if (clearRefresh !== undefined) {
    sets.push(`needs_refresh = CASE WHEN threads.notif_updated_at IS ? THEN 0 ELSE threads.needs_refresh END`);
    binds.push(clearRefresh ?? null);
  }
  return db
    .prepare(
      `INSERT INTO threads (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})
       ON CONFLICT(id) DO UPDATE SET ${sets.join(', ')}`,
    )
    .bind(...binds);
}

/**
 * Record a notification against its thread.
 *
 * A thread we can look up is queued for a refresh when the notification is
 * newer than the one we had. One we cannot look up carries its own attention.
 */
export function saveNotification(db, n) {
  return db
    .prepare(
      `INSERT INTO threads
         (id, repo, kind, number, title, url, notif_id, notif_reason, notif_updated_at,
          attention_at, attention_why, done_at, read_at, needs_refresh)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         notif_id = excluded.notif_id,
         notif_reason = excluded.notif_reason,
         title = CASE WHEN threads.refreshed_at IS NULL THEN excluded.title ELSE threads.title END,
         needs_refresh = CASE
           WHEN excluded.needs_refresh = 1 AND excluded.notif_updated_at > COALESCE(threads.notif_updated_at, '') THEN 1
           ELSE threads.needs_refresh END,
         attention_at = CASE WHEN threads.kind IN ('release', 'other') THEN excluded.attention_at ELSE threads.attention_at END,
         attention_why = CASE WHEN threads.kind IN ('release', 'other') THEN excluded.attention_why ELSE threads.attention_why END,
         notif_updated_at = MAX(excluded.notif_updated_at, COALESCE(threads.notif_updated_at, ''))`,
    )
    .bind(
      n.id, n.repo, n.kind, n.number, n.title, n.url, n.notif_id, n.notif_reason, n.notif_updated_at,
      n.attention_at, n.attention_why, n.done_at, n.read_at, n.needs_refresh,
    );
}

export async function runBatch(db, stmts, size = 40) {
  for (let i = 0; i < stmts.length; i += size) await db.batch(stmts.slice(i, i + size));
}
