// The headers a browser is told to enforce, and the fact that all three
// servers agree about them.
//
// What this proves and what it does not. It proves express sends the policy
// on everything it serves, that a photograph is served under the locked-down
// one instead, that HSTS is withheld over plain http and sent behind a proxy
// that terminated TLS, and that nginx.conf and vercel.json still match what
// backend/security.js would generate for them. It does not prove the policy
// is survivable by the dashboard — that is a browser question, and the answer
// came from loading the built app behind this nginx config and watching for
// violations. If you loosen the policy, do that again rather than trusting
// this file, which would pass just as happily with `unsafe-inline` in it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
import {
  check, section, done, API, anon, signIn,
} from './lib.mjs';
import {
  APP_CSP, ASSET_CSP, PERMISSIONS_POLICY, HSTS, overTls,
} from '../backend/security.js';

/** Headers, which `anon()` does not keep — so this one asks for them. */
const headersOf = async (path, init = {}) => {
  const res = await fetch(`${API}${path}`, init);
  return { status: res.status, h: res.headers };
};

section('Express sends the policy on everything it serves');
{
  const { status, h } = await headersOf('/api/health');
  check('health answers', status === 200, String(status));
  check('…with the dashboard policy', h.get('content-security-policy') === APP_CSP);
  check('…nosniff', h.get('x-content-type-options') === 'nosniff');
  check('…and cannot be framed', h.get('x-frame-options') === 'DENY');
  check('…referrer is trimmed cross-origin',
    h.get('referrer-policy') === 'strict-origin-when-cross-origin');
  check('…the hardware is all switched off',
    h.get('permissions-policy') === PERMISSIONS_POLICY);
  check('…and the window is its own', h.get('cross-origin-opener-policy') === 'same-origin');
}

section('…including on the answers nobody wants');
{
  // A 404 and a 401 are served by the error handler rather than a route, so
  // they are exactly where a header added per-route would be missing.
  //
  // Express's own finalhandler writes `default-src 'none'` over the CSP on
  // the HTML it generates for an unrouted path, which is *tighter* than the
  // dashboard's policy rather than looser — so the thing worth asserting is
  // that a restrictive policy survives, not that this exact string does.
  const missing = await headersOf('/api/nothing-is-here');
  const onMiss = missing.h.get('content-security-policy');
  check('a 404 is still answered with a policy',
    missing.status === 404 && Boolean(onMiss), `${missing.status} ${onMiss}`);
  check("…and it is no looser than the dashboard's",
    onMiss === APP_CSP || onMiss === "default-src 'none'", String(onMiss));
  check('…with the rest of the headers intact, which finalhandler does not touch',
    missing.h.get('x-frame-options') === 'DENY'
      && missing.h.get('permissions-policy') === PERMISSIONS_POLICY);

  const refused = await headersOf('/api/state');
  check('a 401 carries the full policy',
    refused.status === 401 && refused.h.get('content-security-policy') === APP_CSP,
    `${refused.status} ${refused.h.get('content-security-policy')}`);
}

section('A photograph is served under a policy of its own');
{
  // A real file, not a 404: a missing one is answered by finalhandler, which
  // writes its own CSP and would make this pass for the wrong reason.
  const dir = path.join(process.env.UPLOAD_DIR ?? './uploads', 'security-suite');
  fs.mkdirSync(dir, { recursive: true });
  // The smallest valid GIF there is — `sniff()` reads the first bytes, so it
  // has to actually be a picture to be served at all.
  fs.writeFileSync(path.join(dir, 'probe.gif'), Buffer.from(
    'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));

  const photo = await headersOf('/uploads/security-suite/probe.gif');
  check('the photo is actually served', photo.status === 200, String(photo.status));
  check('an upload gets the sandbox policy',
    photo.h.get('content-security-policy') === ASSET_CSP,
    String(photo.h.get('content-security-policy')));
  check('…and is still not sniffable into something executable',
    photo.h.get('x-content-type-options') === 'nosniff');
  check('…which is not the dashboard policy', ASSET_CSP !== APP_CSP);
  check('…it may still be fetched cross-origin, which is the whole point',
    photo.h.get('cross-origin-resource-policy') === 'cross-origin');
  check('…while the dashboard may not',
    (await headersOf('/api/health')).h.get('cross-origin-resource-policy') === 'same-origin');
}

section('HSTS is withheld on plain http and sent behind a TLS proxy');
{
  const plain = await headersOf('/api/health');
  check('no HSTS over http, or localhost is pinned to https for two years',
    plain.h.get('strict-transport-security') === null,
    String(plain.h.get('strict-transport-security')));

  // `overTls()` is the decision; the middleware only acts on it. Behind a
  // proxy there is no TLS on this socket, so the proxy's own header is the
  // only evidence there is.
  check('a request that arrived over TLS is recognised',
    overTls({ secure: true, get: () => undefined }));
  check('…and so is one a proxy terminated',
    overTls({ secure: false, get: (k) => (k === 'x-forwarded-proto' ? 'https' : undefined) }));
  check('…including a proxy that appended to the header',
    overTls({ secure: false, get: () => 'https, http' }));
  check('plain http is not mistaken for it',
    !overTls({ secure: false, get: () => 'http' }));
  check('…nor is a missing header',
    !overTls({ secure: false, get: () => undefined }));
  check('HSTS is two years, every subdomain, preloadable',
    /max-age=63072000/.test(HSTS) && /includeSubDomains/.test(HSTS) && /preload/.test(HSTS));
}

section('The policy itself gives nothing away');
{
  check('no unsafe-inline anywhere', !/unsafe-inline/.test(APP_CSP));
  check('no unsafe-eval anywhere', !/unsafe-eval/.test(APP_CSP));
  check('nothing may frame the dashboard', /frame-ancestors 'none'/.test(APP_CSP));
  check('a form cannot post off-site', /form-action 'self'/.test(APP_CSP));
  check('<base> cannot be rewritten', /base-uri 'self'/.test(APP_CSP));
  check('no plugins', /object-src 'none'/.test(APP_CSP));
  check('scripts come from this origin only', /script-src 'self'/.test(APP_CSP));
  check('an uploaded file can do nothing at all',
    /default-src 'none'/.test(ASSET_CSP) && /sandbox/.test(ASSET_CSP));
}

section('nginx and Vercel still agree with backend/security.js');
{
  // Three servers, one policy, two of which hold a copy because neither can
  // import a module. The generator is the only way they are meant to change.
  let ok = true;
  let why = '';
  try {
    execFileSync('node', ['scripts/sync-headers.js', '--check'],
      { cwd: new URL('../backend/', import.meta.url).pathname, stdio: 'pipe' });
  } catch (err) {
    ok = false;
    why = String(err.stderr ?? err).trim().split('\n').slice(0, 2).join(' / ');
  }
  check('nginx.conf and vercel.json are what the generator would write', ok, why);
}

section('The sign-in throttle counts the caller, not the proxy — and not the caller’s claim');
{
  // The throttle is keyed on (email, ip), so what `req.ip` resolves to is the
  // whole of its IP half. `X-Forwarded-For` is a header the caller writes and
  // the proxy only appends to, which makes the *value* of `trust proxy` the
  // thing that matters rather than whether it is set:
  //
  //   true  express takes the left-most entry — the one the caller wrote. An
  //         attacker rotates it and has no rate limit at all. That is worse
  //         than not trusting the proxy, which at least throttles per email.
  //   1     the address the proxy in front actually saw.
  //
  // Asserted against express directly, because the harness runs the backend
  // with no proxy and `req.ip` would be the loopback address either way.
  // `tests/` has no node_modules of its own; this is the backend's express,
  // which is the point — the assertion is about the version actually shipped.
  const express = (await import(
    new URL('../backend/node_modules/express/index.js', import.meta.url))).default;
  const http = await import('node:http');

  const resolve = async (trust) => {
    const app = express();
    app.set('trust proxy', trust);
    app.get('/', (req, res) => res.json({ ip: req.ip }));
    const srv = http.createServer(app).listen(0);
    await new Promise((r) => srv.once('listening', r));
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/`, {
      // What a caller claims, then what the one proxy in front saw.
      headers: { 'x-forwarded-for': '9.9.9.9, 203.0.113.50' },
    });
    const { ip } = await res.json();
    srv.close();
    return ip;
  };

  check('trusting one hop gives the address the proxy saw',
    (await resolve(1)) === '203.0.113.50');
  check('…while trusting the whole chain gives the caller whatever they typed',
    (await resolve(true)) === '9.9.9.9');

  // And the server under test must be configured the safe way round.
  const configured = read('../backend/server.js');
  check('the backend trusts one hop on serverless, never the whole chain',
    /SERVERLESS\) app\.set\('trust proxy', 1\)/.test(configured));

  const seen = new Set();
  for (const ip of ['203.0.113.7', '203.0.113.8']) {
    const res = await fetch(`${API}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
      body: JSON.stringify({ email: 'nobody@nowhere.test', password: 'wrong' }),
    });
    seen.add(res.status);
  }
  check('a wrong password is still refused', seen.has(401) || seen.has(400),
    [...seen].join(','));
}

section('The session cookie cannot be read by script or sent off-site');
{
  const res = await fetch(`${API}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'rhea@elecfix.ph', password: 'correct horse battery' }),
  });
  const cookie = res.headers.get('set-cookie') ?? '';
  check('sign-in sets a cookie', cookie.length > 0);
  check('…HttpOnly, so a script cannot read it', /HttpOnly/i.test(cookie), cookie.slice(0, 80));
  check('…SameSite, so another site cannot ride it', /SameSite=Lax/i.test(cookie));
  check('…and scoped to the whole app', /Path=\//i.test(cookie));
}

section('The internal door is shut to a browser');
{
  const res = await anon('/api/internal/agents/checkout', {
    method: 'POST', body: JSON.stringify({ department: 'CRM' }),
  });
  check('no token, no entry', res.status === 401, String(res.status));

  const wrong = await fetch(`${API}/api/internal/agents/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-token': 'not-the-token' },
    body: JSON.stringify({ department: 'CRM' }),
  });
  check('a wrong token is no better', wrong.status === 401, String(wrong.status));
}

section('Express does not announce what it is');
{
  const { h } = await headersOf('/api/health');
  check('no x-powered-by', h.get('x-powered-by') === null, String(h.get('x-powered-by')));
}

done('security');
