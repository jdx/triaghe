/**
 * The only module that talks to GitHub.
 *
 * Reads: the notifications feed (REST) and thread details (GraphQL).
 * Writes: exactly one, `markDone`, and only when the owner presses Done.
 */

const API = 'https://api.github.com';

export class GitHub {
  /**
   * @param {string} token classic personal access token (`notifications`, plus
   *   `repo` if private repositories should be covered)
   * @param {typeof fetch} [fetchImpl]
   */
  constructor(token, fetchImpl) {
    if (!token) throw new Error('GITHUB_TOKEN is not set');
    this.token = token;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
  }

  async request(path, init = {}) {
    const url = path.startsWith('http') ? path : API + path;
    return this.fetch(url, {
      ...init,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${this.token}`,
        'user-agent': 'triaghe',
        'x-github-api-version': '2022-11-28',
        ...(init.headers || {}),
      },
    });
  }

  /**
   * Notifications updated since `since`, read ones included.
   *
   * GitHub returns Done threads here too, indistinguishable from read ones, so
   * this feed says "something happened on this thread" and nothing about what
   * the owner has cleared.
   *
   * @returns {Promise<{notModified: boolean, lastModified: string|null, items: any[], truncated: boolean}>}
   */
  async notifications({ since, ifModifiedSince, maxPages = 30 } = {}) {
    const items = [];
    let lastModified = null;
    for (let page = 1; page <= maxPages; page++) {
      const qs = new URLSearchParams({ all: 'true', per_page: '50', page: String(page) });
      if (since) qs.set('since', since);
      const headers = page === 1 && ifModifiedSince ? { 'if-modified-since': ifModifiedSince } : {};
      const res = await this.request(`/notifications?${qs}`, { headers });
      if (res.status === 304) return { notModified: true, lastModified: ifModifiedSince, items, truncated: false };
      if (!res.ok) throw new Error(`notifications: HTTP ${res.status} ${await snippet(res)}`);
      if (page === 1) lastModified = res.headers.get('last-modified');
      const batch = await res.json();
      items.push(...batch);
      if (batch.length < 50) return { notModified: false, lastModified, items, truncated: false };
    }
    return { notModified: false, lastModified, items, truncated: true };
  }

  /** Mark a notification thread Done in GitHub's own inbox. */
  async markDone(notificationThreadId) {
    const res = await this.request(`/notifications/threads/${encodeURIComponent(notificationThreadId)}`, {
      method: 'DELETE',
    });
    // 404: the thread has already left GitHub's list. Nothing to do.
    if (!res.ok && res.status !== 404) throw new Error(`markDone: HTTP ${res.status}`);
  }

  /**
   * @returns {Promise<{data: any, errors: any[]}>} A GraphQL response can carry
   *   both: one missing thread nulls its own alias and leaves the rest intact.
   */
  async graphql(query, variables = {}) {
    const res = await this.request('/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) throw new Error(`graphql: HTTP ${res.status} ${await snippet(res)}`);
    const body = await res.json();
    if (!body.data) throw new Error(`graphql: ${JSON.stringify(body.errors || body).slice(0, 300)}`);
    return { data: body.data, errors: body.errors || [] };
  }

  /** Is GitHub's GraphQL API answering at all? Tells an outage from one bad thread. */
  async alive() {
    try {
      await this.graphql('query Alive { viewer { login } }');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Fetch several threads in one request.
   *
   * @param {{id: string, repo: string, kind: string, number: number}[]} refs
   * @returns {Promise<Map<string, any|null>>} thread id -> GraphQL node, or null
   *   when GitHub no longer has it (deleted, transferred, access lost)
   */
  async threads(refs) {
    const out = new Map();
    if (!refs.length) return out;
    const parts = refs.map((ref, i) => {
      const [owner, name] = ref.repo.split('/');
      const field =
        ref.kind === 'discussion'
          ? `discussion(number: ${int(ref.number)}) { ...DiscussionFields }`
          : `issueOrPullRequest(number: ${int(ref.number)}) { ...IssueFields ...PullRequestFields }`;
      return `t${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${field} }`;
    });
    const fragments = [ACTOR];
    if (refs.some((r) => r.kind !== 'discussion')) fragments.push(ISSUE, PULL_REQUEST);
    if (refs.some((r) => r.kind === 'discussion')) fragments.push(DISCUSSION);
    const { data } = await this.graphql(`query Threads {\n${parts.join('\n')}\n}\n${fragments.join('\n')}`);
    refs.forEach((ref, i) => {
      const repo = data[`t${i}`];
      out.set(ref.id, repo ? repo.discussion || repo.issueOrPullRequest || null : null);
    });
    return out;
  }

  /**
   * Every open pull request matching `scope`, in a light shape: CI, merge
   * state and `updatedAt`, no conversation.
   *
   * CI finishing does not produce a notification, so this sweep is how "ready
   * to merge" and "CI failed" stay true. It deliberately leaves the timeline
   * out: asking for check rollups and conversations together across a page of
   * PRs is slow enough that GitHub answers 502.
   *
   * @returns {Promise<{nodes: any[], truncated: boolean}>}
   */
  async openPullRequests(scope, { maxPages = 10 } = {}) {
    const nodes = [];
    let after = null;
    for (let page = 0; page < maxPages; page++) {
      const { data } = await this.graphql(
        `query OpenPRs($q: String!, $after: String) {
          search(query: $q, type: ISSUE, first: 25, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes { ...PullRequestLight }
          }
        }\n${ACTOR}\n${PULL_REQUEST_LIGHT}`,
        { q: `${scope} is:pr is:open archived:false sort:updated-desc`, after },
      );
      nodes.push(...data.search.nodes.filter((n) => n && n.__typename === 'PullRequest'));
      if (!data.search.pageInfo.hasNextPage) return { nodes, truncated: false };
      after = data.search.pageInfo.endCursor;
    }
    return { nodes, truncated: true };
  }
}

function int(n) {
  if (!Number.isInteger(n) || n < 0) throw new Error(`not a thread number: ${n}`);
  return n;
}

async function snippet(res) {
  try {
    return (await res.text()).slice(0, 200);
  } catch {
    return '';
  }
}

/**
 * One set of fields per thread kind. They are separate constants because GitHub
 * rejects a query that defines a fragment it does not use.
 *
 * `timelineItems(last:)` is filtered by type, so the window holds the newest
 * things people did rather than the newest label changes.
 *
 * Edits and renames are asked for because GitHub re-sends a notification for
 * them. They are nobody speaking, but knowing when they happened is what lets
 * the rules tell "the author fixed a typo" from "something happened that we
 * cannot see".
 */
const ACTOR = `fragment ActorFields on Actor { __typename login }`;

const ISSUE = `
fragment IssueFields on Issue {
  __typename number title url state createdAt lastEditedAt
  repository { nameWithOwner }
  author { ...ActorFields }
  bodyText
  timelineItems(last: 30, itemTypes: [ISSUE_COMMENT, CLOSED_EVENT, REOPENED_EVENT, ASSIGNED_EVENT, RENAMED_TITLE_EVENT]) {
    nodes {
      __typename
      ... on IssueComment { author { ...ActorFields } createdAt lastEditedAt bodyText url }
      ... on RenamedTitleEvent { createdAt }
      ... on ClosedEvent { actor { ...ActorFields } createdAt }
      ... on ReopenedEvent { actor { ...ActorFields } createdAt }
      ... on AssignedEvent { actor { ...ActorFields } createdAt assignee { ... on User { login } ... on Bot { login } } }
    }
  }
}`;

const PULL_REQUEST = `
fragment PullRequestFields on PullRequest {
  __typename number title url state isDraft createdAt lastEditedAt
  repository { nameWithOwner }
  author { ...ActorFields }
  bodyText
  reviewDecision mergeStateStatus
  commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
  timelineItems(last: 30, itemTypes: [ISSUE_COMMENT, PULL_REQUEST_REVIEW, REVIEW_REQUESTED_EVENT, CLOSED_EVENT, REOPENED_EVENT, MERGED_EVENT, ASSIGNED_EVENT, READY_FOR_REVIEW_EVENT, RENAMED_TITLE_EVENT]) {
    nodes {
      __typename
      ... on IssueComment { author { ...ActorFields } createdAt lastEditedAt bodyText url }
      ... on RenamedTitleEvent { createdAt }
      ... on PullRequestReview { author { ...ActorFields } createdAt submittedAt state bodyText url comments(first: 1) { nodes { bodyText } } }
      ... on ReviewRequestedEvent { actor { ...ActorFields } createdAt requestedReviewer { ... on User { login } ... on Bot { login } } }
      ... on ClosedEvent { actor { ...ActorFields } createdAt }
      ... on ReopenedEvent { actor { ...ActorFields } createdAt }
      ... on MergedEvent { actor { ...ActorFields } createdAt }
      ... on AssignedEvent { actor { ...ActorFields } createdAt assignee { ... on User { login } ... on Bot { login } } }
      ... on ReadyForReviewEvent { actor { ...ActorFields } createdAt }
    }
  }
}`;

const PULL_REQUEST_LIGHT = `
fragment PullRequestLight on PullRequest {
  __typename number title url isDraft createdAt updatedAt
  repository { nameWithOwner }
  author { ...ActorFields }
  reviewDecision mergeStateStatus
  commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
}`;

const DISCUSSION = `
fragment DiscussionFields on Discussion {
  __typename number title url closed isAnswered createdAt lastEditedAt closedAt answerChosenAt
  repository { nameWithOwner }
  author { ...ActorFields }
  bodyText
  comments(last: 15) {
    nodes {
      author { ...ActorFields } createdAt lastEditedAt bodyText url
      replies(last: 10) { nodes { author { ...ActorFields } createdAt lastEditedAt bodyText url } }
    }
  }
}`;
