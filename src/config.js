/**
 * Who the inbox belongs to, and which accounts are machinery.
 *
 * Everything here comes from the Worker `env`, so a deploy changes behaviour
 * through wrangler vars rather than through code.
 */

/**
 * Automation that posts under an ordinary user account. GitHub Apps are caught
 * structurally (GraphQL reports them as `Bot`, and their login ends in `[bot]`),
 * so this list is only for the ones GraphQL calls `User`.
 */
const KNOWN_BOT_USERS = [
  'renovate-bot',
  'dependabot',
  'github-actions',
  'codecov-commenter',
  'coderabbitai',
  'greptile-apps',
  'gemini-code-assist',
  'sourcery-ai',
  'pre-commit-ci',
  'allcontributors',
  'mergify',
];

function list(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function config(env) {
  const owner = String(env.TRIAGHE_OWNER || '').trim().toLowerCase();
  if (!owner) throw new Error('TRIAGHE_OWNER is not set');
  return {
    owner,
    /** Search qualifier that selects the repositories whose open PRs are swept. */
    scope: String(env.TRIAGHE_SCOPE || `user:${owner}`),
    bots: new Set([...KNOWN_BOT_USERS, ...list(env.TRIAGHE_BOTS)]),
  };
}

/**
 * Should a Done here also be marked Done in GitHub's own inbox?
 *
 * Asked on its own rather than through `config`: the owner pressing Done must
 * work on a Worker that is otherwise misconfigured for ingest.
 */
export function mirrorsDone(env) {
  return env.GITHUB_SYNC_DONE === 'true' && !!env.GITHUB_TOKEN;
}

/**
 * 'owner' | 'bot' | 'human'.
 *
 * A missing login is a deleted account. That was a person, and treating them as
 * one errs towards showing a thread rather than hiding it.
 */
export function actorKind(cfg, login, typename) {
  if (typename === 'Bot' || typename === 'Mannequin') return 'bot';
  if (!login) return 'human';
  const l = login.toLowerCase();
  if (l === cfg.owner) return 'owner';
  // Brackets are not allowed in a username, so `[bot]` can only be an App.
  if (l.endsWith('[bot]')) return 'bot';
  if (cfg.bots.has(l)) return 'bot';
  return 'human';
}

/** Is `repo` ("owner/name") one of the inbox owner's own repositories? */
export function isOwnRepo(cfg, repo) {
  return String(repo).toLowerCase().startsWith(cfg.owner + '/');
}

/**
 * Does `text` tag the owner? Strict on both sides: `ship@jdx.dev` is an email
 * address and `@jdxcode` is somebody else.
 */
export function mentionsOwner(cfg, text) {
  if (!text) return false;
  const re = new RegExp(`(^|[^\\w@/.-])@${escapeRe(cfg.owner)}(?![\\w-])`, 'i');
  return re.test(text);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Timestamps are stored as second-precision UTC so that strings compare as times. */
export function iso(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}
