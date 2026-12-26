// The headers a browser is told to enforce.
//
// Three different things serve this app and every one of them has to send the
// same policy: express serves `/api` and `/uploads`, nginx serves the built
// dashboard in the container, and on Vercel the static host serves the shell
// while the function serves the API. A policy that lived in only one of them
// would be a policy the other two deployments do not have, so this file is
// the one source and `securityHeaders()`, `nginx.conf` and `vercel.json` all
// carry the same strings. `tests/security.mjs` compares them, because three
// copies of a string drift the first time somebody edits one of them.
//
// What the policy is actually for, in the order it matters here:
//
//   * **A stolen session is the threat that matters.** This dashboard holds
//     one cookie that can approve money leaving a business, so the headers
//     that keep it in the browser it was issued to do the most work:
//     `frame-ancestors 'none'` means no page can frame the dashboard and
//     trick somebody into clicking Approve through it, and HSTS means the
//     cookie is never sent over plain http even once.
//   * **Content injection.** There is no `dangerouslySetInnerHTML` anywhere
//     in the dashboard and React escapes what it renders, so CSP is the
//     second line rather than the first — but a buyer's name, a product
//     title and a draft all come from outside, and `script-src 'self'` is
//     what makes a mistake in one of those a broken page rather than a
//     stranger's script running with the owner's session.
//   * **What is served out of `/uploads`.** Those files are public by design
//     and named at random, and `sniff()` refuses anything that is not a
//     raster photograph, so an SVG with a script in it cannot get in. The
//     sandbox policy below is the belt to that pair of braces.

/**
 * What the dashboard is allowed to load, and from where.
 *
 * `'self'` throughout and no `unsafe-inline` anywhere, which the dashboard
 * can afford because every script is a hashed file out of the Vite build and
 * the three places that needed `env(safe-area-inset-*)` use Tailwind
 * arbitrary values, so they are real classes in the stylesheet rather than
 * style attributes. Keep it that way: one `style={{…}}` would mean either a
 * broken layout or `unsafe-inline` for the whole app, and the second of those
 * gives up most of what this is for.
 *
 * The two loose ends are deliberate and narrow. `img-src` takes `https:`
 * because a product photo can be hosted anywhere a seller pasted — their own
 * CDN, a marketplace's — and `data:`/`blob:` because a photo being chosen on
 * a phone is previewed from a `FileReader` before it is uploaded. `connect-src`
 * takes `ws:` and `wss:` for the socket; the browser restricts it to this
 * origin's host in practice, and on the serverless deployment there is no
 * socket at all.
 */
export const APP_CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob: https:",
  "font-src 'self'",
  "connect-src 'self' ws: wss:",
  "worker-src 'self'",
  "manifest-src 'self'",
].join('; ');

/**
 * What an uploaded photograph is allowed to do, which is nothing.
 *
 * `/uploads` is open to anyone holding the random name, because a marketplace
 * fetching the picture carries no session and never will. So the one thing
 * worth making certain is that a file served from this app's own origin can
 * never act as part of the app: `default-src 'none'` loads nothing and
 * `sandbox` with no allowances gives it no script, no forms and an opaque
 * origin even if a future format slipped past the sniffer.
 */
export const ASSET_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox";

/**
 * Hardware and APIs this app never asks for.
 *
 * All of it off. The photograph of an ID and a product picture are both
 * chosen with a file picker rather than captured, so even the camera is not
 * needed — and a permission the app does not use is one an injected script
 * cannot reach for either.
 */
export const PERMISSIONS_POLICY = [
  'accelerometer=()', 'autoplay=()', 'camera=()', 'display-capture=()',
  'encrypted-media=()', 'fullscreen=(self)', 'geolocation=()', 'gyroscope=()',
  'magnetometer=()', 'microphone=()', 'midi=()', 'payment=()',
  'picture-in-picture=()', 'publickey-credentials-get=()', 'usb=()',
  'screen-wake-lock=()', 'xr-spatial-tracking=()',
].join(', ');

/** Two years, every subdomain, and offered for preloading. */
export const HSTS = 'max-age=63072000; includeSubDomains; preload';

/** Was this request actually served over TLS? Behind a proxy, ask the proxy. */
export function overTls(req) {
  if (req.secure) return true;
  const forwarded = String(req.get?.('x-forwarded-proto') ?? '').split(',')[0].trim();
  return forwarded === 'https';
}

/**
 * The middleware.
 *
 * HSTS goes on only when the request arrived over TLS, which is not
 * timidity: sent over plain http it is ignored by every browser, and a
 * developer running the stack on `localhost` would be told to pin https for
 * two years on every port they ever serve from that host. `req.secure` reads
 * `trust proxy`, so set `TRUST_PROXY` wherever something terminates TLS in
 * front of this.
 */
export function securityHeaders() {
  return function applySecurityHeaders(req, res, next) {
    const uploads = req.path === '/uploads' || req.path.startsWith('/uploads/');

    res.setHeader('Content-Security-Policy', uploads ? ASSET_CSP : APP_CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', PERMISSIONS_POLICY);
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    // Not `same-origin`: a marketplace fetching a product photo is very much
    // cross-origin, and that is the whole point of the folder.
    res.setHeader('Cross-Origin-Resource-Policy', uploads ? 'cross-origin' : 'same-origin');

    if (overTls(req)) res.setHeader('Strict-Transport-Security', HSTS);

    next();
  };
}
