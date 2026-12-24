// Accounts, sessions and tenant scope.
//
// Passwords use node's own scrypt, so there is no native dependency to build.
// Sessions live in Postgres and the cookie carries only a random token, so a
// sign-out (or a disabled account) takes effect on the very next request.
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { q, HttpError, assertUuid } from './db.js';

const scrypt = promisify(crypto.scrypt);

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
export const COOKIE_NAME = 'vo_session';
const SESSION_DAYS = Number(process.env.SESSION_DAYS ?? 7);
const COOKIE_SECURE = process.env.COOKIE_SECURE === 'true';

// ------------------------------------------------------------- passwords

export async function hashPassword(plain) {
  if (typeof plain !== 'string' || plain.length < 10) {
    throw new HttpError(400, 'password must be at least 10 characters');
  }
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(plain, salt, SCRYPT.keylen, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p,
    salt.toString('base64'), derived.toString('base64')].join('$');
}

export async function verifyPassword(plain, stored) {
  try {
    const [scheme, N, r, p, salt, hash] = String(stored).split('$');
    if (scheme !== 'scrypt') return false;
    const expected = Buffer.from(hash, 'base64');
    const derived = await scrypt(plain, Buffer.from(salt, 'base64'), expected.length,
      { N: Number(N), r: Number(r), p: Number(p) });
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/** Constant-time compare for shared secrets (the n8n token). */
export function secretsMatch(a, b) {
  const left = Buffer.from(String(a ?? ''));
  const right = Buffer.from(String(b ?? ''));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

// -------------------------------------------------------------- cookies

/** Minimal cookie reader — express only parses cookies with a middleware. */
export function readCookie(header, name) {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

function cookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: COOKIE_SECURE,
    path: '/',
    maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000,
  };
}

export function setSessionCookie(res, token) {
  res.cookie(COOKIE_NAME, token, cookieOptions());
}

export function clearSessionCookie(res) {
  res.clearCookie(COOKIE_NAME, { ...cookieOptions(), maxAge: undefined });
}

// ------------------------------------------------------------- sessions

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

export async function createSession(userId, { userAgent, ip } = {}) {
  const token = crypto.randomBytes(32).toString('base64url');
  await q(
    `INSERT INTO sessions (user_id, token_hash, expires_at, user_agent, ip)
     VALUES ($1, $2, now() + ($3 || ' days')::interval, $4, $5)`,
    [userId, sha256(token), String(SESSION_DAYS), (userAgent ?? '').slice(0, 300), ip ?? null],
  );
  return token;
}

export async function destroySession(token) {
  if (!token) return;
  await q('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
}

export async function destroyUserSessions(userId) {
  await q('DELETE FROM sessions WHERE user_id = $1', [userId]);
}

/**
 * Turn out everything signed in as this account except the cookie that
 * asked. Changing a password usually means somebody else may have had it,
 * so the other sessions have to go — but signing people out of the tab they
 * are typing in reads as a failure rather than as a precaution.
 *
 * The token is hashed here rather than by the caller: `sha256` is this
 * file's, and a second copy of it elsewhere is how the two drift apart.
 */
export async function destroyOtherSessions(userId, token) {
  await q('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2',
    [userId, sha256(token ?? '')]);
}

/**
 * Resolve a cookie value to a user plus the businesses they may see.
 * Returns null for anything expired, revoked or belonging to a disabled
 * account — the caller decides whether that is a 401 or just "anonymous".
 */
export async function resolveSession(token) {
  if (!token) return null;
  const { rows } = await q(
    `SELECT s.id AS session_id, s.last_seen_at,
            u.id, u.email, u.display_name, u.is_platform_owner,
            u.must_change_password,
            COALESCE(
              array_agg(b.id ORDER BY b.id) FILTER (WHERE b.id IS NOT NULL),
              '{}'
            ) AS business_ids,
            COALESCE(
              jsonb_object_agg(b.id, ub.role) FILTER (WHERE b.id IS NOT NULL),
              '{}'::jsonb
            ) AS roles
       FROM sessions s
       JOIN users u ON u.id = s.user_id
  LEFT JOIN user_businesses ub ON ub.user_id = u.id
  -- A suspended business drops out of the session's scope entirely, so every
  -- read, write and socket room derived from it is closed in one place. A
  -- floor the owner has closed or paused does the same, through the same
  -- join: it is a different act by a different person, but what it means to
  -- everyone standing on the floor is identical, and doing it here rather
  -- than in each route is why there is nothing to forget.
  LEFT JOIN businesses b
         ON b.id = ub.business_id AND b.is_active AND b.closed_at IS NULL
      WHERE s.token_hash = $1 AND s.expires_at > now() AND u.is_active
   GROUP BY s.id, s.last_seen_at, u.id, u.email, u.display_name, u.is_platform_owner,
            u.must_change_password`,
    [sha256(token)],
  );
  const row = rows[0];
  if (!row) return null;

  // Keep an active session alive without writing on every single request.
  if (Date.now() - new Date(row.last_seen_at).getTime() > 60 * 60 * 1000) {
    await q(
      `UPDATE sessions
          SET last_seen_at = now(), expires_at = now() + ($2 || ' days')::interval
        WHERE id = $1`,
      [row.session_id, String(SESSION_DAYS)],
    ).catch(() => {});
  }

  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    isPlatformOwner: row.is_platform_owner,
    // Set when somebody else chose this account's password — at hand-over
    // and after a reset. While it is true the API refuses everything but
    // signing out and setting a new one, so it is a gate rather than a hint
    // the screen can be talked out of.
    mustChangePassword: row.must_change_password === true,
    businessIds: row.business_ids,
    roles: row.roles ?? {},      // business_id -> 'owner' | 'reviewer'
  };
}

// ---------------------------------------------------------------- login

// The brute-force throttle. It lives in Postgres, not in this process.
//
// It used to be a Map, and that failed in the two places that matter.
// Restart the backend and every counter was forgotten, so whoever was
// guessing got a fresh ten attempts — on a host that sleeps and wakes, that
// is several times a day, not a theoretical case. And a second instance
// counted separately, so two of them meant twenty attempts. The database is
// the one thing every instance already shares and that a restart does not
// clear, which is the same reason sessions live there.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 10;

// Email and IP together. On IP alone one shared office connection locks
// everybody out; on email alone anybody can lock anybody else out by failing
// ten times against their address. The pair costs an attacker either a new
// address or a new network.
const keyFor = (email, ip) => [String(email ?? '').toLowerCase(), String(ip ?? 'unknown')];

/** Throws 429 while this email-and-IP pair is inside a full window. */
export async function checkThrottle(email, ip) {
  const [who, from] = keyFor(email, ip);
  const { rows } = await q(
    `SELECT count, first_at FROM login_attempts
      WHERE email = $1 AND ip = $2 AND first_at > now() - ($3 || ' milliseconds')::interval`,
    [who, from, WINDOW_MS],
  );
  const record = rows[0];
  if (!record || record.count < MAX_ATTEMPTS) return;
  const elapsed = Date.now() - new Date(record.first_at).getTime();
  const retryIn = Math.max(1, Math.ceil((WINDOW_MS - elapsed) / 1000));
  throw new HttpError(429, `too many sign-in attempts — try again in ${retryIn}s`);
}

/**
 * One more failure against this pair.
 *
 * The window runs from the FIRST failure, not the last, so a steady drip
 * cannot hold the lock open for ever: once fifteen minutes are up the row is
 * reset rather than incremented, which the `first_at` test in the upsert is
 * doing. Two instances racing here both land on the same row because
 * `(email, ip)` is unique, so the count is the real total.
 */
export async function noteFailure(email, ip) {
  const [who, from] = keyFor(email, ip);
  await q(
    `INSERT INTO login_attempts (email, ip) VALUES ($1, $2)
     ON CONFLICT (email, ip) DO UPDATE
       SET count = CASE
             WHEN login_attempts.first_at > now() - ($3 || ' milliseconds')::interval
             THEN login_attempts.count + 1
             ELSE 1
           END,
           first_at = CASE
             WHEN login_attempts.first_at > now() - ($3 || ' milliseconds')::interval
             THEN login_attempts.first_at
             ELSE now()
           END,
           last_at = now()`,
    [who, from, WINDOW_MS],
  );
}

/** A successful sign-in wipes the slate for that pair. */
export async function clearThrottle(email, ip) {
  const [who, from] = keyFor(email, ip);
  await q(`DELETE FROM login_attempts WHERE email = $1 AND ip = $2`, [who, from]);
  // Nothing else sweeps this table, and a row outside its window is dead
  // weight, so each successful sign-in takes a few of them with it. Cheap,
  // bounded, and it needs no scheduler on a host that may not have one.
  await q(
    `DELETE FROM login_attempts
      WHERE id IN (
        SELECT id FROM login_attempts
         WHERE first_at < now() - ($1 || ' milliseconds')::interval
         LIMIT 100)`,
    [WINDOW_MS],
  );
}

export async function findUserByEmail(email) {
  const { rows } = await q(
    `SELECT id, email, display_name, password_hash, is_active
       FROM users WHERE lower(email) = lower($1)`,
    [String(email ?? '')],
  );
  return rows[0] ?? null;
}

// Cost-matched decoy so a wrong email and a wrong password take the same time.
const DECOY_HASH = 'scrypt$16384$8$1$' +
  Buffer.alloc(16).toString('base64') + '$' + Buffer.alloc(64).toString('base64');

export async function authenticate(email, password, { ip } = {}) {
  // All three of these now talk to the database, so all three are awaited.
  // A missing await here would throttle nothing at all and look fine.
  await checkThrottle(email, ip);
  const user = await findUserByEmail(email);
  const ok = await verifyPassword(String(password ?? ''), user?.password_hash ?? DECOY_HASH);
  if (!user || !ok || !user.is_active) {
    await noteFailure(email, ip);
    throw new HttpError(401, 'that email and password do not match an account');
  }
  await clearThrottle(email, ip);
  await q('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
  return user;
}

// ----------------------------------------------------------- middleware

/** Attaches req.user, or 401s. Every /api route except /api/auth and health. */
export function requireUser(req, _res, next) {
  resolveSession(readCookie(req.headers.cookie, COOKIE_NAME))
    .then((user) => {
      if (!user) return next(new HttpError(401, 'sign in to continue'));
      req.user = user;
      next();
    })
    .catch(next);
}

/** What this user is inside one business, or null if they are not in it. */
export function roleFor(user, businessId) {
  return user.roles?.[businessId] ?? null;
}

/**
 * Guard for the things only a business owner may do. A reviewer reads the
 * floor and decides on drafts; switching a desk off is an owner's call.
 */
export function requireOwner(user, businessId) {
  const role = roleFor(user, businessId);
  if (!role) throw new HttpError(404, 'not found');
  if (role !== 'owner') {
    throw new HttpError(403, 'only an owner can do that — you are a reviewer here');
  }
  return role;
}

/** Guard for the platform portal: running the deployment, not a tenant. */
export function requirePlatformOwner(req, _res, next) {
  requireUser(req, _res, (err) => {
    if (err) return next(err);
    if (!req.user?.isPlatformOwner) {
      return next(new HttpError(403, 'this is the platform operator area'));
    }
    next();
  });
}

/**
 * Tenant scope for an authenticated request. `requested` is what the UI asked
 * for; what comes back is always limited to the user's own businesses, so a
 * crafted business_id cannot widen it.
 */
export function scopeFor(user, requested) {
  const allowed = user.businessIds ?? [];
  if (!allowed.length) throw new HttpError(403, 'this account has no businesses yet');
  if (requested == null || requested === 'all') return allowed;
  assertUuid(requested, 'business_id');
  if (!allowed.includes(requested)) throw new HttpError(403, 'not your business');
  return [requested];
}

// ------------------------------------------------- operator-side helpers

/**
 * Make an account.
 *
 * `runner` lets a caller hand in a transaction client, so opening a floor
 * and creating the person who runs it either both happen or neither does —
 * a floor with no way in, and an account granted on a floor that rolled
 * back, are both worse than the whole thing failing.
 */
export async function createUser({ email, password, displayName }, runner = null) {
  const run = runner ? (text, params) => runner.query(text, params) : q;
  const normalised = String(email ?? '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalised)) {
    throw new HttpError(400, 'a valid email is required');
  }
  const passwordHash = await hashPassword(password);
  // A duplicate email raises 23505 on users_email_lower_idx; the caller turns
  // that into a readable message rather than swallowing it here.
  const { rows } = await run(
    `INSERT INTO users (email, password_hash, display_name)
     VALUES ($1, $2, $3)
     RETURNING id, email, display_name`,
    // `??` alone was wrong here: the portal's form posts display_name as an
    // empty string when nobody typed one, and '' is not nullish — so every
    // account made there got a blank name, which the profile card then
    // printed as an empty "Owner" that reads like a failed fetch. Falling
    // back on anything blank, not only on absent, is what makes the name a
    // name.
    [normalised, passwordHash,
      String(displayName ?? '').trim() || normalised.split('@')[0]],
  );
  return rows[0];
}

export async function setPlatformOwner(userId, value = true) {
  await q('UPDATE users SET is_platform_owner = $2 WHERE id = $1', [userId, value]);
}

export async function grantBusiness(userId, businessId, role = 'reviewer', runner = null) {
  const run = runner ? (text, params) => runner.query(text, params) : q;
  await run(
    `INSERT INTO user_businesses (user_id, business_id, role)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id, business_id) DO UPDATE SET role = EXCLUDED.role`,
    [userId, businessId, role],
  );
}

/**
 * Take a person off a floor. Answers whether there was anything to take: the
 * operator asking to revoke a grant that is not there should be told so,
 * rather than getting an ok that did nothing.
 *
 * Every read, write and socket room is derived from `user_businesses` through
 * `resolveSession()`, which runs per request — so deleting the row closes the
 * REST side on the very next call. The socket is the half that does not
 * notice, because it resolved its user once at connect; `dropSessions()` and
 * the disconnect in server.js are what close that.
 */
export async function revokeBusiness(userId, businessId) {
  const { rowCount } = await q(
    `DELETE FROM user_businesses WHERE user_id = $1 AND business_id = $2`,
    [userId, businessId],
  );
  return rowCount > 0;
}

/**
 * Switch an account off, or back on. `resolveSession()` joins on `u.is_active`,
 * so an account switched off cannot resolve a session at all — it is locked
 * out of everything in one column rather than per business.
 */
export async function setUserActive(userId, value) {
  const { rows } = await q(
    `UPDATE users SET is_active = $2 WHERE id = $1
     RETURNING id, email, display_name, is_active, is_platform_owner`,
    [userId, value],
  );
  return rows[0] ?? null;
}

/**
 * End every session this account holds. Revoking access has to do this, not
 * just delete the grant: a cookie that still resolves is a dashboard that
 * keeps working until it expires, and `expires_at` is days away.
 */
export async function dropSessions(userId) {
  const { rowCount } = await q('DELETE FROM sessions WHERE user_id = $1', [userId]);
  return rowCount;
}

/** Housekeeping: drop rows for sessions that have already lapsed. */
export async function purgeExpiredSessions() {
  const { rowCount } = await q('DELETE FROM sessions WHERE expires_at < now()');
  return rowCount;
}
