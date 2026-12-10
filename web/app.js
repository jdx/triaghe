/**
 * The board. Everything a stranger wrote reaches the page through textContent,
 * never as markup.
 */

const VIEWS = [
  { id: 'inbox', name: 'Inbox', empty: 'Nothing needs you.' },
  { id: 'ready', name: 'Ready to merge', empty: 'No pull request is ready to merge.' },
  { id: 'done', name: 'Done', empty: 'Nothing marked Done yet.' },
  { id: 'all', name: 'Everything', empty: 'Nothing has been seen yet.' },
];
const POLL_MS = 30_000;
const CACHE_KEY = 'triaghe:v1';
const SVG = 'http://www.w3.org/2000/svg';

const state = {
  view: 'inbox',
  data: {}, // view -> last response
  selected: null,
  repo: null,
  q: '',
  oldestFirst: true,
  grouped: true,
  /** id -> attention time the owner marked Done. Hides the row until the server agrees or something newer arrives. */
  hidden: new Map(),
  undo: [],
  clockSkew: 0,
  /** Has the owner moved the cursor yet? Until then it follows the top of the list. */
  touched: false,
};

const $ = (id) => document.getElementById(id);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const child of children.flat()) if (child) node.append(child);
  return node;
}

function icon(name, cls) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', cls || '');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

// ---- storage ---------------------------------------------------------------

function remember() {
  try {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({ inbox: state.data.inbox, oldestFirst: state.oldestFirst, grouped: state.grouped }),
    );
  } catch {
    // Private windows and full disks: the board works without the cache.
  }
}

function recall() {
  try {
    const saved = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (!saved) return;
    if (saved.inbox) state.data.inbox = saved.inbox;
    if (typeof saved.oldestFirst === 'boolean') state.oldestFirst = saved.oldestFirst;
    if (typeof saved.grouped === 'boolean') state.grouped = saved.grouped;
  } catch {
    // A corrupt cache is the same as no cache.
  }
}

// ---- server ----------------------------------------------------------------

let loading = 0;

async function load(view = state.view) {
  const ticket = ++loading;
  let res;
  try {
    res = await fetch(`/api/threads?view=${encodeURIComponent(view)}`, { headers: { accept: 'application/json' } });
  } catch {
    return setSync('Offline', true);
  }
  // An expired Access session answers with a login page, not JSON.
  if (res.status === 401 || res.redirected || !(res.headers.get('content-type') || '').includes('json')) {
    return setSync('Signed out. Reload to sign in.', true);
  }
  if (!res.ok) return setSync(`Server error ${res.status}`, true);
  const body = await res.json();
  state.data[view] = body;
  state.clockSkew = Date.now() - Date.parse(body.now);
  // The first paint may have come from the cache, in yesterday's order.
  if (!state.touched) state.selected = null;
  // Once the server no longer lists a thread at the time we hid it, forget the hide.
  const live = new Map(body.threads.map((t) => [t.id, t.at]));
  if (view === 'inbox') {
    for (const [id, at] of state.hidden) if (live.get(id) !== at) state.hidden.delete(id);
    remember();
  }
  if (ticket === loading || view === state.view) render();
}

async function post(path, items) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-triaghe': '1' },
    body: JSON.stringify({ items }),
  });
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json();
}

// ---- derived ---------------------------------------------------------------

function current() {
  return state.data[state.view] || null;
}

function canWrite() {
  const data = current() || state.data.inbox;
  return !data || data.can_write !== false;
}

/** Rows of the current view after hides, the repo filter and the text filter. */
function rows({ ignoreRepo = false } = {}) {
  const data = current();
  if (!data) return [];
  const q = state.q.trim().toLowerCase();
  let list = data.threads.filter((t) => {
    if (state.view === 'inbox' && state.hidden.get(t.id) === t.at) return false;
    if (!ignoreRepo && state.repo && t.repo !== state.repo) return false;
    if (q && !`${t.title} ${t.repo} #${t.number || ''} ${t.who || ''} ${t.author || ''} ${t.excerpt || ''}`.toLowerCase().includes(q)) return false;
    return true;
  });
  if (state.view === 'inbox') {
    list = list.slice().sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
    if (!state.oldestFirst) list.reverse();
  }
  return list;
}

/** Rows in the order they are drawn: grouped by repository, groups in the order of their first row. */
function ordered() {
  const list = rows();
  if (!state.grouped) return [{ repo: null, items: list }];
  const groups = new Map();
  for (const t of list) {
    if (!groups.has(t.repo)) groups.set(t.repo, []);
    groups.get(t.repo).push(t);
  }
  return [...groups].map(([repo, items]) => ({ repo, items }));
}

function visibleIds() {
  return ordered().flatMap((g) => g.items.map((t) => t.id));
}

function find(id) {
  return current()?.threads.find((t) => t.id === id) || null;
}

// ---- render ----------------------------------------------------------------

function ago(at) {
  if (!at) return '';
  const s = Math.max(0, (Date.now() - state.clockSkew - Date.parse(at)) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d`;
  return new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

const WHY = {
  opened: 'opened',
  review: 'reviewed',
  review_requested: 'requested your review',
  assigned: 'assigned you',
  reopened: 'reopened',
  ready: 'marked it ready for review',
};

function subline(t) {
  const sub = el('span', { class: 'line sub' });
  if (state.view === 'ready') {
    sub.append(el('b', { text: t.author || 'unknown' }), ' · checks passing');
    if (t.review === 'APPROVED') sub.append(' · approved');
    return sub;
  }
  if (t.why === 'ci_failed') return el('span', { class: 'line sub', text: 'Checks failed on your pull request' });
  if (t.why === 'notification') return el('span', { class: 'line sub', text: (t.reason || 'notification').replace(/_/g, ' ') });
  if (t.why === 'activity' && !t.who) return el('span', { class: 'line sub', text: 'New activity' });
  if (t.who) {
    sub.append(el('b', { text: t.who }));
    const verb = WHY[t.why];
    if (verb) sub.append(` ${verb}`);
    if (t.excerpt && t.why !== 'review_requested' && t.why !== 'assigned') sub.append(` · ${t.excerpt}`);
    if (t.why === 'activity') sub.append(' · new activity since');
    return sub;
  }
  return el('span', { class: 'line sub', text: t.author ? `by ${t.author}` : '' });
}

function badges(t) {
  const out = [];
  if (t.mention) out.push(el('span', { class: 'badge mention', text: '@you' }));
  if (t.inbox && t.replied) out.push(el('span', { class: 'badge', text: 'you replied' }));
  if (t.why !== 'ci_failed' && t.kind === 'pr' && t.state === 'open' && (t.ci === 'FAILURE' || t.ci === 'ERROR')) {
    out.push(el('span', { class: 'badge bad', text: 'checks failing' }));
  }
  if (t.why === 'ci_failed') out.push(el('span', { class: 'badge bad', text: 'checks failed' }));
  if (t.ready && state.view !== 'ready') out.push(el('span', { class: 'badge good', text: 'ready' }));
  if (t.state === 'merged') out.push(el('span', { class: 'badge', text: 'merged' }));
  else if (t.state === 'closed') out.push(el('span', { class: 'badge', text: 'closed' }));
  else if (t.draft) out.push(el('span', { class: 'badge', text: 'draft' }));
  if (state.view === 'all' && !t.inbox) out.push(el('span', { class: 'badge', text: t.done_at && t.at ? 'done' : 'quiet' }));
  return out;
}

function row(t) {
  const stateClass = t.draft ? 'draft' : t.state || '';
  const title = el('span', { class: 'line' }, el('span', { class: 'title', text: t.title || '(untitled)' }));
  if (t.number) title.append(el('span', { class: 'num', text: ` #${t.number}` }));
  if (!state.grouped) title.append(el('span', { class: 'where', text: `  ${t.repo}` }));
  const when = state.view === 'done' ? t.done_at : t.at || t.seen_at;
  return el(
    'div',
    {
      class: `row${t.unread ? ' unread' : ''}${t.id === state.selected ? ' selected' : ''}`,
      'data-id': t.id,
      role: 'listitem',
      onclick: (e) => {
        if (e.target.closest('a, button')) return;
        select(t.id);
      },
    },
    el('span', { class: 'dot', title: t.unread ? 'Unread' : null }),
    icon(['issue', 'pr', 'discussion', 'release'].includes(t.kind) ? t.kind : 'other', `kind ${stateClass}`),
    el(
      'a',
      { class: 'main', href: t.url, target: '_blank', rel: 'noopener noreferrer', onclick: () => opened(t) },
      title,
      subline(t),
    ),
    el('span', { class: 'badges' }, badges(t)),
    el('time', { datetime: when, title: when ? new Date(when).toLocaleString() : null, text: ago(when) }),
    state.view === 'inbox' && canWrite()
      ? el('button', { class: 'done', type: 'button', title: 'Done (e)', 'aria-label': 'Done', onclick: () => done([t]) }, icon('check'))
      : el('span'),
  );
}

function render() {
  const data = current();
  const inboxData = state.data.inbox;
  const view = VIEWS.find((v) => v.id === state.view);

  // Sidebar: views.
  const inboxCount = inboxData ? inboxData.threads.filter((t) => state.hidden.get(t.id) !== t.at).length : null;
  const counts = { inbox: inboxCount, ready: (data || inboxData)?.counts.ready ?? null };
  $('views').replaceChildren(
    ...VIEWS.map((v) =>
      el('li', {},
        el('button', { type: 'button', 'aria-current': v.id === state.view ? 'true' : null, onclick: () => show(v.id) },
          el('span', { class: 'name', text: v.name }),
          counts[v.id] !== null && counts[v.id] !== undefined ? el('span', { class: 'count', text: String(counts[v.id]) }) : null,
        ),
      ),
    ),
  );

  // Sidebar: repositories in this view.
  const perRepo = new Map();
  for (const t of rows({ ignoreRepo: true })) perRepo.set(t.repo, (perRepo.get(t.repo) || 0) + 1);
  const repos = [...perRepo].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  $('repos-title').hidden = !repos.length;
  $('repos').replaceChildren(
    ...repos.map(([repo, n]) =>
      el('li', {},
        el('button', { type: 'button', 'aria-current': repo === state.repo ? 'true' : null, title: repo, onclick: () => { state.repo = state.repo === repo ? null : repo; render(); } },
          el('span', { class: 'name', text: repo }),
          el('span', { class: 'count', text: String(n) }),
        ),
      ),
    ),
  );

  // Header.
  const groups = ordered();
  const total = groups.reduce((n, g) => n + g.items.length, 0);
  $('heading').replaceChildren(view.name + (state.repo ? ` · ${state.repo}` : ''), el('span', { class: 'count', text: data ? String(total) : '' }));
  $('sort').textContent = state.oldestFirst ? 'Oldest first' : 'Newest first';
  $('sort').hidden = state.view !== 'inbox';
  $('group').textContent = state.grouped ? 'Grouped' : 'Flat';
  $('refresh').hidden = !canWrite();
  document.title = inboxCount ? `(${inboxCount}) triaghe` : 'triaghe';

  // List.
  const ids = groups.flatMap((g) => g.items.map((t) => t.id));
  if (!ids.includes(state.selected)) state.selected = ids[0] || null;
  const list = $('list');
  if (!data) {
    list.replaceChildren(el('p', { class: 'empty', text: 'Loading…' }));
  } else if (!total) {
    const importing = !data.sync.imported;
    list.replaceChildren(el('p', { class: 'empty', text: importing ? 'Importing from GitHub…' : state.q || state.repo ? 'No matches.' : view.empty }));
  } else {
    list.replaceChildren(
      ...groups.flatMap((g) => [
        g.repo
          ? el('div', { class: 'group-head' },
              el('span', { text: g.repo }),
              el('span', { class: 'count', text: String(g.items.length) }),
              state.view === 'inbox' && canWrite()
                ? el('button', { type: 'button', title: `Mark all ${g.items.length} in ${g.repo} Done`, onclick: () => done(g.items) }, 'Done all')
                : null,
            )
          : null,
        ...g.items.map(row),
      ]),
    );
  }
  renderSync();
}

function renderSync() {
  const data = current() || state.data.inbox;
  if (!data) return;
  const s = data.sync;
  if (s.error) return setSync(`Sync problem: ${s.error}`, true);
  if (!s.tick_at) return setSync('Waiting for the first sync', false);
  const parts = [`Synced ${ago(s.tick_at) === 'now' ? 'just now' : ago(s.tick_at) + ' ago'}`];
  if (s.pending) parts.push(`${s.pending} updating`);
  setSync(parts.join(' · '), false);
}

function setSync(text, bad) {
  const node = $('sync');
  node.textContent = text;
  node.title = text;
  node.classList.toggle('bad', !!bad);
}

// ---- actions ---------------------------------------------------------------

function select(id, scroll = false) {
  state.selected = id;
  state.touched = true;
  for (const node of document.querySelectorAll('.row')) node.classList.toggle('selected', node.dataset.id === id);
  if (scroll) document.querySelector('.row.selected')?.scrollIntoView({ block: 'nearest' });
}

function move(delta) {
  const ids = visibleIds();
  if (!ids.length) return;
  const i = ids.indexOf(state.selected);
  select(ids[Math.min(ids.length - 1, Math.max(0, (i < 0 ? 0 : i) + delta))], true);
}

function show(view) {
  state.view = view;
  state.repo = null;
  state.selected = null;
  render();
  window.scrollTo(0, 0);
  load(view);
}

let toastTimer;
function toast(text, action) {
  const node = $('toast');
  node.replaceChildren(el('span', { text }), action ? el('button', { type: 'button', onclick: action.run }, action.label) : null);
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (node.hidden = true), 6000);
}

function readOnly() {
  if (canWrite()) return false;
  toast('This session is read-only.');
  return true;
}

async function done(threads) {
  if (state.view !== 'inbox' || !threads.length || readOnly()) return;
  const items = threads.map((t) => ({ id: t.id, at: t.at }));
  // Keep the cursor where it was: on whatever follows the last thread removed.
  const ids = visibleIds();
  const gone = new Set(items.map((i) => i.id));
  const after = ids.slice(ids.indexOf(items[items.length - 1].id) + 1).find((id) => !gone.has(id));
  const before = ids.slice().reverse().find((id) => !gone.has(id));
  for (const i of items) state.hidden.set(i.id, i.at);
  if (gone.has(state.selected)) state.selected = after || before || null;
  state.undo.push(items);
  render();
  document.querySelector('.row.selected')?.scrollIntoView({ block: 'nearest' });
  toast(items.length === 1 ? 'Done' : `${items.length} marked Done`, { label: 'Undo', run: undo });
  try {
    await post('/api/done', items);
  } catch {
    for (const i of items) state.hidden.delete(i.id);
    state.undo = state.undo.filter((u) => u !== items);
    render();
    toast('Could not mark Done. Nothing was changed.');
  }
}

async function undo() {
  const items = state.undo.pop();
  if (!items) return toast('Nothing to undo.');
  try {
    await post('/api/undone', items);
  } catch {
    state.undo.push(items);
    return toast('Could not undo.');
  }
  for (const i of items) state.hidden.delete(i.id);
  state.selected = items[0].id;
  $('toast').hidden = true;
  await load('inbox');
  if (state.view !== 'inbox') show('inbox');
}

function setRead(t, read) {
  if (!t || !t.inbox || t.unread === !read || !canWrite()) return;
  t.unread = !read;
  render();
  post(read ? '/api/read' : '/api/unread', [{ id: t.id, at: t.at }]).catch(() => {
    t.unread = read;
    render();
  });
}

function opened(t) {
  select(t.id);
  setRead(t, true);
}

async function refresh() {
  if (readOnly()) return;
  setSync('Checking GitHub…', false);
  try {
    await fetch('/api/sync', { method: 'POST', headers: { 'content-type': 'application/json', 'x-triaghe': '1' }, body: '{}' });
  } catch {
    // The reload below reports the state either way.
  }
  load();
}

// ---- wiring ----------------------------------------------------------------

document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
  if (typing) {
    if (e.key === 'Escape') {
      e.target.value = '';
      state.q = '';
      e.target.blur();
      render();
    } else if (e.key === 'Enter') {
      e.target.blur();
    }
    return;
  }
  if ($('help').open) return;
  const selected = find(state.selected);
  const keys = {
    j: () => move(1),
    ArrowDown: () => move(1),
    k: () => move(-1),
    ArrowUp: () => move(-1),
    o: () => selected && (window.open(selected.url, '_blank', 'noopener,noreferrer'), opened(selected)),
    Enter: () => selected && (window.open(selected.url, '_blank', 'noopener,noreferrer'), opened(selected)),
    e: () => selected && done([selected]),
    u: () => undo(),
    I: () => setRead(selected, true),
    U: () => setRead(selected, false),
    s: () => { state.oldestFirst = !state.oldestFirst; remember(); render(); },
    g: () => { state.grouped = !state.grouped; remember(); render(); },
    r: () => refresh(),
    '/': () => $('filter').focus(),
    '?': () => $('help').showModal(),
    1: () => show('inbox'),
    2: () => show('ready'),
    3: () => show('done'),
    4: () => show('all'),
  };
  // A focused button or link keeps Enter for itself.
  if (e.key === 'Enter' && e.target.closest?.('a, button')) return;
  const run = keys[e.key];
  if (!run) return;
  e.preventDefault();
  run();
});

$('filter').addEventListener('input', (e) => {
  state.q = e.target.value;
  render();
});
$('sort').addEventListener('click', () => { state.oldestFirst = !state.oldestFirst; remember(); render(); });
$('group').addEventListener('click', () => { state.grouped = !state.grouped; remember(); render(); });
$('refresh').addEventListener('click', refresh);
$('help-open').addEventListener('click', () => $('help').showModal());

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) load();
});
setInterval(() => {
  if (!document.hidden) load();
}, POLL_MS);
setInterval(renderSync, 10_000);

recall();
render();
load();
