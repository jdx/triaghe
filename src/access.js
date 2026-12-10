/**
 * Cloudflare Access is the only way in. Every request, asset or API, must carry
 * a JWT that Access signed for this application.
 *
 * Anything missing or unverifiable is refused: with no Access configuration at
 * all the Worker answers 500 rather than serving the inbox to whoever asks.
 */

const CERT_TTL_MS = 60 * 60_000;
let certs = { team: '', at: 0, keys: new Map() };

/**
 * @returns {Promise<{ok: true, identity: {email: string|null, name: string|null}} |
 *   {ok: false, status: number, message: string}>}
 */
export async function verifyAccess(request, env, now = Date.now()) {
  const url = new URL(request.url);
  // Local development only: the flag does nothing on a real hostname.
  if (env.DEV_NO_ACCESS === '1' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    return { ok: true, identity: { email: env.OWNER_EMAIL || 'dev@localhost', name: null } };
  }
  const team = env.ACCESS_TEAM_DOMAIN;
  const aud = env.ACCESS_AUD;
  if (!team || !aud) return deny(500, 'Cloudflare Access is not configured');

  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token) return deny(401, 'Missing Cloudflare Access token');
  const parts = token.split('.');
  if (parts.length !== 3) return deny(401, 'Malformed Cloudflare Access token');

  let header, claims;
  try {
    header = JSON.parse(text(parts[0]));
    claims = JSON.parse(text(parts[1]));
  } catch {
    return deny(401, 'Malformed Cloudflare Access token');
  }
  if (header.alg !== 'RS256' || !header.kid) return deny(401, 'Unsupported Cloudflare Access token');

  let key;
  try {
    key = await signingKey(team, header.kid, now);
  } catch {
    return deny(503, 'Could not fetch Cloudflare Access keys');
  }
  if (!key) return deny(401, 'Unknown Cloudflare Access signing key');

  const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, bytes(parts[2]), signed);
  if (!valid) return deny(401, 'Invalid Cloudflare Access token');

  const seconds = Math.floor(now / 1000);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(aud)) return deny(403, 'Token is for a different application');
  if (claims.iss !== `https://${team}`) return deny(403, 'Token is from a different Access team');
  if (typeof claims.exp !== 'number' || claims.exp <= seconds) return deny(401, 'Cloudflare Access token expired');
  if (typeof claims.nbf === 'number' && claims.nbf > seconds + 60) return deny(401, 'Cloudflare Access token not yet valid');

  return { ok: true, identity: { email: claims.email || null, name: claims.common_name || null } };
}

/**
 * May this identity change anything? Service tokens (no email) are read-only.
 * With OWNER_EMAIL set, only that address may write.
 */
export function canWrite(identity, env) {
  if (!identity.email) return false;
  const owner = String(env.OWNER_EMAIL || '').trim().toLowerCase();
  return !owner || identity.email.toLowerCase() === owner;
}

async function signingKey(team, kid, now) {
  const stale = certs.team !== team || now - certs.at > CERT_TTL_MS;
  // An unknown key id usually means Access rotated its keys: fetch once more.
  if (stale || !certs.keys.has(kid)) {
    const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
    if (!res.ok) throw new Error(`certs: HTTP ${res.status}`);
    const body = await res.json();
    const keys = new Map();
    for (const jwk of body.keys || []) {
      keys.set(
        jwk.kid,
        await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']),
      );
    }
    certs = { team, at: now, keys };
  }
  return certs.keys.get(kid) || null;
}

function deny(status, message) {
  return { ok: false, status, message };
}

function bytes(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function text(b64url) {
  return new TextDecoder().decode(bytes(b64url));
}
