# triaghe

An inbox for open source maintenance: the issues, pull requests and discussions
where somebody is waiting on you, and nothing else. It is meant to replace the
GitHub notifications page.

It runs on Cloudflare Workers and D1 behind Cloudflare Access, with no runtime
dependencies.

## How it decides

A thread has three states, the same three GitHub's inbox has: unread, read, and
Done. **Done is the only thing that clears a thread.** Reading it does not, and
neither does replying.

A thread is in the inbox when something that deserves attention happened after
you last pressed Done. These count:

- A person other than you opened the thread, commented, replied, reviewed,
  reopened it, or marked their pull request ready for review.
- A person requested your review or assigned you.
- Checks failed on your own open, non-draft pull request.
- GitHub notified you about something triaghe cannot see (a reply deep in a long
  discussion, new commits on a contributor's pull request).

These do not:

- Anything a bot does: dependency updates, review bots, CI comments.
- Your own activity, including your own pull requests and release cuts.
- Somebody else's draft pull request, unless they tag you.
- A thread being closed, merged, edited or renamed.

So a Done thread comes back when a person speaks, and stays Done through bot
noise. A bot commenting after a person never hides the person.

When you press Done, the mark covers what the board was showing you, not the
moment you clicked. A comment that arrived in between, and had not reached the
board yet, still surfaces.

The rules are pure functions in [`src/state.js`](src/state.js), with tests in
[`test/state.test.js`](test/state.test.js).

### Views

| View | What it holds |
|---|---|
| Inbox | Threads that need you, oldest first, grouped by repository |
| Ready to merge | Open pull requests in your repositories that are not drafts, have no conflicts and have passing checks |
| Done | What you cleared, most recent first |
| Everything | Every thread triaghe has seen, including what it kept quiet. Use it to check that staying quiet was right |

### Keyboard

`j` `k` move, `Enter` or `o` opens the thread on GitHub and marks it read, `e` is
Done, `u` undoes, `Shift+i` and `Shift+u` mark read and unread, `1`–`4` switch
views, `/` filters, `r` checks GitHub now, `?` lists the rest.

## How it works

```
src/index.js    Worker entry: fetch and the once-a-minute cron
src/ingest.js   GitHub -> D1
src/github.js   the only code that talks to GitHub
src/facts.js    GitHub's shapes -> a list of events per thread
src/state.js    the rules
src/api.js      JSON API
src/access.js   Cloudflare Access token verification
src/db.js       D1 helpers
web/            the board: plain HTML, CSS and one JavaScript module
```

Two things tell triaghe that a thread changed:

1. **GitHub's notification feed**, polled once a minute. This covers everything
   GitHub would notify you about, including mentions and review requests in
   other people's repositories.
2. **A sweep of your open pull requests**, every five minutes. CI finishing does
   not produce a notification, so this is how "ready to merge" and "checks
   failed" stay true.

Both only queue a thread. What the thread looks like always comes from one
place: a GraphQL lookup of its recent events, run through the rules. Threads
already in the inbox are also re-read every ten minutes, so a thread you
answered or merged on GitHub shows that.

### What GitHub's API cannot tell it

The notifications API can mark a thread Done but cannot report which threads are
Done: they come back looking like any read thread. Two consequences:

- **The first run is an import.** Threads unread on GitHub become the inbox.
  Threads already read are filed as Done, because there is no way to know which
  of them you had cleared.
- **Done flows one way.** With `GITHUB_SYNC_DONE` set to `true`, pressing Done
  here also marks the thread Done on GitHub. Marking it Done on GitHub does not
  reach triaghe.

## Setup

You need a Cloudflare account with a zone, and Node 26 (`mise install`).

1. Create the database and put its id in `wrangler.jsonc`:

   ```bash
   npx wrangler d1 create triaghe-v2
   npm run migrate
   ```

2. Create a [classic personal access token](https://github.com/settings/tokens)
   with the `notifications` scope, plus `repo` if private repositories should be
   covered. GitHub's notification endpoints accept only classic tokens.

   ```bash
   npx wrangler secret put GITHUB_TOKEN
   ```

3. Put a Cloudflare Access application in front of the hostname you will use,
   and set `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `wrangler.jsonc`. Optionally
   restrict who may press Done to one address:

   ```bash
   npx wrangler secret put OWNER_EMAIL
   ```

4. Set `TRIAGHE_OWNER` (and `TRIAGHE_SCOPE`, `TRIAGHE_BOTS`) in
   `wrangler.jsonc`, deploy, and attach the custom domain in the dashboard:

   ```bash
   npm run deploy
   ```

`workers_dev` and `preview_urls` are off on purpose. Access protects the custom
domain only, so the Worker must not be reachable anywhere else. It also refuses
every request when Access is not configured.

### API

Everything the board shows is available as JSON to anything Access lets in,
including service tokens: `GET /api/threads?view=inbox|ready|done|all`.
Identities without an email address (service tokens) are read-only.

## Development

```bash
npm install
npm run migrate:local
npm run dev
```

Put this in `.dev.vars` first. `DEV_NO_ACCESS` skips the Access check on
`localhost` only, and turning `GITHUB_SYNC_DONE` off keeps a local Done from
touching your real GitHub inbox.

```
GITHUB_TOKEN=...
DEV_NO_ACCESS=1
GITHUB_SYNC_DONE=false
```

The cron does not run by itself locally. Trigger a pass with the Refresh button,
or:

```bash
curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"
```

Tests need nothing but Node:

```bash
npm test
```

## Limits

- Latency is about a minute: GitHub asks clients to poll notifications no faster
  than that. There are no webhooks.
- A discussion's events are read from its 15 most recent comments and their 10
  most recent replies. Activity outside that window is still shown, as "new
  activity", without saying who it was.
- No snooze, no saved threads, no push notifications.
- Single user.
