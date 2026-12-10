import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export const cfg = { owner: 'jdx', scope: 'user:jdx', bots: new Set(['jdxbot']), syncDone: false };

/** Enough of D1's API, over an in-memory SQLite, for ingest and the API to run. */
export function createDb() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(fs.readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
  const stmt = (sql, params) => ({
    bind: (...p) => stmt(sql, p),
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    first: async () => sqlite.prepare(sql).get(...params) ?? null,
    run: async () => ({ meta: { changes: sqlite.prepare(sql).run(...params).changes } }),
    exec: () => sqlite.prepare(sql).run(...params),
  });
  return {
    prepare: (sql) => stmt(sql, []),
    async batch(stmts) {
      sqlite.exec('BEGIN');
      try {
        const out = stmts.map((s) => s.exec());
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    get: (id) => sqlite.prepare('SELECT * FROM threads WHERE id = ?').get(id),
    inbox: () =>
      sqlite
        .prepare(
          `SELECT id FROM threads WHERE attention_at IS NOT NULL AND (done_at IS NULL OR attention_at > done_at) ORDER BY id`,
        )
        .all()
        .map((r) => r.id),
  };
}

const user = (login) => (login ? { __typename: login.endsWith('[bot]') ? 'Bot' : 'User', login } : null);

export const comment = (login, at, text = '') => ({
  __typename: 'IssueComment',
  author: user(login),
  createdAt: at,
  bodyText: text,
  url: `https://github.com/c/${at}`,
});

export function issue(repo, number, author, createdAt, timeline = [], extra = {}) {
  return {
    __typename: 'Issue',
    number,
    title: `issue ${number}`,
    url: `https://github.com/${repo}/issues/${number}`,
    state: 'OPEN',
    createdAt,
    repository: { nameWithOwner: repo },
    author: user(author),
    bodyText: 'body',
    timelineItems: { nodes: timeline },
    ...extra,
  };
}

export function pr(repo, number, author, createdAt, timeline = [], extra = {}) {
  return {
    __typename: 'PullRequest',
    number,
    title: `pr ${number}`,
    url: `https://github.com/${repo}/pull/${number}`,
    state: 'OPEN',
    isDraft: false,
    createdAt,
    updatedAt: createdAt,
    repository: { nameWithOwner: repo },
    author: user(author),
    bodyText: 'body',
    reviewDecision: null,
    mergeStateStatus: 'CLEAN',
    commits: { nodes: [{ commit: { oid: 'sha1', statusCheckRollup: { state: 'SUCCESS' } } }] },
    timelineItems: { nodes: timeline },
    ...extra,
  };
}

export function discussion(repo, number, author, createdAt, comments = [], extra = {}) {
  return {
    __typename: 'Discussion',
    number,
    title: `discussion ${number}`,
    url: `https://github.com/${repo}/discussions/${number}`,
    closed: false,
    isAnswered: false,
    createdAt,
    repository: { nameWithOwner: repo },
    author: user(author),
    bodyText: 'body',
    comments: { nodes: comments },
    ...extra,
  };
}

export function notification(id, repo, type, number, updatedAt, extra = {}) {
  const path = { Issue: 'issues', PullRequest: 'pulls', Discussion: 'discussions' }[type];
  return {
    id: String(id),
    unread: true,
    reason: 'subscribed',
    updated_at: updatedAt,
    subject: {
      title: `${type} ${number}`,
      type,
      url: path ? `https://api.github.com/repos/${repo}/${path}/${number}` : null,
    },
    repository: { full_name: repo },
    ...extra,
  };
}

/** A GitHub whose notifications, threads and open PRs are whatever the test put there. */
export function fakeGitHub() {
  const gh = {
    feed: [],
    nodes: new Map(),
    open: [],
    done: [],
    broken: new Set(),
    down: false,
    async notifications({ since } = {}) {
      const items = gh.feed.filter((n) => !since || n.updated_at >= since);
      return { notModified: false, lastModified: null, items, truncated: false };
    },
    async threads(refs) {
      if (gh.down) throw new Error('github is down');
      if (refs.some((r) => gh.broken.has(r.id))) throw new Error('bad thread');
      return new Map(refs.map((r) => [r.id, gh.nodes.get(r.id) || null]));
    },
    async alive() {
      return !gh.down;
    },
    async openPullRequests() {
      return { nodes: gh.open, truncated: false };
    },
    async markDone(id) {
      gh.done.push(id);
    },
  };
  return gh;
}
