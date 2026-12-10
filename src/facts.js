/**
 * GitHub's shapes -> the one shape the rules in `state.js` read.
 *
 * Nothing here decides anything. It flattens "what happened on this thread"
 * into a list of events, each with a time, an actor and what they did.
 */

import { iso } from './config.js';

const EXCERPT = 280;

/**
 * @typedef {{at: string, login: string|null, typename: string|null, what: string,
 *   text?: string, url?: string, target?: string|null}} Event
 * what: opened | comment | reply | review | review_requested | assigned |
 *       closed | reopened | merged | ready | answered | edited
 */

/** The thread a notification points at. */
export function threadRef(notification) {
  const repo = notification.repository?.full_name;
  const subject = notification.subject || {};
  const m = /\/repos\/[^/]+\/[^/]+\/(issues|pulls|discussions)\/(\d+)$/.exec(subject.url || '');
  const kinds = { issues: 'issue', pulls: 'pr', discussions: 'discussion' };
  if (repo && m) {
    const number = Number(m[2]);
    return {
      id: `${repo}#${number}`,
      repo,
      kind: kinds[m[1]],
      number,
      url: `https://github.com/${repo}/${m[1] === 'pulls' ? 'pull' : m[1]}/${number}`,
    };
  }
  // Releases, security advisories, CI runs: no number, and nothing to look up.
  const kind = subject.type === 'Release' ? 'release' : 'other';
  return {
    id: `n:${notification.id}`,
    repo: repo || '',
    kind,
    number: null,
    url: repo ? `https://github.com/${repo}${kind === 'release' ? '/releases' : ''}` : 'https://github.com/notifications',
  };
}

/** A GraphQL node from `github.js` -> facts. */
export function factsFromNode(node) {
  const repo = node.repository.nameWithOwner;
  const base = {
    id: `${repo}#${node.number}`,
    repo,
    number: node.number,
    title: node.title,
    url: node.url,
    author: node.author?.login || null,
    authorTypename: node.author?.__typename || null,
    createdAt: iso(node.createdAt),
    draft: false,
    ci: null,
    mergeState: null,
    reviewDecision: null,
  };
  const opened = {
    at: iso(node.createdAt),
    login: base.author,
    typename: base.authorTypename,
    what: 'opened',
    text: node.bodyText || '',
    url: node.url,
  };

  if (node.__typename === 'Discussion') {
    const events = [opened, ...quiet('edited', node.lastEditedAt), ...quiet('closed', node.closedAt), ...quiet('answered', node.answerChosenAt)];
    for (const c of node.comments?.nodes || []) {
      if (!c) continue;
      events.push(said('comment', c), ...quiet('edited', c.lastEditedAt));
      for (const r of c.replies?.nodes || []) if (r) events.push(said('reply', r), ...quiet('edited', r.lastEditedAt));
    }
    return { ...base, kind: 'discussion', state: node.closed ? 'closed' : 'open', answered: !!node.isAnswered, events: sort(events) };
  }

  const events = [opened, ...quiet('edited', node.lastEditedAt)];
  for (const t of node.timelineItems?.nodes || []) {
    if (!t) continue;
    switch (t.__typename) {
      case 'IssueComment':
        events.push(said('comment', t), ...quiet('edited', t.lastEditedAt));
        break;
      case 'RenamedTitleEvent':
        events.push(...quiet('edited', t.createdAt));
        break;
      case 'PullRequestReview':
        if (t.state === 'PENDING') break;
        events.push({
          at: iso(t.submittedAt || t.createdAt),
          login: t.author?.login || null,
          typename: t.author?.__typename || null,
          what: 'review',
          text: t.bodyText || t.comments?.nodes?.[0]?.bodyText || REVIEW_WORDS[t.state] || '',
          url: t.url,
        });
        break;
      case 'ReviewRequestedEvent':
        events.push(did('review_requested', t, t.requestedReviewer?.login || null));
        break;
      case 'AssignedEvent':
        events.push(did('assigned', t, t.assignee?.login || null));
        break;
      case 'ClosedEvent':
        events.push(did('closed', t));
        break;
      case 'ReopenedEvent':
        events.push(did('reopened', t));
        break;
      case 'MergedEvent':
        events.push(did('merged', t));
        break;
      case 'ReadyForReviewEvent':
        events.push(did('ready', t));
        break;
    }
  }

  if (node.__typename === 'PullRequest') {
    const commit = node.commits?.nodes?.[0]?.commit;
    return {
      ...base,
      kind: 'pr',
      state: node.state === 'MERGED' ? 'merged' : node.state === 'CLOSED' ? 'closed' : 'open',
      draft: !!node.isDraft,
      ci: commit ? { sha: commit.oid, state: commit.statusCheckRollup?.state || null } : null,
      mergeState: node.mergeStateStatus || null,
      reviewDecision: node.reviewDecision || null,
      events: sort(events),
    };
  }
  return { ...base, kind: 'issue', state: node.state === 'CLOSED' ? 'closed' : 'open', events: sort(events) };
}

const REVIEW_WORDS = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'requested changes',
  COMMENTED: 'left review comments',
  DISMISSED: 'review dismissed',
};

function said(what, n) {
  return {
    at: iso(n.createdAt),
    login: n.author?.login || null,
    typename: n.author?.__typename || null,
    what,
    text: n.bodyText || '',
    url: n.url,
  };
}

function did(what, n, target) {
  return {
    at: iso(n.createdAt),
    login: n.actor?.login || null,
    typename: n.actor?.__typename || null,
    what,
    target: target === undefined ? undefined : target,
  };
}

/**
 * Something that changed the thread without anybody speaking. It has no actor
 * on purpose: all the rules need from it is the time.
 */
function quiet(what, at) {
  return at ? [{ at: iso(at), login: null, typename: 'Bot', what }] : [];
}

function sort(events) {
  return events.filter((e) => e.at).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

/** One line of what somebody wrote, safe to store and cheap to send. */
export function excerpt(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > EXCERPT ? flat.slice(0, EXCERPT - 1) + '…' : flat;
}
