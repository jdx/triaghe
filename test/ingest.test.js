import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleApi } from '../src/api.js';
import { run as runFromEnv, tick } from '../src/ingest.js';
import { cfg, comment, createDb, discussion, fakeGitHub, issue, notification, pr } from './helpers.js';

const at = (h, m = 0) => new Date(`2026-12-10T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`);
const T = (h, m = 0) => at(h, m).toISOString().replace('.000Z', 'Z');

function setup() {
  const db = createDb();
  const gh = fakeGitHub();
  const env = { DB: db, TRIAGHE_OWNER: 'jdx', TRIAGHE_BOTS: 'jdxbot', GITHUB_TOKEN: 't', OWNER_EMAIL: 'me@example.com' };
  const run = (when) => tick(env, cfg, gh, when);
  const put = (node) => gh.nodes.set(`${node.repository.nameWithOwner}#${node.number}`, node);
  return { db, gh, env, run, put };
}

const waited = [];
const ctx = { waitUntil: (p) => waited.push(p) };
function api(env, method, path, body, { email = 'me@example.com', headers = {} } = {}) {
  const request = new Request(`https://inbox.example${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-triaghe': '1', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return handleApi(request, env, ctx, { email, name: null });
}

test('the first run imports unread as the inbox and files what was already read as Done', async () => {
  const { db, gh, run, put } = setup();
  put(issue('jdx/mise', 1, 'alice', T(8)));
  put(issue('jdx/mise', 2, 'bob', T(8)));
  gh.feed.push(notification(101, 'jdx/mise', 'Issue', 1, T(8)), notification(102, 'jdx/mise', 'Issue', 2, T(8), { unread: false }));
  const report = await run(at(9));
  assert.deepEqual(report.errors, []);
  assert.deepEqual(db.inbox(), ['jdx/mise#1']);
  assert.equal(db.get('jdx/mise#2').done_at, T(9));
  assert.equal(db.get('jdx/mise#1').human_login, 'alice');
});

test('after the import, a thread read on GitHub is still in the inbox', async () => {
  const { db, gh, run, put } = setup();
  await run(at(9));
  put(issue('jdx/mise', 3, 'alice', T(10)));
  gh.feed.push(notification(103, 'jdx/mise', 'Issue', 3, T(10), { unread: false }));
  await run(at(10, 1));
  assert.deepEqual(db.inbox(), ['jdx/mise#3']);
});

test('a Done thread comes back for a person and not for a bot', async () => {
  const { db, gh, env, run, put } = setup();
  const node = discussion('jdx/mise', 4, 'alice', T(8));
  put(node);
  gh.feed.push(notification(104, 'jdx/mise', 'Discussion', 4, T(8)));
  await run(at(9));
  const res = await api(env, 'POST', '/api/done', { items: [{ id: 'jdx/mise#4', at: T(8) }] });
  assert.equal(res.status, 200);
  assert.deepEqual(db.inbox(), []);

  node.comments.nodes.push({ ...comment('github-actions[bot]', T(10)), replies: { nodes: [] } });
  gh.feed[0] = notification(104, 'jdx/mise', 'Discussion', 4, T(10));
  await run(at(10, 1));
  assert.deepEqual(db.inbox(), []);

  node.comments.nodes.push({ ...comment('alice', T(11), 'thanks, one more thing'), replies: { nodes: [] } });
  gh.feed[0] = notification(104, 'jdx/mise', 'Discussion', 4, T(11));
  await run(at(11, 1));
  assert.deepEqual(db.inbox(), ['jdx/mise#4']);
  assert.equal(db.get('jdx/mise#4').human_excerpt, 'thanks, one more thing');
});

test('Done covers what the board showed, not what arrived since', async () => {
  const { db, gh, env, run, put } = setup();
  const node = issue('jdx/mise', 5, 'alice', T(8));
  put(node);
  gh.feed.push(notification(105, 'jdx/mise', 'Issue', 5, T(8)));
  await run(at(9));
  // Alice comments at 09:30. The owner, still looking at the 08:00 state,
  // presses Done at 09:31, before the next poll has seen her comment.
  node.timelineItems.nodes.push(comment('alice', T(9, 30), 'wait'));
  gh.feed[0] = notification(105, 'jdx/mise', 'Issue', 5, T(9, 30));
  await api(env, 'POST', '/api/done', { items: [{ id: 'jdx/mise#5', at: T(8) }] });
  await run(at(9, 32));
  assert.deepEqual(db.inbox(), ['jdx/mise#5']);
});

test('the sweep finds PRs no notification mentioned, and tracks them to merge', async () => {
  const { db, gh, env, run, put } = setup();
  const node = pr('jdx/mise', 6, 'renovate[bot]', T(8));
  put(node);
  gh.open = [node];
  await run(at(9));
  assert.equal(db.get('jdx/mise#6').ready, 1);
  assert.deepEqual(db.inbox(), []);
  const body = await (await api(env, 'GET', '/api/threads?view=ready')).json();
  assert.deepEqual(body.threads.map((t) => t.id), ['jdx/mise#6']);
  assert.equal(body.counts.ready, 1);

  // Merged: it drops out of the open search.
  gh.open = [];
  gh.nodes.set('jdx/mise#6', { ...node, state: 'MERGED' });
  await run(at(9, 6));
  assert.equal(db.get('jdx/mise#6').state, 'merged');
  assert.equal(db.get('jdx/mise#6').ready, 0);
});

test("CI failing on the owner's PR reaches the inbox with no notification at all", async () => {
  const { db, gh, run, put } = setup();
  const node = pr('jdx/mise', 7, 'jdx', T(8));
  put(node);
  gh.open = [node];
  await run(at(9));
  assert.deepEqual(db.inbox(), []);
  node.commits = { nodes: [{ commit: { oid: 'sha2', statusCheckRollup: { state: 'FAILURE' } } }] };
  await run(at(9, 6));
  assert.deepEqual(db.inbox(), ['jdx/mise#7']);
  assert.equal(db.get('jdx/mise#7').attention_why, 'ci_failed');
});

test('one unreadable thread is counted, then surfaced, without blocking the rest', async () => {
  const { db, gh, run, put } = setup();
  put(issue('jdx/mise', 8, 'jdxbot', T(8)));
  put(issue('jdx/mise', 9, 'alice', T(8)));
  gh.broken.add('jdx/mise#8');
  gh.feed.push(notification(108, 'jdx/mise', 'Issue', 8, T(8)), notification(109, 'jdx/mise', 'Issue', 9, T(8)));
  let report = await run(at(9));
  assert.deepEqual(db.inbox(), ['jdx/mise#9']);
  assert.match(report.errors.join(), /refresh jdx\/mise#8/);
  for (let m = 1; m <= 4; m++) await run(at(9, m));
  assert.equal(db.get('jdx/mise#8').fails, 5);
  assert.deepEqual(db.inbox(), ['jdx/mise#8', 'jdx/mise#9']);
  assert.equal(db.get('jdx/mise#8').attention_why, 'activity');
});

test('a GitHub outage counts against nobody and is retried', async () => {
  const { db, gh, run, put } = setup();
  put(issue('jdx/mise', 10, 'alice', T(8)));
  gh.feed.push(notification(110, 'jdx/mise', 'Issue', 10, T(8)));
  gh.down = true;
  const report = await run(at(9));
  assert.match(report.errors.join(), /github is down/);
  assert.equal(db.get('jdx/mise#10').fails, 0);
  gh.down = false;
  await run(at(9, 1));
  assert.deepEqual(db.inbox(), ['jdx/mise#10']);
});

test('the API refuses cross-site and read-only writes, and mirrors Done when asked to', async () => {
  const { db, gh, env, run, put } = setup();
  put(issue('jdx/mise', 11, 'alice', T(8)));
  gh.feed.push(notification(111, 'jdx/mise', 'Issue', 11, T(8)));
  await run(at(9));
  const item = { items: [{ id: 'jdx/mise#11', at: T(8) }] };
  assert.equal((await api(env, 'POST', '/api/done', item, { headers: { 'x-triaghe': '' } })).status, 403);
  assert.equal((await api(env, 'POST', '/api/done', item, { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await api(env, 'POST', '/api/done', item, { email: 'other@example.com' })).status, 403);
  assert.equal((await api(env, 'POST', '/api/done', item, { email: null })).status, 403);
  assert.deepEqual(db.inbox(), ['jdx/mise#11']);

  const view = await (await api(env, 'GET', '/api/threads', null, { email: null })).json();
  assert.equal(view.can_write, false);
  assert.equal(view.threads[0].who, 'alice');
  assert.equal(view.threads[0].unread, true);

  assert.equal((await api(env, 'POST', '/api/read', item)).status, 200);
  assert.equal((await (await api(env, 'GET', '/api/threads')).json()).counts.unread, 0);
  assert.equal((await api(env, 'POST', '/api/done', item)).status, 200);
  assert.deepEqual(db.inbox(), []);
  assert.equal((await api(env, 'POST', '/api/undone', item)).status, 200);
  assert.deepEqual(db.inbox(), ['jdx/mise#11']);
});

test('passes do not overlap, and a dead pass does not block forever', async () => {
  const { db, gh, env, run, put } = setup();
  put(issue('jdx/mise', 12, 'alice', T(8)));
  gh.feed.push(notification(112, 'jdx/mise', 'Issue', 12, T(8)));
  let release;
  const original = gh.notifications;
  gh.notifications = async (opts) => {
    await new Promise((resolve) => (release = resolve));
    return original(opts);
  };
  const first = run(at(9));
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = await run(at(9, 1));
  assert.equal(second.skipped, 'another pass is running');
  release();
  assert.equal((await first).polled, 1);
  assert.deepEqual(db.inbox(), ['jdx/mise#12']);

  // A pass that never finished: its lock expires.
  gh.notifications = original;
  await db.prepare(`UPDATE meta SET value = ? WHERE key = 'lock_until'`).bind(T(9, 30)).run();
  assert.equal((await run(at(9, 20))).skipped, 'another pass is running');
  assert.equal((await run(at(9, 31))).skipped, undefined);
});

test('a Worker with no owner says so on the board, and a manual sync fails loudly', async () => {
  const { env } = setup();
  delete env.TRIAGHE_OWNER;
  const report = await runFromEnv(env, at(9));
  assert.deepEqual(report.errors, ['TRIAGHE_OWNER is not set']);
  const res = await api(env, 'GET', '/api/threads');
  assert.equal(res.status, 200);
  const view = await res.json();
  assert.equal(view.sync.error, 'TRIAGHE_OWNER is not set');
  assert.equal(view.owner, null);
  // The failed start above recorded a pass time. Asking again, straight away
  // and at any wall-clock time, must not read that as "a pass just ran".
  for (const attempt of [1, 2]) {
    const sync = await api(env, 'POST', '/api/sync', {});
    assert.equal(sync.status, 503, `attempt ${attempt}`);
    const report = await sync.json();
    assert.deepEqual(report.errors, ['TRIAGHE_OWNER is not set']);
    assert.equal(report.skipped, undefined);
  }
});

test('a manual sync that runs answers 200 with its report, then cools down', async () => {
  const { env } = setup();
  const original = globalThis.fetch;
  // The API builds its own GitHub client, so stand in for the network.
  globalThis.fetch = async (url) =>
    String(url).includes('/notifications')
      ? new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
      : Response.json({ data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } });
  try {
    const sync = await api(env, 'POST', '/api/sync', {});
    assert.equal(sync.status, 200);
    const report = await sync.json();
    assert.deepEqual(report.errors, []);
    assert.equal(report.fatal, undefined);
    // That pass was stamped with the real clock, so a second request right
    // behind it is inside the cooldown whenever this test runs.
    const again = await api(env, 'POST', '/api/sync', {});
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { skipped: true });
  } finally {
    globalThis.fetch = original;
  }
});

test('a Worker with no token says so on the board', async () => {
  const { env } = setup();
  delete env.GITHUB_TOKEN;
  const report = await runFromEnv(env, at(9));
  assert.deepEqual(report.errors, ['GITHUB_TOKEN is not set']);
  const view = await (await api(env, 'GET', '/api/threads')).json();
  assert.equal(view.sync.error, 'GITHUB_TOKEN is not set');
  assert.equal(view.sync.tick_at, T(9));
});

test('Done works, and mirrors to GitHub, on a Worker that cannot ingest', async () => {
  const { db, gh, env, run, put } = setup();
  put(issue('jdx/mise', 13, 'alice', T(8)));
  gh.feed.push(notification(113, 'jdx/mise', 'Issue', 13, T(8)));
  await run(at(9));
  assert.deepEqual(db.inbox(), ['jdx/mise#13']);

  // The owner variable goes missing after the inbox was filled.
  delete env.TRIAGHE_OWNER;
  env.GITHUB_SYNC_DONE = 'true';
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push(`${init.method || 'GET'} ${new URL(url).pathname}`);
    return new Response(null, { status: 205 });
  };
  try {
    waited.length = 0;
    const res = await api(env, 'POST', '/api/done', { items: [{ id: 'jdx/mise#13', at: T(8) }] });
    assert.equal(res.status, 200);
    assert.deepEqual(db.inbox(), []);
    await Promise.all(waited);
    assert.deepEqual(calls, ['DELETE /notifications/threads/113']);
  } finally {
    globalThis.fetch = original;
  }
});

test('a failed mirror to GitHub does not fail the Done', async () => {
  const { db, gh, env, run, put } = setup();
  put(issue('jdx/mise', 14, 'alice', T(8)));
  gh.feed.push(notification(114, 'jdx/mise', 'Issue', 14, T(8)));
  await run(at(9));
  env.GITHUB_SYNC_DONE = 'true';
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('network down');
  };
  try {
    waited.length = 0;
    const res = await api(env, 'POST', '/api/done', { items: [{ id: 'jdx/mise#14', at: T(8) }] });
    assert.equal(res.status, 200);
    await Promise.all(waited);
    assert.deepEqual(db.inbox(), []);
  } finally {
    globalThis.fetch = original;
  }
});
