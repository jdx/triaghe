/**
 * The rules. Pure functions over a thread row: no I/O, no clock of their own.
 *
 * A thread is in the inbox when something that deserves the owner's attention
 * happened after they last pressed Done:
 *
 *     attention_at IS NOT NULL AND (done_at IS NULL OR attention_at > done_at)
 *
 * Reading never clears anything, and neither does replying. Done is the only
 * way out, and a person speaking is the main way back in.
 *
 * `absorb` folds what GitHub says into the row. `derive` then answers "when did
 * this last deserve attention, and why".
 */

import { actorKind, isOwnRepo, mentionsOwner } from './config.js';
import { excerpt } from './facts.js';

/** Things a person does that amount to speaking. */
const SPEAKS = new Set(['opened', 'comment', 'reply', 'review', 'reopened', 'ready']);
/** Things that count only when aimed at the owner. */
const DIRECTED = new Set(['review_requested', 'assigned']);

const FAILING = new Set(['FAILURE', 'ERROR']);
/**
 * How far a notification may trail the newest event we can see before we
 * conclude that something happened which we did not see.
 */
const UNEXPLAINED_SLACK_MS = 120_000;
/** Failed lookups after which a thread is shown rather than retried. */
export const UNREADABLE_AFTER = 5;

/** A row for a thread nothing is known about yet. */
export function blankRow(ref) {
  return {
    id: ref.id,
    repo: ref.repo,
    kind: ref.kind,
    number: ref.number ?? null,
    title: ref.title || '',
    url: ref.url || null,
    state: null,
    draft: 0,
    author: null,
    author_kind: null,
    created_at: null,
    human_at: null,
    human_login: null,
    human_what: null,
    human_excerpt: null,
    human_url: null,
    owner_at: null,
    event_at: null,
    mention: 0,
    ci_state: null,
    ci_sha: null,
    ci_failed_at: null,
    merge_state: null,
    review_decision: null,
    ready: 0,
    notif_id: null,
    notif_reason: null,
    notif_updated_at: null,
    attention_at: null,
    attention_why: null,
    done_at: null,
    read_at: null,
    needs_refresh: 0,
    refreshed_at: null,
    swept_at: null,
    fails: 0,
    gone: 0,
  };
}

/**
 * Fold a full set of facts (see `facts.js`) into a row.
 *
 * What a person last said only ever moves forward: the event window is finite,
 * so a refresh that no longer reaches an old comment must not forget it.
 */
export function absorb(row, facts, cfg, now) {
  const next = { ...row };
  next.kind = facts.kind;
  next.repo = facts.repo;
  next.number = facts.number;
  next.title = facts.title;
  next.url = facts.url;
  next.state = facts.state;
  next.draft = facts.draft ? 1 : 0;
  next.author = facts.author;
  next.author_kind = actorKind(cfg, facts.author, facts.authorTypename);
  next.created_at = facts.createdAt;

  // Somebody else's draft: the author has said it is not ready. Only being
  // addressed directly gets through.
  const quietDraft = facts.kind === 'pr' && facts.draft && next.author_kind !== 'owner';

  let best = null;
  let mention = false;
  for (const e of facts.events) {
    if (!next.event_at || e.at > next.event_at) next.event_at = e.at;
    const who = actorKind(cfg, e.login, e.typename);
    if (who === 'owner') {
      if (!next.owner_at || e.at > next.owner_at) next.owner_at = e.at;
      continue;
    }
    if (who !== 'human') continue;
    const tagged = mentionsOwner(cfg, e.text);
    const directed = DIRECTED.has(e.what) && String(e.target || '').toLowerCase() === cfg.owner;
    const speaks = SPEAKS.has(e.what) && (!quietDraft || tagged);
    if (!directed && !speaks) continue;
    if (tagged && (!row.done_at || e.at > row.done_at)) mention = true;
    if (!best || e.at >= best.at) best = e;
  }

  if (best && (!next.human_at || best.at >= next.human_at)) {
    next.human_at = best.at;
    next.human_login = best.login;
    next.human_what = best.what;
    next.human_excerpt = excerpt(best.text);
    next.human_url = best.url || facts.url;
  }
  next.mention = mention ? 1 : 0;

  absorbChecks(next, row, facts, now);
  next.gone = 0;
  next.fails = 0;
  next.refreshed_at = now;
  return next;
}

/** Fold the light open-PR sweep (CI and merge state, no conversation) into a row. */
export function absorbSweep(row, node, cfg, now) {
  const next = { ...row };
  const commit = node.commits?.nodes?.[0]?.commit;
  next.title = node.title;
  next.url = node.url;
  next.state = 'open';
  next.draft = node.isDraft ? 1 : 0;
  next.author = node.author?.login || null;
  next.author_kind = actorKind(cfg, next.author, node.author?.__typename);
  next.created_at = next.created_at || node.createdAt;
  absorbChecks(next, row, {
    ci: commit ? { sha: commit.oid, state: commit.statusCheckRollup?.state || null } : null,
    mergeState: node.mergeStateStatus || null,
    reviewDecision: node.reviewDecision || null,
  }, now);
  next.gone = 0;
  next.swept_at = now;
  return next;
}

function absorbChecks(next, prev, facts, now) {
  if (facts.ci) {
    const failing = FAILING.has(facts.ci.state);
    // The failure is dated from when we first saw it on this commit, so a Done
    // holds until a different commit fails (or this one is re-run and fails).
    next.ci_failed_at = failing ? (prev.ci_sha === facts.ci.sha && prev.ci_failed_at) || now : null;
    next.ci_state = facts.ci.state;
    next.ci_sha = facts.ci.sha;
  }
  if (facts.mergeState !== undefined) next.merge_state = facts.mergeState;
  if (facts.reviewDecision !== undefined) next.review_decision = facts.reviewDecision;
}

/** GitHub no longer has the thread (deleted, transferred, or access lost). */
export function markGone(row, now) {
  return { ...row, gone: 1, fails: 0, refreshed_at: now };
}

/**
 * When did this thread last deserve attention, and why?
 *
 * @returns {{attention_at: string|null, attention_why: string|null, ready: 0|1}}
 */
export function derive(row, cfg) {
  const candidates = [];
  const own = isOwnRepo(cfg, row.repo);

  if (row.kind === 'release' || row.kind === 'other') {
    // Nothing to look up, so the notification is all there is. The owner's own
    // release cuts are the one case known to be noise.
    if (row.notif_updated_at && !(row.kind === 'release' && own)) {
      candidates.push({ at: row.notif_updated_at, why: 'notification' });
    }
  } else if (!row.gone) {
    if (row.human_at) candidates.push({ at: row.human_at, why: row.human_what || 'comment' });

    // The owner's own PR with red checks. Not a draft: failing while it is
    // still being worked on is the expected state, not news.
    if (row.kind === 'pr' && row.state === 'open' && !row.draft && row.author_kind === 'owner' && row.ci_failed_at) {
      candidates.push({ at: row.ci_failed_at, why: 'ci_failed' });
    }

    // GitHub notified about something newer than anything we can see: a reply
    // deep in a long discussion, new commits on a contributor's PR. Show it
    // rather than guess. On the owner's and bots' own threads the usual cause
    // is a push or CI, which is exactly what should stay quiet.
    if (row.notif_updated_at && !row.needs_refresh) {
      const unreadable = row.fails >= UNREADABLE_AFTER;
      const unexplained =
        row.event_at && Date.parse(row.notif_updated_at) - Date.parse(row.event_at) > UNEXPLAINED_SLACK_MS;
      const theirs = row.author_kind === 'human' && !row.draft;
      if (unreadable || (unexplained && (row.kind === 'discussion' || theirs))) {
        candidates.push({ at: row.notif_updated_at, why: 'activity' });
      }
    }
  }

  let top = null;
  for (const c of candidates) if (!top || c.at > top.at) top = c;

  const ready =
    row.kind === 'pr' &&
    row.state === 'open' &&
    !row.draft &&
    !row.gone &&
    own &&
    (row.merge_state === 'CLEAN' || row.merge_state === 'HAS_HOOKS') &&
    (row.ci_state === null || row.ci_state === 'SUCCESS') &&
    row.review_decision !== 'CHANGES_REQUESTED';

  return { attention_at: top ? top.at : null, attention_why: top ? top.why : null, ready: ready ? 1 : 0 };
}

/** `absorb`/`absorbSweep` followed by `derive`, as one row. */
export function settle(row, cfg) {
  return { ...row, ...derive(row, cfg) };
}

export function inInbox(row) {
  return !!row.attention_at && (!row.done_at || row.attention_at > row.done_at);
}

export function isUnread(row) {
  return inInbox(row) && (!row.read_at || row.attention_at > row.read_at);
}
