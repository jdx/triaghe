/**
 * Worker entry. `fetch` serves the board and its API behind Cloudflare Access;
 * `scheduled` runs one ingest pass a minute.
 */

import { verifyAccess } from './access.js';
import { handleApi } from './api.js';
import { config } from './config.js';
import { GitHub } from './github.js';
import { tick } from './ingest.js';

const SECURITY_HEADERS = {
  // No inline script or style, no third-party origins. Text written by
  // strangers is only ever placed with textContent, and this is the backstop.
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; " +
    "manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
};

export default {
  async fetch(request, env, ctx) {
    let response;
    try {
      const auth = await verifyAccess(request, env);
      if (!auth.ok) {
        response = new Response(auth.message + '\n', { status: auth.status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      } else if (new URL(request.url).pathname.startsWith('/api/')) {
        response = await handleApi(request, env, ctx, auth.identity);
      } else {
        response = await env.ASSETS.fetch(request);
      }
    } catch (err) {
      console.error('request failed', err);
      response = new Response(JSON.stringify({ error: 'internal error' }), {
        status: 500,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
    const out = new Response(response.body, response);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
    return out;
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const report = await tick(env, config(env), new GitHub(env.GITHUB_TOKEN));
        if (report.errors.length) console.error('ingest', JSON.stringify(report));
        else console.log('ingest', JSON.stringify(report));
      })(),
    );
  },
};
