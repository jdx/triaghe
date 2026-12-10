/**
 * GitHub -> D1. No model runs here and nothing is written to GitHub.
 *
 * Two things say "this thread changed": the notifications feed, and a sweep of
 * open pull requests (CI finishing produces no notification). Both only queue
 * a thread. What the thread actually looks like always comes from one place,
 * `refresh`, which asks GitHub for it and runs the rules in `state.js`. So the
 * inputs can overlap, repeat or arrive out of order without consequence.
 */

import { config, iso } from './config.js';
import { ENRICHABLE, INBOX, getMeta, rowsById, runBatch, saveFacts, saveNotification, setMeta } from './db.js';
import { factsFromNode, threadRef } from './facts.js';
import { GitHub } from './github.js';
import { UNREADABLE_AFTER, absorb, absorbSweep, blankRow, derive, markGone, settle } from './state.js';

const REFRESH_BATCH = 10;
const REFRESH_PER_TICK = 60;
const STALE_PER_TICK = 10;
const STALE_AFTER_MS = 10 * 60_000;
const SWEEP_EVERY_MS = 5 * 60_000;
const OVERLAP_MS = 60_000;
const LOCK_MS = 5 * 60_000;

/** What a pass needs from `env`. Throws, naming what is missing, if it cannot start. */
export function prepare(env) {
  return { cfg: config(env), gh: new GitHub(env.GITHUB_TOKEN) };
}

/**
 * Run one pass from the Worker's `env`.
 *
 * A Worker that cannot even start a pass (no token, no owner) records why, so
 * the board says what is wrong instead of sitting on "waiting for the first
 * sync" while the reason scrolls past in a log nobody is reading.
 */
export async function run(env, nowDate = new Date()) {
  let cfg, gh;
  try {
    ({ cfg, gh } = prepare(env));
  } catch (err) {
    const now = iso(nowDate);
    const message = String(err?.message || err);
    await setMeta(env.DB, { last_tick_at: now, last_error: message });
    return { now, polled: 0, swept: 0, refreshed: 0, errors: [message], fatal: true };
  }
  return tick(env, cfg, gh, nowDate);
}

/**
 * One pass. Each step is independent: a failure in one is recorded and the
 * others still run, and anything left undone is picked up by the next pass.
 *
 * Passes do not overlap. The first import and the PR sweep can outlast the
 * minute between cron runs, and two passes reading the same queue would only
 * spend GitHub's rate limit twice. A pass that dies leaves a lock that expires.
 */
export async function tick(env, cfg, gh, nowDate = new Date()) {
  const db = env.DB;
  const now = iso(nowDate);
  const report = { now, polled: 0, swept: 0, refreshed: 0, errors: [] };

  const lock = await db
    .prepare(
      `INSERT INTO meta (key, value) VALUES ('lock_until', ?1)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE meta.value < ?2`,
    )
    .bind(iso(new Date(nowDate.getTime() + LOCK_MS)), now)
    .run();
  if (!lock.meta.changes) return { ...report, skipped: 'another pass is running' };

  const step = async (name, fn) => {
    try {
      await fn();
    } catch (err) {
      report.errors.push(`${name}: ${err?.message || err}`);
    }
  };

  await step('notifications', async () => {
    report.polled = await pollNotifications(db, gh, cfg, now, report);
  });
  await step('sweep', async () => {
    const { last_sweep_at } = await getMeta(db, ['last_sweep_at']);
    if (last_sweep_at && nowDate - Date.parse(last_sweep_at) < SWEEP_EVERY_MS) return;
    report.swept = await sweepOpenPullRequests(db, gh, cfg, now, report);
  });
  await step('refresh', async () => {
    const { results } = await db
      .prepare(`SELECT * FROM threads WHERE needs_refresh = 1 AND ${ENRICHABLE} ORDER BY notif_updated_at DESC LIMIT ?`)
      .bind(REFRESH_PER_TICK)
      .all();
    report.refreshed += await refresh(db, gh, cfg, now, results, report);
    if (results.length >= REFRESH_PER_TICK) return;
    // With the queue drained, keep what is in the inbox current: a thread the
    // owner answered or merged on GitHub produces no notification for them.
    const cutoff = iso(new Date(nowDate - STALE_AFTER_MS));
    const stale = await db
      .prepare(
        `SELECT * FROM threads
         WHERE ${INBOX} AND ${ENRICHABLE} AND gone = 0 AND needs_refresh = 0
           AND (refreshed_at IS NULL OR refreshed_at < ?)
         ORDER BY refreshed_at LIMIT ?`,
      )
      .bind(cutoff, STALE_PER_TICK)
      .all();
    report.refreshed += await refresh(db, gh, cfg, now, stale.results, report);
  });

  const meta = { last_tick_at: now, last_error: report.errors.join(' | '), lock_until: '' };
  if (!report.errors.length) meta.last_ok_at = now;
  await setMeta(db, meta);
  return report;
}

/**
 * Read the notifications feed and queue the threads it mentions.
 *
 * The first run is an import. GitHub's feed cannot say what the owner has
 * already marked Done, so the import takes "unread" as the inbox and files
 * everything already read as Done.
 */
export async function pollNotifications(db, gh, cfg, now, report = { errors: [] }) {
  const meta = await getMeta(db, ['imported_at', 'notif_since', 'notif_last_modified']);
  const importing = !meta.imported_at;
  const res = await gh.notifications(
    importing
      ? {}
      : {
          since: meta.notif_since ? iso(new Date(Date.parse(meta.notif_since) - OVERLAP_MS)) : undefined,
          ifModifiedSince: meta.notif_last_modified || undefined,
        },
  );
  if (res.notModified) return 0;
  if (res.truncated) report.errors.push('notifications: more updates than one poll can read; the oldest were skipped');

  let newest = meta.notif_since || '';
  const stmts = [];
  for (const n of res.items) {
    const ref = threadRef(n);
    const updated = iso(n.updated_at);
    if (updated > newest) newest = updated;
    const enrichable = ref.kind === 'issue' || ref.kind === 'pr' || ref.kind === 'discussion';
    const alreadyRead = importing && !n.unread;
    const row = {
      ...blankRow(ref),
      title: n.subject?.title || '',
      notif_id: String(n.id),
      notif_reason: n.reason || null,
      notif_updated_at: updated,
      done_at: alreadyRead ? now : null,
      read_at: alreadyRead ? now : null,
      needs_refresh: enrichable && !alreadyRead ? 1 : 0,
    };
    Object.assign(row, enrichable ? {} : derive(row, cfg));
    stmts.push(saveNotification(db, row));
  }
  await runBatch(db, stmts);
  await setMeta(db, {
    notif_since: newest || now,
    notif_last_modified: res.lastModified || '',
    ...(importing ? { imported_at: now } : {}),
  });
  return res.items.length;
}

/**
 * Ask GitHub what these threads look like now and re-run the rules.
 *
 * A failed batch is retried one thread at a time. If GitHub is otherwise
 * answering, the threads that still fail are the problem: each failure is
 * counted, and after five a thread stops being retried and is surfaced as
 * "activity" rather than silently dropped. If GitHub is not answering at all,
 * nothing is counted and the rest waits for the next pass.
 */
export async function refresh(db, gh, cfg, now, rows, report = { errors: [] }) {
  let done = 0;
  for (let i = 0; i < rows.length; i += REFRESH_BATCH) {
    const batch = rows.slice(i, i + REFRESH_BATCH);
    let nodes;
    try {
      nodes = await gh.threads(batch);
    } catch (err) {
      nodes = new Map();
      const failures = [];
      for (const row of batch) {
        try {
          for (const [id, node] of await gh.threads([row])) nodes.set(id, node);
        } catch (single) {
          failures.push(`refresh ${row.id}: ${single?.message || single}`);
        }
      }
      if (!nodes.size && !(await gh.alive())) throw err;
      report.errors.push(...failures);
    }
    const stmts = [];
    for (const row of batch) {
      if (!nodes.has(row.id)) {
        const fails = (row.fails || 0) + 1;
        const gaveUp = fails >= UNREADABLE_AFTER;
        const failed = { ...row, fails, needs_refresh: gaveUp ? 0 : row.needs_refresh, refreshed_at: gaveUp ? now : row.refreshed_at };
        stmts.push(saveFacts(db, settle(failed, cfg), gaveUp ? { clearRefresh: row.notif_updated_at } : {}));
        continue;
      }
      const node = nodes.get(row.id);
      const next = node ? absorb(row, factsFromNode(node), cfg, now) : markGone(row, now);
      stmts.push(saveFacts(db, settle({ ...next, needs_refresh: 0 }, cfg), { clearRefresh: row.notif_updated_at }));
      done++;
    }
    await runBatch(db, stmts);
  }
  return done;
}

/**
 * Update CI and merge state for every open pull request in scope, and queue a
 * full refresh for any that changed since we last looked at its conversation.
 */
export async function sweepOpenPullRequests(db, gh, cfg, now, report = { errors: [] }) {
  const { nodes, truncated } = await gh.openPullRequests(cfg.scope);
  const ids = nodes.map((n) => `${n.repository.nameWithOwner}#${n.number}`);
  const existing = await rowsById(db, ids);
  const stmts = [];
  nodes.forEach((node, i) => {
    const repo = node.repository.nameWithOwner;
    const prev =
      existing.get(ids[i]) || blankRow({ id: ids[i], repo, kind: 'pr', number: node.number, url: node.url, title: node.title });
    const next = settle(absorbSweep(prev, node, cfg, now), cfg);
    const changed = !prev.refreshed_at || iso(node.updatedAt) > prev.refreshed_at;
    stmts.push(saveFacts(db, next, { queueRefresh: changed }));
  });
  await runBatch(db, stmts);

  if (truncated) {
    report.errors.push('sweep: more open pull requests than one sweep can read');
  } else {
    // A PR we knew as open that this sweep did not return has been closed or
    // merged. Queue it so its state, and "ready to merge", catch up.
    await db
      .prepare(
        `UPDATE threads SET needs_refresh = 1
         WHERE kind = 'pr' AND state = 'open' AND gone = 0 AND swept_at IS NOT NULL AND swept_at < ?`,
      )
      .bind(now)
      .run();
  }
  await setMeta(db, { last_sweep_at: now });
  return nodes.length;
}

