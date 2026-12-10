/**
 * JSON API. Reads for the board and for agents; the only writes are the
 * owner's own Done and read marks.
 */

import { canWrite } from './access.js';
import { iso, mirrorsDone } from './config.js';
import { INBOX, UNREAD, getMeta } from './db.js';
import { GitHub } from './github.js';
import { prepare, run } from './ingest.js';

const MAX_ITEMS = 500;
const SYNC_MIN_GAP_MS = 15_000;

const VIEWS = {
  inbox: `SELECT * FROM threads WHERE ${INBOX} ORDER BY attention_at ASC LIMIT 2000`,
  ready: `SELECT * FROM threads WHERE ready = 1 ORDER BY repo, number LIMIT 500`,
  done: `SELECT * FROM threads WHERE done_at IS NOT NULL AND attention_at IS NOT NULL AND NOT (${INBOX})
         ORDER BY done_at DESC LIMIT 200`,
  // Everything triaghe has seen, including what it kept out of the inbox. This
  // is how to check that staying quiet was right.
  all: `SELECT * FROM threads ORDER BY COALESCE(notif_updated_at, event_at, refreshed_at) DESC LIMIT 300`,
};

export async function handleApi(request, env, ctx, identity) {
  const url = new URL(request.url);
  const route = `${request.method} ${url.pathname}`;
  const now = iso(new Date());

  if (route === 'GET /api/threads') {
    const view = url.searchParams.get('view') || 'inbox';
    if (!VIEWS[view]) return json(400, { error: `unknown view: ${view}` });
    // Deliberately not `config(env)`: a Worker with no owner set cannot ingest,
    // and this is the request that has to tell the board so.
    const owner = String(env.TRIAGHE_OWNER || '').trim().toLowerCase() || null;
    const [rows, counts, meta] = await Promise.all([
      env.DB.prepare(VIEWS[view]).all(),
      env.DB.prepare(
        `SELECT
           (SELECT COUNT(*) FROM threads WHERE ${INBOX}) AS inbox,
           (SELECT COUNT(*) FROM threads WHERE ${INBOX} AND ${UNREAD}) AS unread,
           (SELECT COUNT(*) FROM threads WHERE ready = 1) AS ready,
           (SELECT COUNT(*) FROM threads WHERE needs_refresh = 1) AS pending`,
      ).first(),
      getMeta(env.DB, ['last_tick_at', 'last_ok_at', 'last_error', 'imported_at']),
    ]);
    return json(200, {
      view,
      owner,
      now,
      can_write: canWrite(identity, env),
      counts: { inbox: counts.inbox, unread: counts.unread, ready: counts.ready },
      sync: {
        tick_at: meta.last_tick_at || null,
        ok_at: meta.last_ok_at || null,
        error: meta.last_error || null,
        pending: counts.pending,
        imported: !!meta.imported_at,
      },
      threads: rows.results.map(present),
    });
  }

  if (request.method !== 'POST') return json(404, { error: 'not found' });

  // Cookies ride along on cross-site requests. A custom header does not, and a
  // browser will not let another origin set one without a preflight we refuse.
  if (request.headers.get('x-triaghe') !== '1') return json(403, { error: 'missing x-triaghe header' });
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) return json(403, { error: 'cross-origin request' });
  if (!canWrite(identity, env)) return json(403, { error: 'this identity is read-only' });

  if (route === 'POST /api/sync') {
    // A pass that cannot start is a failed request, every time it is asked for.
    // It is checked before the cooldown, which exists to spare GitHub's rate
    // limit: a failed start never reaches GitHub, and it records a pass time of
    // its own that the cooldown would otherwise mistake for a pass that ran.
    try {
      prepare(env);
    } catch {
      return json(503, await run(env));
    }
    const { last_tick_at } = await getMeta(env.DB, ['last_tick_at']);
    if (last_tick_at && Date.now() - Date.parse(last_tick_at) < SYNC_MIN_GAP_MS) return json(200, { skipped: true });
    // A pass that ran and hit errors along the way is not a failed request: its
    // report says what happened.
    const report = await run(env);
    return json(report.fatal ? 503 : 200, report);
  }

  const actions = {
    'POST /api/done': { done: true },
    'POST /api/undone': { done: false },
    'POST /api/read': { read: true },
    'POST /api/unread': { read: false },
  };
  const action = actions[route];
  if (!action) return json(404, { error: 'not found' });

  let items;
  try {
    items = (await request.json()).items;
  } catch {
    return json(400, { error: 'body must be JSON' });
  }
  if (!Array.isArray(items) || !items.length || items.length > MAX_ITEMS) {
    return json(400, { error: `items must be an array of 1 to ${MAX_ITEMS}` });
  }

  const stmts = [];
  for (const item of items) {
    if (!item || typeof item.id !== 'string') return json(400, { error: 'each item needs an id' });
    // "Done as of what I was looking at": the mark carries the attention time
    // the board showed, not the time of the click. Something that happened in
    // between, and had not reached the board yet, is newer and still surfaces.
    const at = clampTime(item.at, now);
    if ('done' in action) {
      stmts.push(
        action.done
          ? env.DB.prepare(`UPDATE threads SET done_at = ?1, read_at = MAX(COALESCE(read_at, ''), ?1) WHERE id = ?2`).bind(at, item.id)
          : env.DB.prepare(`UPDATE threads SET done_at = NULL WHERE id = ?`).bind(item.id),
      );
    } else {
      stmts.push(
        action.read
          ? env.DB.prepare(`UPDATE threads SET read_at = ?1 WHERE id = ?2`).bind(at, item.id)
          : env.DB.prepare(`UPDATE threads SET read_at = NULL WHERE id = ?`).bind(item.id),
      );
    }
  }
  for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));

  // The marks are committed. Nothing from here on may fail the request, or the
  // board would report "nothing was changed" about a change that was made.
  if (action.done && mirrorsDone(env)) ctx.waitUntil(mirrorDone(env, items.map((i) => i.id)).catch(() => {}));
  return json(200, { ok: true, count: items.length });
}

/** Mark the same threads Done in GitHub's own inbox. Best effort. */
async function mirrorDone(env, ids) {
  const gh = new GitHub(env.GITHUB_TOKEN);
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const { results } = await env.DB.prepare(
      `SELECT notif_id FROM threads WHERE notif_id IS NOT NULL AND id IN (${chunk.map(() => '?').join(',')})`,
    )
      .bind(...chunk)
      .all();
    for (let j = 0; j < results.length; j += 5) {
      await Promise.allSettled(results.slice(j, j + 5).map((r) => gh.markDone(r.notif_id)));
    }
  }
}

function clampTime(value, now) {
  const t = iso(value);
  return t && t <= now ? t : now;
}

function present(row) {
  const inbox = !!row.attention_at && (!row.done_at || row.attention_at > row.done_at);
  return {
    id: row.id,
    repo: row.repo,
    kind: row.kind,
    number: row.number,
    title: row.title,
    url: row.human_url && inbox ? row.human_url : row.url,
    thread_url: row.url,
    state: row.state,
    draft: !!row.draft,
    author: row.author,
    author_kind: row.author_kind,
    at: row.attention_at,
    why: row.attention_why,
    who: row.attention_why === 'ci_failed' || row.attention_why === 'notification' ? null : row.human_login,
    excerpt: row.attention_why === 'ci_failed' || row.attention_why === 'notification' ? null : row.human_excerpt,
    mention: !!row.mention,
    replied: !!(row.owner_at && row.attention_at && row.owner_at > row.attention_at),
    unread: inbox && (!row.read_at || row.attention_at > row.read_at),
    inbox,
    done_at: row.done_at,
    ci: row.ci_state,
    merge_state: row.merge_state,
    review: row.review_decision,
    ready: !!row.ready,
    reason: row.notif_reason,
    seen_at: row.notif_updated_at || row.event_at,
    gone: !!row.gone,
  };
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}
