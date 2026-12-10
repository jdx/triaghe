import assert from 'node:assert/strict';
import { test } from 'node:test';
import { actorKind, mentionsOwner } from '../src/config.js';
import { factsFromNode, threadRef } from '../src/facts.js';
import { absorb, absorbSweep, blankRow, inInbox, isUnread, settle } from '../src/state.js';
import { cfg, comment, discussion, issue, notification, pr } from './helpers.js';

const T = (h, m = 0) => `2026-12-10T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`;

function run(node, prev = {}, now = T(23)) {
  const facts = factsFromNode(node);
  const row = { ...blankRow({ id: facts.id, repo: facts.repo, kind: facts.kind, number: facts.number }), ...prev };
  return settle(absorb(row, facts, cfg, now), cfg);
}

test('a person opening a thread puts it in the inbox, unread', () => {
  const row = run(issue('jdx/mise', 1, 'alice', T(9)));
  assert.equal(row.attention_at, T(9));
  assert.equal(row.attention_why, 'opened');
  assert.ok(inInbox(row) && isUnread(row));
});

test('a bot commenting after a person does not hide who is waiting', () => {
  const row = run(issue('jdx/mise', 1, 'alice', T(9), [comment('alice', T(10), 'any update?'), comment('renovate[bot]', T(11))]));
  assert.equal(row.attention_at, T(10));
  assert.equal(row.human_login, 'alice');
  assert.equal(row.human_excerpt, 'any update?');
});

test('Done holds through bot noise and the owner replying, and lifts when a person speaks', () => {
  const node = issue('jdx/mise', 1, 'alice', T(9));
  const done = { done_at: T(9), read_at: T(9) };
  node.timelineItems.nodes.push(comment('jdx', T(10), 'fixed in #2'), comment('github-actions[bot]', T(11)));
  let row = run(node, done);
  assert.equal(inInbox(row), false);
  assert.equal(row.owner_at, T(10));
  node.timelineItems.nodes.push(comment('alice', T(12), 'still broken'));
  row = run(node, done);
  assert.ok(inInbox(row) && isUnread(row));
  assert.equal(row.attention_why, 'comment');
});

test('reading does not clear anything', () => {
  const row = { ...run(issue('jdx/mise', 1, 'alice', T(9))), read_at: T(10) };
  assert.ok(inInbox(row));
  assert.equal(isUnread(row), false);
});

test("the owner's own PR stays quiet under bot reviews", () => {
  const row = run(pr('jdx/mise', 5, 'jdx', T(9), [comment('coderabbitai[bot]', T(10), 'review')]));
  assert.equal(row.attention_at, null);
  assert.equal(row.ready, 1);
});

test("the owner's own PR surfaces when CI fails, once per failing commit", () => {
  const failing = (sha) => ({ commits: { nodes: [{ commit: { oid: sha, statusCheckRollup: { state: 'FAILURE' } } }] }, mergeStateStatus: 'UNSTABLE' });
  let row = run(pr('jdx/mise', 5, 'jdx', T(9), [], failing('a')), {}, T(10));
  assert.equal(row.attention_why, 'ci_failed');
  assert.equal(row.attention_at, T(10));
  assert.equal(row.ready, 0);
  // Done, then looked at again later with the same commit still red.
  row = run(pr('jdx/mise', 5, 'jdx', T(9), [], failing('a')), { ...row, done_at: T(10) }, T(11));
  assert.equal(inInbox(row), false);
  // A new commit fails.
  row = run(pr('jdx/mise', 5, 'jdx', T(9), [], failing('b')), row, T(12));
  assert.ok(inInbox(row));
  assert.equal(row.attention_at, T(12));
});

test("the owner's failing draft stays quiet until it is marked ready", () => {
  const red = { commits: { nodes: [{ commit: { oid: 'a', statusCheckRollup: { state: 'FAILURE' } } }] } };
  let row = run(pr('jdx/mise', 5, 'jdx', T(9), [], { ...red, isDraft: true }), {}, T(10));
  assert.equal(row.attention_at, null);
  row = run(pr('jdx/mise', 5, 'jdx', T(9), [], red), row, T(11));
  assert.equal(row.attention_why, 'ci_failed');
  assert.equal(row.attention_at, T(10));
});

test("a failing bot PR is nobody's inbox item", () => {
  const row = run(pr('jdx/mise', 6, 'renovate[bot]', T(9), [], { commits: { nodes: [{ commit: { oid: 'a', statusCheckRollup: { state: 'FAILURE' } } }] } }));
  assert.equal(row.attention_at, null);
});

test("somebody else's draft is quiet until they tag the owner or mark it ready", () => {
  let row = run(pr('jdx/mise', 7, 'bob', T(9), [comment('bob', T(10), 'wip')], { isDraft: true }));
  assert.equal(row.attention_at, null);
  row = run(pr('jdx/mise', 7, 'bob', T(9), [comment('bob', T(10), '@jdx is this the right approach?')], { isDraft: true }));
  assert.equal(row.attention_at, T(10));
  assert.equal(row.mention, 1);
  row = run(pr('jdx/mise', 7, 'bob', T(9), [{ __typename: 'ReadyForReviewEvent', actor: { __typename: 'User', login: 'bob' }, createdAt: T(11) }]));
  assert.equal(row.attention_at, T(11));
});

test('a review request counts only when it is for the owner', () => {
  const request = (who) => ({ __typename: 'ReviewRequestedEvent', actor: { __typename: 'User', login: 'bob' }, createdAt: T(11), requestedReviewer: { login: who } });
  let row = run(pr('aubepkg/aube', 8, 'jdx', T(9), [request('carol')]));
  assert.equal(row.attention_at, null);
  row = run(pr('aubepkg/aube', 8, 'jdx', T(9), [request('jdx')]));
  assert.equal(row.attention_why, 'review_requested');
});

test('a closing event is not somebody speaking', () => {
  const closed = { __typename: 'ClosedEvent', actor: { __typename: 'User', login: 'alice' }, createdAt: T(12) };
  const row = run(issue('jdx/mise', 1, 'alice', T(9), [closed], { state: 'CLOSED' }), { done_at: T(10) });
  assert.equal(row.state, 'closed');
  assert.equal(inInbox(row), false);
});

test('a refresh that no longer reaches an old comment does not forget it', () => {
  const first = run(issue('jdx/mise', 1, 'jdxbot', T(8), [comment('alice', T(9), 'hello')]));
  const later = run(issue('jdx/mise', 1, 'jdxbot', T(8), [comment('renovate[bot]', T(10))]), first);
  assert.equal(later.human_at, T(9));
  assert.equal(later.human_excerpt, 'hello');
});

test('activity GitHub notified about but that we cannot see is shown, except on quiet threads', () => {
  const notif = { notif_updated_at: T(15), needs_refresh: 0 };
  // A reply deep in a long discussion.
  let row = run(discussion('jdx/mise', 9, 'jdx', T(9)), notif);
  assert.equal(row.attention_why, 'activity');
  assert.equal(row.attention_at, T(15));
  // New commits on a contributor's PR.
  row = run(pr('jdx/mise', 10, 'bob', T(9)), { ...notif, done_at: T(10) });
  assert.ok(inInbox(row));
  // A push to the owner's own PR.
  row = run(pr('jdx/mise', 11, 'jdx', T(9)), notif);
  assert.equal(row.attention_at, null);
});

test('an edit, a rename or a close explains a notification without being somebody speaking', () => {
  const notif = { notif_updated_at: T(15), needs_refresh: 0, done_at: T(10) };
  const renamed = issue('jdx/mise', 14, 'alice', T(9), [{ __typename: 'RenamedTitleEvent', createdAt: T(15) }]);
  assert.equal(inInbox(run(renamed, notif)), false);
  const edited = discussion('jdx/mise', 15, 'alice', T(9), [], { lastEditedAt: T(15) });
  assert.equal(inInbox(run(edited, notif)), false);
  const closed = discussion('jdx/mise', 16, 'alice', T(9), [], { closed: true, closedAt: T(15) });
  assert.equal(inInbox(run(closed, notif)), false);
  // The same threads with nothing to explain the notification do surface.
  assert.equal(run(discussion('jdx/mise', 17, 'alice', T(9)), notif).attention_why, 'activity');
});

test('threads with nothing to look up follow their notification', () => {
  const at = (n) => {
    const ref = threadRef(n);
    return settle({ ...blankRow(ref), notif_updated_at: n.updated_at }, cfg).attention_at;
  };
  assert.equal(at(notification(1, 'jdx/mise', 'Release', null, T(9))), null);
  assert.equal(at(notification(2, 'goreleaser/goreleaser', 'Release', null, T(9))), T(9));
  assert.equal(at(notification(3, 'jdx/mise', 'RepositoryAdvisory', null, T(9))), T(9));
});

test('ready to merge: open, not a draft, clean, green, in an own repo', () => {
  const ready = (extra, repo = 'jdx/mise') => run(pr(repo, 12, 'renovate[bot]', T(9), [], extra)).ready;
  assert.equal(ready({}), 1);
  assert.equal(ready({ isDraft: true }), 0);
  assert.equal(ready({ mergeStateStatus: 'BLOCKED' }), 0);
  assert.equal(ready({ reviewDecision: 'CHANGES_REQUESTED' }), 0);
  assert.equal(ready({ state: 'MERGED' }), 0);
  assert.equal(ready({}, 'aubepkg/aube'), 0);
});

test('the open PR sweep updates CI without touching the conversation', () => {
  const before = run(pr('jdx/mise', 5, 'jdx', T(9), [comment('alice', T(10), 'nice')]));
  const node = pr('jdx/mise', 5, 'jdx', T(9), [], { commits: { nodes: [{ commit: { oid: 'b', statusCheckRollup: { state: 'ERROR' } } }] } });
  const after = settle(absorbSweep(before, node, cfg, T(12)), cfg);
  assert.equal(after.human_at, T(10));
  assert.equal(after.ci_failed_at, T(12));
  assert.equal(after.attention_why, 'ci_failed');
  assert.equal(after.ready, 0);
});

test('who counts as a bot, and what counts as a mention', () => {
  assert.equal(actorKind(cfg, 'JDX', 'User'), 'owner');
  assert.equal(actorKind(cfg, 'renovate', 'Bot'), 'bot');
  assert.equal(actorKind(cfg, 'some-app[bot]', 'User'), 'bot');
  assert.equal(actorKind(cfg, 'jdxbot', 'User'), 'bot');
  assert.equal(actorKind(cfg, 'robot-fan', 'User'), 'human');
  assert.equal(actorKind(cfg, null, null), 'human');
  assert.ok(mentionsOwner(cfg, 'cc @jdx'));
  assert.ok(mentionsOwner(cfg, '@JDX, thoughts?'));
  assert.ok(!mentionsOwner(cfg, 'mail ship@jdx.dev'));
  assert.ok(!mentionsOwner(cfg, 'ask @jdxcode'));
  assert.ok(!mentionsOwner(cfg, 'ask @jdx-bot'));
});

test('a notification maps to its thread', () => {
  assert.deepEqual(threadRef(notification(1, 'jdx/mise', 'PullRequest', 42, T(9))), {
    id: 'jdx/mise#42',
    repo: 'jdx/mise',
    kind: 'pr',
    number: 42,
    url: 'https://github.com/jdx/mise/pull/42',
  });
  assert.equal(threadRef(notification(7, 'jdx/mise', 'Discussion', 3, T(9))).kind, 'discussion');
  assert.equal(threadRef(notification(8, 'jdx/mise', 'Release', null, T(9))).id, 'n:8');
});

test('a review with no body borrows its first inline comment', () => {
  const review = { __typename: 'PullRequestReview', author: { __typename: 'User', login: 'bob' }, createdAt: T(10), submittedAt: T(10), state: 'COMMENTED', bodyText: '', url: 'u', comments: { nodes: [{ bodyText: 'nit: rename this' }] } };
  const row = run(pr('jdx/mise', 13, 'jdx', T(9), [review]));
  assert.equal(row.attention_why, 'review');
  assert.equal(row.human_excerpt, 'nit: rename this');
});
