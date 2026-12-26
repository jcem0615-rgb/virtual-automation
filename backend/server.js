// Virtual Office backend: REST for the dashboard and for n8n, plus a Socket.io
// fan-out driven entirely by Postgres NOTIFY. No route emits a socket event by
// hand — it writes the row, the trigger notifies, and the LISTEN handler below
// broadcasts whatever the database actually committed.
//
// Everything under /api (bar /api/health and /api/auth/*) needs a signed-in
// user, and the businesses that user belongs to are the only scope any query
// can run in. /api/internal/* is for n8n and carries a shared token instead.
import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';
import cors from 'cors';
import { securityHeaders } from './security.js';
import { sweepRetention, describePolicy } from './retention.js';
import { Server as SocketServer } from 'socket.io';
import {
  q, tx, listen, closePool, assertReachable, describeSsl,
  explainConnectionError,
  HttpError, assertUuid, businessClause,
} from './db.js';
import {
  encryptCredentials, decryptCredentials, describeCredentials,
  missingCredentials, REQUIRED_CREDENTIALS, credentialsKeyIsSet,
} from './secrets.js';
import {
  BUSINESS_LINES, BUSINESS_TYPES, businessLine, titlesFor, codeFromName,
} from './business-lines.js';
import {
  authorizable, authorizeUrl, exchangeCode, newState, redirectUri, PLATFORM_NAME,
} from './oauth.js';
import { registerCommerce } from './commerce.js';
import { registerUploads } from './uploads.js';
import { registerNotes } from './notes.js';
import { registerCustomers } from './customers.js';
import { registerMemory, readMemory, rememberRejection } from './memory.js';
import { registerSetup } from './setup.js';
import { runDesk, modelConfigured, describeModel } from './desks.js';
import { sendApproval, describeSenders } from './senders.js';
import { registerLive } from './live.js';
import {
  COOKIE_NAME, readCookie, resolveSession, requireUser, scopeFor,
  authenticate, createSession, destroySession, setSessionCookie,
  clearSessionCookie, secretsMatch,
  roleFor, requireOwner, requirePlatformOwner, createUser, grantBusiness,
  revokeBusiness, setUserActive, dropSessions,
  hashPassword, verifyPassword, destroyOtherSessions,
  checkThrottle, noteFailure,
} from './auth.js';

const PORT = Number(process.env.PORT ?? 4000);

// Where this is running decides what it is. On a host that keeps a process
// alive it is a server: it opens a port, holds a LISTEN connection and pushes
// every change down a socket, which is the app as designed. On a serverless
// host there is no process to hold any of that between requests, so the same
// file is only the Express app — it is exported, nothing is opened, and the
// dashboard asks for changes instead of being told about them.
//
// That is a real loss and it is worth naming: the queue updates a few seconds
// late instead of the instant the row commits. Everything else is identical,
// because the database was always the source of truth — the socket only ever
// carried the news. Nothing here is a second code path for writes.
export const SERVERLESS = process.env.SERVERLESS === 'true' || Boolean(process.env.VERCEL);
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN ?? 'dev-internal-token';
const N8N_RETRY_WEBHOOK_URL = process.env.N8N_RETRY_WEBHOOK_URL ?? '';
const N8N_DISPATCH_WEBHOOK_URL = process.env.N8N_DISPATCH_WEBHOOK_URL ?? '';
const N8N_POST_SYNC_WEBHOOK_URL = process.env.N8N_POST_SYNC_WEBHOOK_URL ?? '';
const N8N_PRODUCT_SYNC_WEBHOOK_URL = process.env.N8N_PRODUCT_SYNC_WEBHOOK_URL ?? '';
const N8N_CHAT_WEBHOOK_URL = process.env.N8N_CHAT_WEBHOOK_URL ?? '';
const N8N_LIVE_WEBHOOK_URL = process.env.N8N_LIVE_WEBHOOK_URL ?? '';
const N8N_MARKETING_WEBHOOK_URL = process.env.N8N_MARKETING_WEBHOOK_URL ?? '';

const app = express();

// Behind nginx or any TLS terminator, so secure cookies and client IPs work.
//
// This is not cosmetic and the value matters more than whether it is set.
// `req.ip` is what the sign-in throttle counts failures against, and
// `X-Forwarded-For` is a header the *caller* can write — the proxy only
// appends to it. So:
//
//   unset      req.ip is the proxy's own address, every request looks like it
//              came from the same place, and the (email, ip) pair collapses
//              to the email alone — the "anybody can lock anybody out" case
//              the pair exists to avoid.
//   true       express trusts the whole chain and takes the LEFT-most entry,
//              which is the one the caller wrote. An attacker rotates it and
//              has no rate limit at all. Worse than unset, not better.
//   1          trust one hop: the address the proxy in front actually saw,
//              whatever the caller claimed before it. This is the one you want
//              behind exactly one proxy, which is Vercel, and nginx.
//
// TRUST_PROXY still overrides for a deployment with a different number of
// hops; set it to the count, not to `true`.
if (process.env.TRUST_PROXY) app.set('trust proxy', process.env.TRUST_PROXY);
else if (SERVERLESS) app.set('trust proxy', 1);

// First, so that a 404, a 500 and a refused upload all carry them too.
app.use(securityHeaders());

// Same-origin by default: in the container nginx serves the dashboard and
// proxies /api, so no cross-origin access is needed. Set CORS_ORIGIN only if
// you really do serve the UI from another host.
const corsOptions = process.env.CORS_ORIGIN
  ? { origin: process.env.CORS_ORIGIN.split(',').map((s) => s.trim()), credentials: true }
  : { origin: false };
app.use(cors(corsOptions));
// 1 MB is right for JSON and far too small for a photograph of a passport,
// so the one route that takes one is skipped here and parses itself with a
// larger cap. Raising the limit for everything instead would let any route
// be posted eight megabytes.
const bodyParser = express.json({ limit: '1mb' });
app.use((req, res, next) => (
  req.path === '/api/auth/forgot' ? next() : bodyParser(req, res, next)));
app.disable('x-powered-by');

const server = http.createServer(app);
const io = new SocketServer(server, { cors: corsOptions });

// ------------------------------------------------------------------ rooms
// A socket joins one room per business its user belongs to — never a global
// room, so an event can only reach sockets entitled to that tenant.

const roomFor = (businessId) => `biz:${businessId}`;

function broadcast(businessId, event, payload) {
  if (!businessId) return;
  io.to(roomFor(businessId)).emit(event, payload);
}

/**
 * Turf everyone off a floor that has just closed.
 *
 * `resolveSession()` re-reads the scope on every request, so REST shuts by
 * itself the moment `closed_at` is set — but a socket resolved its user once
 * at connect and is still sitting in this room, and would carry on receiving
 * the floor's events. Same hole as a revoked grant, same answer: disconnect,
 * and the dashboard reconnects into a scope that no longer has the floor in
 * it. Only this process's sockets, as ever; a second instance's drop on their
 * next reconnect, and serverless has none.
 */
function closeFloorSockets(businessId) {
  let dropped = 0;
  for (const socket of io.sockets.sockets.values()) {
    if (socket.rooms.has(roomFor(businessId))) { socket.disconnect(true); dropped += 1; }
  }
  return dropped;
}

// Socket.io carries the same session cookie as the REST calls.
io.use((socket, next) => {
  resolveSession(readCookie(socket.handshake.headers.cookie, COOKIE_NAME))
    .then((user) => {
      if (!user) return next(new Error('unauthorized'));
      socket.data.user = user;
      next();
    })
    .catch(() => next(new Error('unauthorized')));
});

function joinScope(socket, requested) {
  let scope;
  try {
    scope = scopeFor(socket.data.user, requested);
  } catch (err) {
    socket.emit('subscribed', { error: err.message });
    return;
  }
  for (const room of socket.rooms) {
    if (room !== socket.id) socket.leave(room);
  }
  for (const businessId of scope) socket.join(roomFor(businessId));
  socket.emit('subscribed', { businesses: scope });
}

io.on('connection', (socket) => {
  // Start subscribed to everything this user can see, so events arrive even
  // before the dashboard sends its first `subscribe`.
  joinScope(socket, 'all');
  socket.emit('hello', { user: { email: socket.data.user.email } });

  socket.on('subscribe', (raw) => {
    const requested = typeof raw === 'string' ? raw : raw?.businessId;
    joinScope(socket, requested ?? 'all');
  });
});

// ------------------------------------------------------------- SQL shapes

const AGENT_COLUMNS = `
  id, business_id, department, name, role_title, status,
  avatar_sprite_key, desk_x, desk_y, last_message, updated_at, removed_at`;

const APPROVAL_COLUMNS = `
  a.id, a.business_id, a.agent_id, a.status, a.payload_json, a.feedback,
  a.resolved_by, a.created_at, a.resolved_at,
  ag.name AS agent_name, ag.department AS agent_department`;

async function readAgents(scope) {
  const where = businessClause(scope);
  const { rows } = await q(
    `SELECT ${AGENT_COLUMNS},
            COALESCE((
              SELECT json_agg(json_build_object(
                       'key', c.skill_key, 'name', c.name,
                       'summary', c.summary, 'enabled', s.enabled)
                     ORDER BY c.sort)
                FROM agent_skills s
                JOIN skill_catalogue c
                  ON c.skill_key = s.skill_key AND c.department = agents.department
               WHERE s.agent_id = agents.id
            ), '[]') AS skills
       FROM agents
      WHERE ${where.sql} AND removed_at IS NULL
      ORDER BY business_id, desk_y, desk_x`,
    where.params,
  );
  return rows;
}

/** What this desk is currently asked to do. n8n builds its prompt from this. */
async function readEnabledSkills(agentId) {
  const { rows } = await q(
    `SELECT c.skill_key AS key, c.name, c.summary
       FROM agent_skills s
       JOIN agents a ON a.id = s.agent_id
       JOIN skill_catalogue c
         ON c.skill_key = s.skill_key AND c.department = a.department
      WHERE s.agent_id = $1 AND s.enabled
      ORDER BY c.sort`,
    [agentId],
  );
  return rows;
}

async function readAgent(id) {
  assertUuid(id, 'agent_id');
  const { rows } = await q(
    `SELECT ${AGENT_COLUMNS},
            COALESCE((
              SELECT json_agg(json_build_object(
                       'key', c.skill_key, 'name', c.name,
                       'summary', c.summary, 'enabled', s.enabled)
                     ORDER BY c.sort)
                FROM agent_skills s
                JOIN skill_catalogue c
                  ON c.skill_key = s.skill_key AND c.department = agents.department
               WHERE s.agent_id = agents.id
            ), '[]') AS skills
       FROM agents WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

async function readApprovals(scope, { status, limit = 100 } = {}) {
  const where = businessClause(scope, { column: 'a.business_id' });
  const params = [...where.params];
  let statusSql = '';
  if (status && status !== 'ALL') {
    params.push(status);
    statusSql = ` AND a.status = $${params.length}`;
  }
  params.push(Math.min(Number(limit) || 100, 500));
  const { rows } = await q(
    `SELECT ${APPROVAL_COLUMNS}
       FROM approvals a JOIN agents ag ON ag.id = a.agent_id
      WHERE ${where.sql}${statusSql}
      ORDER BY a.created_at DESC
      LIMIT $${params.length}`,
    params,
  );
  return rows;
}

async function readApproval(id) {
  assertUuid(id, 'approval_id');
  const { rows } = await q(
    `SELECT ${APPROVAL_COLUMNS}
       FROM approvals a JOIN agents ag ON ag.id = a.agent_id
      WHERE a.id = $1`, [id]);
  return rows[0] ?? null;
}

const LOG_COLUMNS = `
  l.id, l.business_id, l.agent_id, l.approval_id, l.action,
  l.actor, l.detail, l.created_at, ag.name AS agent_name`;

async function readLogs(scope, limit = 50) {
  const where = businessClause(scope, { column: 'l.business_id' });
  const params = [...where.params, Math.min(Number(limit) || 50, 200)];
  const { rows } = await q(
    `SELECT ${LOG_COLUMNS}
       FROM action_logs l LEFT JOIN agents ag ON ag.id = l.agent_id
      WHERE ${where.sql}
      ORDER BY l.created_at DESC, l.id DESC
      LIMIT $${params.length}`,
    params,
  );
  return rows;
}

async function readLog(id) {
  const { rows } = await q(
    `SELECT ${LOG_COLUMNS}
       FROM action_logs l LEFT JOIN agents ag ON ag.id = l.agent_id
      WHERE l.id = $1`, [id]);
  return rows[0] ?? null;
}

/** Confirm a row belongs to a business the signed-in user may touch. */
function assertInScope(user, businessId) {
  if (!(user.businessIds ?? []).includes(businessId)) {
    throw new HttpError(404, 'not found');
  }
}

// ------------------------------------------------------------- write paths

function logAction(client, { businessId, agentId, approvalId, action, actor, actorUserId, detail }) {
  return client.query(
    `INSERT INTO action_logs
       (business_id, agent_id, approval_id, action, actor, actor_user_id, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [businessId, agentId ?? null, approvalId ?? null, action,
     actor ?? 'system', actorUserId ?? null, JSON.stringify(detail ?? {})],
  );
}

/**
 * The only way an agent's status moves as a side effect of something else.
 * PAUSED always wins: a paused agent is never dragged out of PAUSED here, so
 * approve / reject / retry cannot restart a desk a human switched off.
 */
async function settleAgent(client, { agentId, businessId, status, message = null }) {
  const { rows } = await client.query(
    `UPDATE agents SET status = $3, last_message = $4
      WHERE id = $1 AND business_id = $2 AND status <> 'PAUSED'
      RETURNING ${AGENT_COLUMNS}`,
    [agentId, businessId, status, message],
  );
  return rows[0] ?? null;  // null means the agent is paused — caller must cope
}

async function callWebhook(url, body, label) {
  if (!url) {
    console.warn(`[n8n] ${label} skipped: no webhook url configured`);
    return { ok: false, skipped: true };
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) console.error(`[n8n] ${label} -> HTTP ${res.status}`);
    return { ok: res.ok, status: res.status };
  } catch (err) {
    console.error(`[n8n] ${label} failed:`, err.message);
    return { ok: false, error: err.message };
  }
}

const wrap = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

/**
 * The check every /api/internal/* write makes before it writes: a suspended
 * business is closed to n8n the same way a paused agent is, so a run against
 * one aborts with 423 instead of quietly filing work nobody can act on.
 * Returns the body to send back, or null when the floor is open.
 */
/**
 * A floor is open when the operator has not suspended it AND its owner has
 * not closed or paused it. Two different people, two different columns, one
 * answer to "can anything happen here" — written once because the places
 * that ask are spread across this file and the next one to be added would
 * otherwise check only the half that existed when it was written.
 */
const FLOOR_OPEN = 'b.is_active AND b.closed_at IS NULL';

/** The 423 body for a floor that is shut, saying which way it is shut. */
const shutBody = (row) => (row?.closed_at
  ? { ok: false, status: 'CLOSED',
      error: row.closed_reason === 'paused'
        ? 'this office is paused — abort this run'
        : 'this office is closed — abort this run' }
  : { ok: false, status: 'SUSPENDED',
      error: 'this business is suspended — abort this run' });

async function internalGate(businessId) {
  const { rows } = await q(
    `SELECT is_active, closed_at, closed_reason FROM businesses WHERE id = $1`, [businessId]);
  if (!rows[0]) throw new HttpError(404, 'business not found');
  // A floor the owner closed or paused is shut to n8n for the same reason a
  // suspended one is, and says so in the same shape so a run aborts rather
  // than filing work onto a floor nobody can reach.
  if (rows[0].closed_at) {
    return { ok: false, status: 'CLOSED',
      error: rows[0].closed_reason === 'paused'
        ? 'this office is paused — abort this run'
        : 'this office is closed — abort this run' };
  }
  if (rows[0].is_active) return null;
  return { ok: false, status: 'SUSPENDED',
    error: 'this business is suspended — abort this run' };
}

// ------------------------------------------------------- approval types
// Every kind of outbound work says in one place which workflow sends it,
// what that workflow needs handed to it, and how to put the rows back if it
// is turned down or nothing picks the job up. The gate itself — PENDING ->
// APPROVED, one guarded UPDATE — is the same for all of them, so it lives in
// the two routes below and nowhere else.
//
// A handler is { webhook, label, enrich, onDispatchFailed, onRejected }:
//   webhook()                 which n8n webhook to post to
//   enrich(payload)           extra fields that workflow needs
//   onDispatchFailed(payload) nothing took the job: stop showing 'sending'
//   onRejected(payload, fb)   a human said no; returns what to tell them
// A kind with an onRejected is not replayed through the model, because there
// is nothing to revise — the answer was no.
const approvalTypes = new Map();

function registerApprovalType(type, handler) {
  approvalTypes.set(type, handler);
}

const handlerFor = (payload) => approvalTypes.get(payload?.type) ?? null;

// ----------------------------------------------------------------- auth

app.get('/api/health', wrap(async (_req, res) => {
  const { rows } = await q('SELECT now() AS now');
  res.json({ ok: true, now: rows[0].now, listening: listenerReady });
}));

app.post('/api/auth/login', wrap(async (req, res) => {
  const { email, password } = req.body ?? {};
  const user = await authenticate(email, password, { ip: req.ip });
  const token = await createSession(user.id, {
    userAgent: req.get('user-agent'),
    ip: req.ip,
  });
  setSessionCookie(res, token);
  const session = await resolveSession(token);
  res.json({ ok: true, user: publicUser(session) });
}));

app.post('/api/auth/logout', wrap(async (req, res) => {
  await destroySession(readCookie(req.headers.cookie, COOKIE_NAME));
  clearSessionCookie(res);
  res.json({ ok: true });
}));

/**
 * Change your own password.
 *
 * This app had no way to do it: `scripts/reset-password.js` needs a shell,
 * and a serverless deployment has none — so on Vercel a forgotten or shared
 * password meant somebody with database access, every time. That is the gap
 * this closes, and it closes it for every account rather than only the
 * operator's.
 *
 * Three things hold it up.
 *
 * **The current password is required**, which is what stops a stolen cookie
 * from being turned into a permanent takeover: a session alone is not enough
 * to lock the real owner out.
 *
 * **Every other session is dropped**, because the point of changing a
 * password is usually that somebody else may have had it. The cookie making
 * the request survives — signing yourself out of the tab you are typing in
 * reads as a failure.
 *
 * **The rules are `hashPassword()`'s**, not a second copy here, so the
 * ten-character minimum is enforced in one place and a change made from this
 * screen is held to exactly what `create-user.js` holds a new account to.
 *
 * It writes no `action_logs` row, and that is a real gap rather than an
 * oversight: `business_id` is NOT NULL there and the platform operator holds
 * no business, so the one account most worth logging is the one that cannot
 * be. Giving this its own table, or making that column nullable, is the fix
 * when somebody wants it.
 */
app.post('/api/auth/password', wrap(async (req, res) => {
  const token = readCookie(req.headers.cookie, COOKIE_NAME);
  const user = await resolveSession(token);
  if (!user) throw new HttpError(401, 'sign in to continue');

  const current = String(req.body?.current_password ?? '');
  const next = String(req.body?.new_password ?? '');
  if (!current) throw new HttpError(400, 'your current password is required');

  // Read the hash straight from the row rather than from the session, which
  // does not carry it.
  const { rows } = await q('SELECT password_hash FROM users WHERE id = $1', [user.id]);
  if (!rows[0]) throw new HttpError(401, 'sign in to continue');
  if (!(await verifyPassword(current, rows[0].password_hash))) {
    throw new HttpError(403, 'that is not your current password');
  }
  if (current === next) {
    throw new HttpError(400, 'that is the password you already have');
  }

  // hashPassword() is the one place the rules live; a short password is
  // refused here with its own words.
  const hash = await hashPassword(next);
  // Clearing the flag is the whole point of the forced change: without it
  // the account sets a password it chose and is still refused everywhere,
  // which is a locked-out account rather than a secured one.
  await q(`UPDATE users SET password_hash = $1, must_change_password = false
            WHERE id = $2`, [hash, user.id]);

  // Everything else signed in as this account is turned out, but not the
  // cookie that asked.
  await destroyOtherSessions(user.id, token);

  res.json({ ok: true, changed: true });
}));

/**
 * "I have forgotten my password."
 *
 * Raised by somebody who by definition cannot sign in, so it is one of the
 * three unauthenticated routes in the app — and that shapes all of it.
 *
 * **It answers the same whatever you type.** An address with an account and
 * one without get the identical reply, because a form that says "no such
 * account" is a way to find out who has one. Nothing is revealed and
 * nothing is sent; the operator is the one who finds out.
 *
 * **It takes a photograph of an identity document**, because the operator
 * has to decide whether the person asking really runs that business, and an
 * email address alone is not evidence of anything. The bytes go in the
 * database rather than `uploads/`: an upload there is readable by anyone
 * who knows its name, deliberately, since marketplaces fetch product photos
 * over plain HTTP with no session. That is right for a picture of a breaker
 * and wrong for somebody's passport. Here only the operator can read it,
 * and resolving the request deletes it — they keep a record that they
 * checked an ID, not the ID.
 *
 * **It is throttled on the same table as sign-in**, because a form that
 * anyone can post to is a way to fill the operator's queue with rubbish, or
 * to fill the database with images.
 */
app.post('/api/auth/forgot',
  // The rest of the API takes 1 MB, which is right for JSON and far too
  // small for a photograph of a passport. This route gets its own parser so
  // the cap is ours to explain rather than express's to reject as a 500.
  express.json({ limit: '8mb' }),
  wrap(async (req, res) => {
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  const note = String(req.body?.note ?? '').trim().slice(0, 1000);
  const idKind = String(req.body?.id_kind ?? '').trim().slice(0, 60);
  const image = String(req.body?.id_image ?? '');

  // Same answer every time, decided before anything is looked up.
  const answered = () => res.json({
    ok: true,
    filed: true,
    message: 'If that address has an account, the platform operator has your '
      + 'request and will be in touch. They check the ID themselves — nothing '
      + 'is sent by email.',
  });

  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new HttpError(400, 'a valid email is required');
  }

  // Ten a quarter-hour from one address and IP, the same ceiling sign-in
  // has and on the same table, so a flood cannot reach the operator.
  const locked = await checkThrottle(`forgot:${email}`, req.ip);
  if (locked) {
    throw new HttpError(429, 'too many requests — wait a few minutes and try again');
  }
  await noteFailure(`forgot:${email}`, req.ip);

  // A data URL from a file input, capped so the column cannot be used as
  // free storage. 6 MB of base64 is roughly a 4.5 MB photograph.
  let bytes = null;
  let mime = null;
  if (image) {
    if (image.length > 6_000_000) {
      throw new HttpError(413, 'that picture is too large — under 4 MB please');
    }
    const match = /^data:(image\/(?:png|jpe?g|webp|heic));base64,(.+)$/i.exec(image);
    if (!match) throw new HttpError(400, 'the ID must be a PNG, JPEG or WebP picture');
    mime = match[1].toLowerCase();
    bytes = Buffer.from(match[2], 'base64');
    if (!bytes.length) throw new HttpError(400, 'that picture did not arrive');
  }

  const { rows: found } = await q(
    'SELECT id FROM users WHERE lower(email) = $1 AND is_active', [email]);

  // Filed either way, so the timing and the answer do not differ. A request
  // for an address with no account is still recorded: the operator wants to
  // know somebody is trying, and it is the only place that would show it.
  await q(
    `INSERT INTO password_reset_requests
       (email, user_id, note, id_kind, id_image, id_mime, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [email, found[0]?.id ?? null, note || null, idKind || null, bytes, mime,
     String(req.ip ?? '').slice(0, 60)],
  );
  answered();
  }));

app.get('/api/auth/me', wrap(async (req, res) => {
  const user = await resolveSession(readCookie(req.headers.cookie, COOKIE_NAME));
  if (!user) throw new HttpError(401, 'sign in to continue');
  res.json({ user: publicUser(user), businesses: await readBusinesses(user) });
}));

function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    isPlatformOwner: user.isPlatformOwner === true,
    mustChangePassword: user.mustChangePassword === true,
    roles: user.roles ?? {},
  };
}

/**
 * Open a floor: the row, its ten desks with their skills, its payment rules,
 * and the role titles that suit the trade. Both the owner's "add a business"
 * and the operator's portal come through here, so every office is laid out
 * and provisioned the same way whoever asked for it.
 */
/**
 * Which desks a new floor should start with, as the request asked for them.
 *
 * Returns null for "all of them", which is what an older caller that sends
 * nothing gets. A named list is checked against the roster, because a typo
 * here would silently open a floor missing a desk nobody noticed.
 */
async function departmentsFrom(body) {
  const asked = body?.departments;
  if (asked === undefined || asked === null) return null;
  if (!Array.isArray(asked) || !asked.length) {
    throw new HttpError(400, 'pick at least one desk for the floor');
  }
  const { rows } = await q('SELECT department FROM agent_roster()');
  const known = new Set(rows.map((r) => r.department));
  const chosen = [...new Set(asked.map((d) => String(d)))];
  const unknown = chosen.filter((d) => !known.has(d));
  if (unknown.length) {
    throw new HttpError(400, `not a desk: ${unknown.join(', ')}`);
  }
  return chosen;
}

/**
 * Open a floor.
 *
 * `departments` is which desks it starts with. Leave it out and it gets all
 * eleven, which is what every floor used to get. Name a subset and the rest
 * are provisioned and then taken straight back off — not skipped, *removed*,
 * through the same `removed_at` the Desks panel uses. That is deliberate:
 * the row, its skills and its place on the floor all exist, so putting a
 * desk on later is `POST /api/agents` giving back the desk that left rather
 * than inventing a new one.
 */
async function openFloor(client, {
  code, name, businessType, timezone, currency, createdBy, departments = null,
}) {
  const { rows } = await client.query(
    `INSERT INTO businesses (code, name, business_type, timezone, currency, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, code, name, business_type, timezone, currency, is_active, created_at`,
    [code, name, businessType, timezone, currency, createdBy],
  );
  const business = rows[0];
  await client.query('SELECT provision_business_agents($1)', [business.id]);

  // Every floor has a bill from the moment it opens, so its owner never sees
  // a blank where the subscription should be.
  await client.query(
    'INSERT INTO subscriptions (business_id) VALUES ($1) ON CONFLICT DO NOTHING',
    [business.id],
  );

  if (departments) {
    const { rowCount } = await client.query(
      `UPDATE agents SET removed_at = now()
        WHERE business_id = $1 AND department <> ALL($2::text[])`,
      [business.id, departments],
    );
    if (rowCount) {
      await logAction(client, {
        businessId: business.id,
        action: 'DESKS_CHOSEN',
        actor: 'system',
        detail: { kept: departments, taken_off: rowCount },
      });
    }
  }

  // Same desks, named for the trade. The departments do not change, so every
  // rule, workflow and filter that keys off a department still works.
  const titles = titlesFor(businessType);
  for (const [department, title] of Object.entries(titles)) {
    await client.query(
      `UPDATE agents SET role_title = $3, name = $3
        WHERE business_id = $1 AND department = $2`,
      [business.id, department, title],
    );
  }
  return business;
}

/**
 * Who owns a floor: the accounts holding `role = 'owner'` on it.
 *
 * A business has a name, a trade and a person answerable for it, and until
 * now only the first two were ever on screen. This is not tenant content —
 * it is who the account belongs to, which the operator already reads in full
 * on `GET /api/platform/users` — so both the portal and the floor's own
 * dashboard may show it. A deactivated account is left out: it cannot sign in,
 * so naming it as the owner would point at a door that does not open.
 */
async function ownersOf(businessIds) {
  if (!businessIds?.length) return {};
  const { rows } = await q(
    `SELECT ub.business_id, u.display_name, u.email
       FROM user_businesses ub
       JOIN users u ON u.id = ub.user_id
      WHERE ub.role = 'owner' AND u.is_active
        AND ub.business_id = ANY($1::uuid[])
      ORDER BY u.created_at, u.email`,
    [businessIds],
  );
  const byBusiness = {};
  for (const row of rows) {
    (byBusiness[row.business_id] ??= []).push({
      name: row.display_name, email: row.email,
    });
  }
  return byBusiness;
}

async function readBusinesses(user) {
  // The tenant key on this table is `id`, not `business_id`.
  const where = businessClause(user.businessIds ?? [], { column: 'id' });
  const { rows } = await q(
    `SELECT id, code, name, business_type, timezone, currency, created_at
       FROM businesses
      WHERE ${where.sql} AND is_active ORDER BY name`,
    where.params,
  );
  const owners = await ownersOf(rows.map((b) => b.id));
  // The label beside the key, so the dashboard and the portal print the same
  // words for a trade rather than each keeping their own copy of the list.
  return rows.map((b) => ({
    ...b,
    role: roleFor(user, b.id),
    line: businessLine(b.business_type),
    owners: owners[b.id] ?? [],
  }));
}

/**
 * A temporary password gets you exactly one thing: the screen that changes
 * it.
 *
 * The operator chooses the password when they hand a floor over and again
 * when they reset one, so in both cases somebody other than the account
 * holder has known it. Until it is changed the account can sign in, read
 * who it is, sign out, and set a new password — and nothing else.
 *
 * This is a middleware rather than a check in the dashboard because a flag
 * the screen respects is not a gate. `/api/auth/*` is deliberately outside
 * it: that is where the change itself lives, and locking somebody out of
 * the one route that would free them is a loop.
 */
app.use('/api', wrap(async (req, res, next) => {
  if (req.path.startsWith('/auth/') || req.path === '/health'
      || req.path.startsWith('/internal/')) return next();
  const user = await resolveSession(readCookie(req.headers.cookie, COOKIE_NAME));
  if (user?.mustChangePassword) {
    throw new HttpError(403, 'set your own password before going on',
      'must_change_password');
  }
  return next();
}));

// Everything below needs a session.
app.use('/api/businesses', requireUser);
app.use('/api/subscription', requireUser);
app.use('/api/agents', requireUser);
app.use('/api/departments', requireUser);
app.use('/api/approvals', requireUser);
app.use('/api/action-logs', requireUser);
app.use('/api/state', requireUser);

// ------------------------------------------------------------ public REST

/**
 * Open another office. An owner of one floor may start another — a second
 * line of business is their decision, not the platform operator's — and they
 * own what they opened. The new floor is a tenant like any other: its own
 * desks, its own catalogue, its own accounts, and nothing of it visible from
 * the floor it was started from except that the same person can switch to it.
 *
 * The platform operator still sees it in the portal, because watching every
 * floor is that account's job; it still cannot read a word of its work.
 */
/**
 * What this floor pays. An **owner's** read and nobody else's.
 *
 * A reviewer approves drafts; what the office is billed is not their
 * business, and hiding it in the UI would not be the enforcement — this
 * route is. Another floor cannot reach it at all, because the id is checked
 * against the caller's own memberships before anything is selected.
 *
 * Read-only on purpose: the operator sets the figures, the owner sees them.
 */
app.get('/api/subscription', wrap(async (req, res) => {
  const businessId = assertUuid(req.query.business_id, 'business_id');
  assertInScope(req.user, businessId);
  await requireOwner(req.user, businessId);

  const { rows } = await q(
    `SELECT s.plan, s.status, s.monthly_price, s.renews_on, s.started_on, s.note,
            b.currency, b.name AS business_name
       FROM subscriptions s
       JOIN businesses b ON b.id = s.business_id
      WHERE s.business_id = $1`,
    [businessId],
  );
  const row = rows[0];
  if (!row) {
    // A floor opened before this table existed. Say so plainly rather than
    // showing a zero that looks like a figure somebody set.
    res.json({ ok: true, subscription: null });
    return;
  }
  res.json({
    ok: true,
    subscription: { ...row, monthly_price: Number(row.monthly_price) },
  });
}));

/**
 * Opening a floor is the platform operator's, and nobody else's.
 *
 * This used to be a tenant route: any account that was an owner somewhere
 * could start another office and was made its owner. That is self-service
 * business creation, and on a platform whose whole shape is "one operator
 * decides who gets a floor" it is the one hole in that — the operator would
 * find floors they had never opened, for trades they had never agreed, each
 * one billable and none of them theirs.
 *
 * The route stays rather than being deleted so an older dashboard gets a
 * sentence it can show, instead of a 404 that reads like a broken build.
 * `POST /api/platform/businesses` is where a floor is opened now, and it is
 * behind `requirePlatformOwner` with everything else in the portal.
 */
app.post('/api/businesses', wrap(async () => {
  throw new HttpError(403,
    'only the platform operator opens an office — ask them to add it for you');
}));

/**
 * Close an office, or pause what it costs — the owner's own two doors out,
 * and they lead to the same room.
 *
 * Opening a floor is the operator's; closing one is not. An owner shutting
 * their own shop is nothing like creating a business: it adds no floor, no
 * account and no bill, and the person doing it is the one it belongs to.
 *
 * **Nothing is deleted.** `closed_at` is a column, so every order, message,
 * product and note the floor ever had is still there — which is the whole
 * reason the button can say Delete without that being a lie waiting to be
 * discovered. What a close actually does is take the floor out of
 * `resolveSession()`'s join, exactly where a suspension already lives, so in
 * one place it leaves every read, every guarded write and every socket room
 * for everybody on it. `internalGate()` turns n8n away for the same reason.
 *
 * **It is one-way for the owner.** A closed floor is gone from their scope,
 * so there is no screen left for them to un-close it from; only the operator
 * sees it, in the portal, and only the operator brings it back. That is the
 * shape the operator asked for, and it is the honest one: if an owner could
 * undo it themselves the close would be a toggle rather than a decision.
 *
 * The two reasons differ only in what they say and what happens to the bill.
 * `paused` is "we are not trading this month" and the subscription goes
 * PAUSED, remembering what it was so resuming is exact rather than a guess
 * at ACTIVE on a floor that was on trial. `closed` is "we are done" and the
 * subscription is CANCELLED. Neither touches `is_active`: suspending is
 * still the operator's and the two must not be conflated.
 */
app.post('/api/businesses/:id/close', wrap(async (req, res) => {
  const businessId = assertUuid(req.params.id, 'business_id');
  assertInScope(req.user, businessId);
  requireOwner(req.user, businessId);

  const reason = req.body?.reason ?? 'closed';
  if (!['paused', 'closed'].includes(reason)) {
    throw new HttpError(400, 'reason must be paused or closed');
  }

  const { rows: found } = await q(
    'SELECT id, code, name, closed_at FROM businesses WHERE id = $1', [businessId]);
  const business = found[0];
  if (!business) throw new HttpError(404, 'business not found');
  if (business.closed_at) throw new HttpError(409, 'this office is already closed');

  // Typing the name is the confirmation. A dialog that only needs a click is
  // the wrong weight for something the person doing it cannot undo.
  if (String(req.body?.confirm ?? '').trim() !== business.name) {
    throw new HttpError(400,
      `type the office name exactly — "${business.name}" — to confirm`);
  }

  await tx(async (client) => {
    await client.query(
      `UPDATE businesses SET closed_at = now(), closed_reason = $2, closed_by = $3
        WHERE id = $1`,
      [businessId, reason, req.user.id]);
    // The bill follows, and a pause remembers where it came back from.
    await client.query(
      `UPDATE subscriptions
          SET paused_from = CASE WHEN $2 = 'paused' THEN status ELSE paused_from END,
              status = CASE WHEN $2 = 'paused' THEN 'PAUSED' ELSE 'CANCELLED' END
        WHERE business_id = $1`,
      [businessId, reason]);
    await logAction(client, {
      businessId,
      action: reason === 'paused' ? 'OFFICE_PAUSED' : 'OFFICE_CLOSED',
      actor: req.user.email,
      actorUserId: req.user.id,
      detail: { code: business.code, name: business.name },
    });
  });

  // The same reason a revoke has to: REST re-reads the scope per request and
  // closes itself, but a socket resolved its user once at connect and is
  // sitting in this floor's room. Everyone on it goes, not just the person
  // who clicked — the floor is shut for all of them.
  const dropped = closeFloorSockets(businessId);

  res.json({
    ok: true,
    closed: reason,
    business: { id: businessId, code: business.code, name: business.name },
    sockets: dropped,
    note: reason === 'paused'
      ? 'The office is paused and nothing of it is reachable. Ask whoever runs '
        + 'this platform to start it again — the orders, messages and notes are all kept.'
      : 'The office is closed. Nothing is deleted, but only whoever runs this '
        + 'platform can open it again.',
  });
}));

/** The lines of business a floor can be opened for, for the picker. */
/**
 * Ask a desk to draft something, now, from the dashboard.
 *
 * This is what makes the office work without n8n. The automation that calls
 * a desk on a schedule or off a webhook still belongs in n8n — this is the
 * other half: a person pointing at a desk and saying "write me this". It
 * goes through the same claim, the same model call and the same gate, so
 * what lands in the queue is indistinguishable from what a workflow files.
 *
 * Owner or reviewer: drafting costs money and a model call, but it reaches
 * nobody, so it is not restricted to an owner the way pausing is.
 */
app.post('/api/agents/:id/ask', requireUser, wrap(async (req, res) => {
  const agentId = assertUuid(req.params.id, 'agent_id');
  const brief = String(req.body?.brief ?? '').trim();
  if (!brief) throw new HttpError(400, 'brief is required: tell the desk what you want');
  if (brief.length > 4000) throw new HttpError(400, 'brief is too long');

  const { rows } = await q(
    `SELECT a.id, a.business_id, a.department, b.name AS business_name
       FROM agents a JOIN businesses b ON b.id = a.business_id
      WHERE a.id = $1 AND a.removed_at IS NULL`, [agentId]);
  const desk = rows[0];
  if (!desk) throw new HttpError(404, 'not found');
  assertInScope(req.user, desk.business_id);

  const title = String(req.body?.title ?? '').trim()
    || `${desk.department}: ${brief.slice(0, 48)}${brief.length > 48 ? '…' : ''}`;

  const result = await runDesk(deskContext({ name: desk.business_name }), {
    department: desk.department,
    businessId: desk.business_id,
    build: () => ({
      task: title.slice(0, 500),
      user: brief,
      payload: {
        type: 'desk_note',
        title,
        channel: null,
        recipient: null,
        source: { asked_by: req.user.email, brief },
      },
    }),
  });

  await q(
    `INSERT INTO action_logs (business_id, agent_id, approval_id, action, actor, actor_user_id, detail)
     VALUES ($1,$2,$3,'DESK_ASKED',$4,$5,$6::jsonb)`,
    [desk.business_id, desk.id, result.approval.id, req.user.email, req.user.id,
     JSON.stringify({ brief: brief.slice(0, 200) })],
  );

  res.status(201).json({ ok: true, approval: result.approval });
}));

app.get('/api/business-lines', requireUser, wrap(async (_req, res) => {
  // The roster comes back too, in floor order, with what each desk is called
  // on each trade. That is what lets the dialog ask which desks a new floor
  // should open with and show them under the names they will actually have —
  // picking "CRM" means little; picking "Front Desk Agent" on a salon floor
  // means something.
  const { rows } = await q('SELECT department FROM agent_roster() ORDER BY desk_y, desk_x');
  const roster = rows.map((r) => r.department);
  // The whole catalogue, trades and all, rather than the set for one line of
  // work. It is under a hundred rows, and sending it once means the dialog can
  // show what a desk would know the instant the trade changes, instead of
  // fetching again on every click of a radio button. `business_types` is what
  // the dialog filters on — the same rule `provision_business_agents()` applies
  // when the floor is actually opened, so what is on screen is what is coming.
  const { rows: skills } = await q(
    `SELECT department, skill_key, name, summary, business_types
       FROM skill_catalogue
      ORDER BY department, sort, skill_key`);
  res.json({
    roster,
    skills,
    lines: BUSINESS_LINES.map(({ key, label, blurb }) => ({
      key, label, blurb, titles: titlesFor(key),
    })),
  });
}));

app.get('/api/businesses', wrap(async (req, res) => {
  res.json(await readBusinesses(req.user));
}));

app.get('/api/agents', wrap(async (req, res) => {
  res.json(await readAgents(scopeFor(req.user, req.query.business_id)));
}));

/**
 * Which desks this floor has, and which it could have back. A business that
 * does not sell on marketplaces has no use for a Payments desk, and one that
 * subcontracts everything has no use for Production — so the floor is not
 * fixed at ten.
 */
app.get('/api/departments', wrap(async (req, res) => {
  const businessId = assertUuid(req.query.business_id, 'business_id');
  assertInScope(req.user, businessId);
  const { rows } = await q(
    `SELECT r.department, r.role_title,
            a.id AS agent_id, a.name, a.status, a.removed_at
       FROM agent_roster() r
       LEFT JOIN agents a
              ON a.business_id = $1 AND a.department = r.department
      ORDER BY r.desk_y, r.desk_x`,
    [businessId]);
  res.json({
    on_floor: rows.filter((d) => d.agent_id && !d.removed_at),
    off_floor: rows.filter((d) => !d.agent_id || d.removed_at),
  });
}));

/**
 * Take a desk off the floor. The row stays — approvals, action logs and
 * conversations all name an agent, and deleting it would take that history
 * with it — but `removed_at` drops it out of every read, so the agent and its
 * table are simply not there any more.
 *
 * A desk mid-job or holding a draft is not removed: that work would be
 * stranded where nobody could reach it. Say which, and let them finish it.
 */
app.delete('/api/agents/:id', wrap(async (req, res) => {
  const agentId = assertUuid(req.params.id, 'agent_id');
  const { rows } = await q(
    `SELECT id, business_id, department, name, status, removed_at
       FROM agents WHERE id = $1`, [agentId]);
  const agent = rows[0];
  if (!agent || agent.removed_at) throw new HttpError(404, 'agent not found');
  assertInScope(req.user, agent.business_id);
  requireOwner(req.user, agent.business_id);

  const { rows: waiting } = await q(
    `SELECT count(*)::int AS pending FROM approvals
      WHERE agent_id = $1 AND status = 'PENDING'`, [agentId]);
  if (waiting[0].pending > 0) {
    throw new HttpError(409,
      `${agent.name} has ${waiting[0].pending} draft(s) waiting for you — `
      + 'approve or reject them first');
  }
  if (agent.status === 'WORKING') {
    throw new HttpError(409, `${agent.name} is in the middle of a job`);
  }

  const out = await tx(async (client) => {
    const { rows: removed } = await client.query(
      `UPDATE agents SET removed_at = now(), status = 'IDLE', last_message = NULL
        WHERE id = $1 AND business_id = ANY($2::uuid[]) AND removed_at IS NULL
        RETURNING id`,
      [agentId, req.user.businessIds]);
    if (!removed[0]) throw new HttpError(404, 'agent not found');
    await logAction(client, {
      businessId: agent.business_id,
      agentId,
      action: 'DESK_REMOVED',
      actor: req.user.email,
      actorUserId: req.user.id,
      detail: { department: agent.department, name: agent.name },
    });
    return { removed: true };
  });
  res.json({ ok: true, ...out, department: agent.department });
}));

/**
 * Put a desk back, or open one a floor never had. Same row, so it comes back
 * with the skills and the history it had before; a department that was never
 * provisioned is created from the roster at its own place on the floor.
 */
app.post('/api/agents', wrap(async (req, res) => {
  const businessId = assertUuid(req.body?.business_id, 'business_id');
  assertInScope(req.user, businessId);
  requireOwner(req.user, businessId);

  const department = String(req.body?.department ?? '').trim();
  const { rows: roster } = await q(
    `SELECT * FROM agent_roster() WHERE department = $1`, [department]);
  const desk = roster[0];
  if (!desk) throw new HttpError(400, 'there is no such desk');

  const out = await tx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO agents
         (business_id, department, name, role_title, avatar_sprite_key, desk_x, desk_y)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (business_id, department) DO UPDATE
         SET removed_at = NULL, status = 'IDLE', last_message = NULL
       RETURNING id, (xmax = 0) AS created`,
      [businessId, desk.department, desk.department + ' Agent', desk.role_title,
       desk.sprite, desk.desk_x, desk.desk_y]);
    const agent = rows[0];
    // Its skills come back with it; a brand new desk gets the set that fits
    // this trade — the same one `provision_business_agents()` hands out, so a
    // desk put back is the desk that left rather than a generic one.
    await client.query(
      `INSERT INTO agent_skills (agent_id, skill_key)
       SELECT $1, c.skill_key
         FROM skill_catalogue c, businesses b
        WHERE c.department = $2 AND b.id = $3
          AND (c.business_types IS NULL OR b.business_type = ANY (c.business_types))
       ON CONFLICT (agent_id, skill_key) DO NOTHING`,
      [agent.id, desk.department, businessId]);
    await logAction(client, {
      businessId,
      agentId: agent.id,
      action: agent.created ? 'DESK_OPENED' : 'DESK_RESTORED',
      actor: req.user.email,
      actorUserId: req.user.id,
      detail: { department: desk.department },
    });
    return agent;
  });

  res.status(201).json({ ok: true, agent: await readAgent(out.id) });
}));

app.get('/api/approvals', wrap(async (req, res) => {
  res.json(await readApprovals(scopeFor(req.user, req.query.business_id), {
    status: req.query.status ?? 'PENDING',
    limit: req.query.limit,
  }));
}));

app.get('/api/approvals/:id', wrap(async (req, res) => {
  const row = await readApproval(req.params.id);
  if (!row) throw new HttpError(404, 'approval not found');
  assertInScope(req.user, row.business_id);
  res.json(row);
}));

app.get('/api/action-logs', wrap(async (req, res) => {
  res.json(await readLogs(scopeFor(req.user, req.query.business_id), req.query.limit));
}));

/** One round trip for the dashboard's initial paint. */
app.get('/api/state', wrap(async (req, res) => {
  const scope = scopeFor(req.user, req.query.business_id);
  const [businesses, agents, approvals, logs] = await Promise.all([
    readBusinesses(req.user),
    readAgents(scope),
    readApprovals(scope, { status: 'PENDING' }),
    readLogs(scope, 30),
  ]);
  res.json({ businesses, agents, approvals, logs });
}));

/**
 * Hand an approved row to the workflow that sends it.
 *
 * Called once the row is committed as APPROVED and never before, because a
 * workflow that reads it back would otherwise find it still PENDING. Which
 * workflow it goes to is the registered kind's business, not the caller's.
 *
 * Two things reach here: a human pressing Approve, and the CRM desk answering
 * a buyer by itself under `reply_rules`. They share this function on purpose
 * — the second is not a separate send path with its own bugs, it is the same
 * one with a different name on the row.
 */
async function dispatchApproval(approval) {
  const payload = approval.payload_json ?? {};
  const handler = handlerFor(payload);
  const target = handler?.webhook?.() ?? N8N_DISPATCH_WEBHOOK_URL;
  const extra = handler?.enrich ? await handler.enrich(payload) : {};

  // A workflow wins wherever one is configured. A seller who has customised
  // workflow_approval_dispatch.json must keep getting it, and the senders in
  // here are the default for a deployment that has nowhere to run n8n — not
  // a replacement for one that does.
  const dispatch = target
    ? await callWebhook(target, {
      approval_id: approval.id,
      business_id: approval.business_id,
      agent_id: approval.agent_id,
      payload,
      ...extra,
    }, handler?.label ?? 'dispatch')
    : await sendInProcess(approval, payload, extra);

  // Nothing took the job, so the platforms are not going to change. Clear
  // whatever was showing as on its way, or it reads as sent forever.
  if (!dispatch.ok && handler?.onDispatchFailed) {
    await Promise.resolve(handler.onDispatchFailed(payload, 'the job could not be queued'))
      .catch((err) => console.error(`[${payload.type}] rollback failed:`, err.message));
  }
  return dispatch;
}

/**
 * Hand an approved row to the senders in senders.js. They are given only the
 * reads and the two report-backs, so a sender cannot reach past what the
 * routes themselves would have done.
 *
 * Shaped like callWebhook()'s answer, because the caller cannot care which
 * of the two sent it — including `onDispatchFailed`, which still puts the
 * rows back when nothing could be sent at all.
 */
async function sendInProcess(approval, payload, extra) {
  try {
    const out = await sendApproval({
      recordSentMessage: outbound.recordSentMessage,
      recordPostTarget: (args) => recordPostTarget({ ...args, actor: 'sender' }),
      recordProductListing: (args) => recordProductListing({ ...args, actor: 'sender' }),
      credentialsFor: credentialsForAccount,
      accountFor: readAccountRow,
    }, { approval, payload, extra });
    const failures = (out.results ?? []).filter((r) => r.error);
    if (failures.length) {
      console.warn(`[send] ${payload.type}:`, failures.map((f) => f.error).join(' | '));
    }
    return { ok: out.ok, status: out.ok ? 200 : 502, body: out, in_process: true };
  } catch (err) {
    console.error(`[send] ${payload.type} threw:`, err.message);
    return { ok: false, status: 500, error: err.message, in_process: true };
  }
}

// APPROVE_TASK — a single guarded UPDATE is the whole race protection: two
// reviewers (or one double click) both run it, only one sees a row back.
app.post('/api/approvals/:id/approve', wrap(async (req, res) => {
  const approvalId = assertUuid(req.params.id, 'approval_id');
  const user = req.user;

  const outcome = await tx(async (client) => {
    const { rows } = await client.query(
      `UPDATE approvals
          SET status = 'APPROVED', resolved_at = now(),
              resolved_by = $2, resolved_by_user_id = $3
        WHERE id = $1 AND status = 'PENDING'
          AND business_id = ANY($4::uuid[])
        RETURNING id, business_id, agent_id, payload_json`,
      [approvalId, user.email, user.id, user.businessIds],
    );
    const approval = rows[0];
    if (!approval) return null;

    const agent = await settleAgent(client, {
      agentId: approval.agent_id,
      businessId: approval.business_id,
      status: 'IDLE',
      message: 'Approved — dispatching',
    });

    await logAction(client, {
      businessId: approval.business_id,
      agentId: approval.agent_id,
      approvalId: approval.id,
      action: 'APPROVE_TASK',
      actor: user.email,
      actorUserId: user.id,
      detail: { agent_paused: agent === null, channel: approval.payload_json?.channel ?? null },
    });
    return approval;
  });

  if (!outcome) {
    const current = await readApproval(approvalId);
    if (!current) throw new HttpError(404, 'approval not found');
    assertInScope(user, current.business_id);
    throw new HttpError(409, `approval already ${current.status.toLowerCase()}`,
      { status: current.status });
  }

  res.json({ ok: true, approval_id: outcome.id, dispatch: await dispatchApproval(outcome) });
}));

// REJECT_TASK — replays the original request through n8n with the feedback and
// the draft that was turned down, so the model revises instead of starting over.
app.post('/api/approvals/:id/reject', wrap(async (req, res) => {
  const approvalId = assertUuid(req.params.id, 'approval_id');
  const user = req.user;
  const feedback = String(req.body?.feedback ?? '').trim();
  if (!feedback) throw new HttpError(400, 'feedback is required when rejecting');
  // A reviewer typing why a draft is wrong is nearly always stating a rule
  // this business works by, so the desk keeps it by default and the modal
  // offers the way out. Opting out is for the genuinely one-off no.
  const remember = req.body?.remember !== false;

  const outcome = await tx(async (client) => {
    const { rows } = await client.query(
      `UPDATE approvals
          SET status = 'REJECTED', resolved_at = now(),
              resolved_by = $2, resolved_by_user_id = $3, feedback = $4
        WHERE id = $1 AND status = 'PENDING'
          AND business_id = ANY($5::uuid[])
        RETURNING id, business_id, agent_id, payload_json`,
      [approvalId, user.email, user.id, feedback, user.businessIds],
    );
    const approval = rows[0];
    if (!approval) return null;

    // A kind that handles its own rejection has nothing to revise, so its
    // desk goes back to idle rather than sitting at WORKING waiting for a
    // revision that is never coming.
    const handled = Boolean(handlerFor(approval.payload_json)?.onRejected);
    const agent = await settleAgent(client, {
      agentId: approval.agent_id,
      businessId: approval.business_id,
      status: handled ? 'IDLE' : 'WORKING',
      message: handled ? 'Turned down' : 'Revising after feedback',
    });

    await logAction(client, {
      businessId: approval.business_id,
      agentId: approval.agent_id,
      approvalId: approval.id,
      action: 'REJECT_TASK',
      actor: user.email,
      actorUserId: user.id,
      detail: { feedback, agent_paused: agent === null, remembered: remember },
    });

    // The part that makes a no worth more than one revision: without this
    // the reason goes into the next prompt and then nowhere, and the desk
    // writes the same thing again next week.
    if (remember) {
      await rememberRejection(client, { approval, feedback, actor: user.email });
      await logAction(client, {
        businessId: approval.business_id,
        agentId: approval.agent_id,
        approvalId: approval.id,
        action: 'MEMORY_LEARNED',
        actor: user.email,
        actorUserId: user.id,
        detail: { kind: 'correction', subject: approval.payload_json?.title ?? null },
      });
    }
    return { ...approval, retried: agent !== null, remembered: remember };
  });

  if (!outcome) {
    const current = await readApproval(approvalId);
    if (!current) throw new HttpError(404, 'approval not found');
    assertInScope(user, current.business_id);
    throw new HttpError(409, `approval already ${current.status.toLowerCase()}`,
      { status: current.status });
  }

  // A kind that knows what its own no means puts its rows back and says so.
  // Nothing was ever sent, so there is nothing out there to undo.
  const payload = outcome.payload_json ?? {};
  const handler = handlerFor(payload);
  if (handler?.onRejected) {
    const said = await Promise.resolve(handler.onRejected(payload, feedback))
      .catch((err) => {
        console.error(`[${payload.type}] rollback failed:`, err.message);
        return { rollback: 'failed' };
      });
    res.json({ ok: true, approval_id: outcome.id, remembered: outcome.remembered,
      ...(said ?? {}) });
    return;
  }

  // A paused agent gets no retry — PAUSED wins over the replay too.
  let retry = { ok: false, skipped: true, reason: 'agent paused' };
  if (outcome.retried) {
    retry = await callWebhook(N8N_RETRY_WEBHOOK_URL, {
      ...(payload.source ?? {}),
      business_id: outcome.business_id,
      agent_id: outcome.agent_id,
      feedback,
      previous_draft: payload.draft ?? null,
      retry_of: outcome.id,
    }, 'retry');

    // If n8n never took the work, don't leave the desk spinning forever.
    if (!retry.ok) {
      await tx((client) => settleAgent(client, {
        agentId: outcome.agent_id,
        businessId: outcome.business_id,
        status: 'IDLE',
        message: 'Retry could not be queued',
      }));
    }
  }

  res.json({ ok: true, approval_id: outcome.id, remembered: outcome.remembered, retry });
}));

// KILL_SWITCH — pause wins unconditionally; resume only lifts a pause.
app.post('/api/agents/:id/kill', wrap(async (req, res) => {
  const agentId = assertUuid(req.params.id, 'agent_id');
  const resume = req.body?.resume === true;
  const user = req.user;

  // Reviewers decide on drafts; only an owner switches a desk off. Checked
  // against the agent's own business, before anything is written.
  const existing = await readAgent(agentId);
  if (!existing) throw new HttpError(404, 'agent not found');
  requireOwner(user, existing.business_id);

  const agent = await tx(async (client) => {
    const { rows } = resume
      ? await client.query(
          `UPDATE agents SET status = 'IDLE', last_message = 'Resumed by operator'
            WHERE id = $1 AND status = 'PAUSED' AND business_id = ANY($2::uuid[])
            RETURNING ${AGENT_COLUMNS}`, [agentId, user.businessIds])
      : await client.query(
          `UPDATE agents SET status = 'PAUSED', last_message = 'Paused by operator'
            WHERE id = $1 AND business_id = ANY($2::uuid[])
            RETURNING ${AGENT_COLUMNS}`, [agentId, user.businessIds]);
    const row = rows[0];
    if (!row) return null;

    await logAction(client, {
      businessId: row.business_id,
      agentId: row.id,
      action: 'KILL_SWITCH',
      actor: user.email,
      actorUserId: user.id,
      detail: { resume },
    });
    return row;
  });

  if (!agent) {
    throw new HttpError(409, resume ? 'agent is not paused' : 'agent could not be paused',
      { status: existing.status });
  }
  res.json({ ok: true, agent });
}));


/** Switch one of a desk's skills on or off. Owners only. */
app.patch('/api/agents/:id/skills/:key', wrap(async (req, res) => {
  const agentId = assertUuid(req.params.id, 'agent_id');
  const skillKey = String(req.params.key);
  if (typeof req.body?.enabled !== 'boolean') {
    throw new HttpError(400, 'enabled must be true or false');
  }
  const agent = await readAgent(agentId);
  if (!agent) throw new HttpError(404, 'agent not found');
  requireOwner(req.user, agent.business_id);

  const updated = await tx(async (client) => {
    const { rows } = await client.query(
      `UPDATE agent_skills SET enabled = $3, updated_at = now()
        WHERE agent_id = $1 AND skill_key = $2
        RETURNING skill_key, enabled`,
      [agentId, skillKey, req.body.enabled],
    );
    if (!rows[0]) return null;
    await logAction(client, {
      businessId: agent.business_id,
      agentId,
      action: req.body.enabled ? 'SKILL_ENABLED' : 'SKILL_DISABLED',
      actor: req.user.email,
      actorUserId: req.user.id,
      detail: { skill: skillKey },
    });
    return rows[0];
  });

  if (!updated) throw new HttpError(404, 'this agent does not have that skill');
  res.json({ ok: true, skill: updated, agent: await readAgent(agentId) });
}));


// --------------------------------------------------- connected accounts
// A business may hold several accounts on the same platform. Each is
// connected, labelled and synced on its own, and its credentials never leave
// the server.

const ACCOUNT_COLUMNS = `
  a.id, a.business_id, a.platform, a.label, a.external_id, a.region,
  a.sync_enabled, a.last_synced_at, a.last_error, a.created_at, a.credentials`;

function publicAccount(row) {
  const { credentials, ...rest } = row;
  return { ...rest, credentials: describeCredentials(credentials) };
}

async function readAccounts(scope, { platform } = {}) {
  const where = businessClause(scope, { column: 'a.business_id' });
  const params = [...where.params];
  let platformSql = '';
  if (platform && platform !== 'all') {
    if (!PLATFORMS.includes(platform)) throw new HttpError(400, 'unknown platform');
    params.push(platform);
    platformSql = ` AND a.platform = $${params.length}`;
  }
  const { rows } = await q(
    `SELECT ${ACCOUNT_COLUMNS} FROM platform_accounts a
      WHERE ${where.sql}${platformSql}
      ORDER BY a.platform, a.label`,
    params,
  );
  return rows.map(publicAccount);
}

async function readAccountRow(id) {
  assertUuid(id, 'account_id');
  const { rows } = await q(
    `SELECT ${ACCOUNT_COLUMNS} FROM platform_accounts a WHERE a.id = $1`, [id]);
  return rows[0] ?? null;
}

// The marketplace's redirect lands on /api/accounts/callback as a top-level
// navigation with a person looking at it, so that one route resolves the
// session itself and answers in words rather than with a 401 body.
app.use('/api/accounts', (req, res, next) => {
  if (req.path === '/callback') return next();
  return requireUser(req, res, next);
});

app.get('/api/accounts', wrap(async (req, res) => {
  res.json({
    platforms: PLATFORMS,
    required: REQUIRED_CREDENTIALS,
    key_configured: credentialsKeyIsSet(),
    accounts: await readAccounts(scopeFor(req.user, req.query.business_id), {
      platform: req.query.platform,
    }),
  });
}));

/**
 * Start connecting a shop. The seller does not type a key anywhere: they are
 * sent to the marketplace's own page, they pick the shop there and press
 * authorize, and it sends them back to /api/accounts/callback with a code we
 * swap for the tokens.
 *
 * Owners only, like every other write that touches a real shop. A platform
 * this deployment has no app credentials for says exactly which variable is
 * missing, and the dashboard falls back to the manual form instead.
 */
app.post('/api/accounts/authorize', wrap(async (req, res) => {
  const businessId = assertUuid(req.body?.business_id, 'business_id');
  assertInScope(req.user, businessId);
  requireOwner(req.user, businessId);

  const platform = String(req.body?.platform ?? '');
  if (!PLATFORMS.includes(platform)) throw new HttpError(400, 'unknown platform');
  if (!credentialsKeyIsSet()) {
    throw new HttpError(500, 'CREDENTIALS_KEY is not set, so a shop cannot be connected');
  }

  const can = authorizable(platform);
  if (!can.ok) {
    // Not an error: it is the honest answer, and the UI offers the manual
    // form on the back of it rather than opening a page that cannot work.
    res.json({
      ok: true, manual: true, platform,
      platform_name: PLATFORM_NAME[platform] ?? platform,
      reason: can.reason,
      fields: REQUIRED_CREDENTIALS[platform] ?? [],
    });
    return;
  }

  // Re-authorising an account that already exists keeps its row, so a token
  // that has run out is refreshed in place rather than connected twice.
  let accountId = null;
  if (req.body?.account_id) {
    accountId = assertUuid(req.body.account_id, 'account_id');
    const { rows } = await q(
      `SELECT 1 FROM platform_accounts WHERE id = $1 AND business_id = $2`,
      [accountId, businessId]);
    if (!rows[0]) throw new HttpError(404, 'that account is not on this business');
  }

  const state = newState();
  await tx(async (client) => {
    // One live state per person per platform: starting again abandons the
    // last attempt rather than leaving a usable code lying around.
    await client.query(
      `DELETE FROM connect_states
        WHERE user_id = $1 AND platform = $2 AND used_at IS NULL`,
      [req.user.id, platform]);
    await client.query(
      `INSERT INTO connect_states (state, business_id, user_id, platform, label, account_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [state, businessId, req.user.id, platform,
       String(req.body?.label ?? '').slice(0, 120), accountId]);
    await logAction(client, {
      businessId,
      action: 'ACCOUNT_AUTHORIZE_STARTED',
      actor: req.user.email,
      actorUserId: req.user.id,
      detail: { platform, reconnect: Boolean(accountId) },
    });
  });

  res.json({
    ok: true,
    manual: false,
    platform,
    platform_name: PLATFORM_NAME[platform] ?? platform,
    url: authorizeUrl(platform, state),
    state,
  });
}));

/**
 * Where the marketplace sends the seller back. This is a top-level GET the
 * platform navigates to, so it carries the session cookie (SameSite=Lax) and
 * is checked against the state we stored before we trust a word of it.
 *
 * It answers with a small page rather than JSON, because a human is looking
 * at it: it tells the opener what happened and closes itself.
 */
app.get('/api/accounts/callback', wrap(async (req, res) => {
  const state = String(req.query.state ?? '');
  req.user = await resolveSession(readCookie(req.headers.cookie, COOKIE_NAME));
  const finish = (ok, message, detail) => {
    res.status(ok ? 200 : 400).type('html').send(connectResultPage(ok, message, detail));
  };

  if (!state) { finish(false, 'That link is missing its state, so it cannot be trusted.'); return; }

  const { rows } = await q(
    `SELECT * FROM connect_states WHERE state = $1`, [state]);
  const pending = rows[0];
  if (!pending) { finish(false, 'That authorization has already been used or has expired.'); return; }
  if (pending.used_at || new Date(pending.expires_at) < new Date()) {
    finish(false, 'That authorization has already been used or has expired.');
    return;
  }
  // The person who finishes it has to be the person who started it.
  if (!req.user || req.user.id !== pending.user_id) {
    finish(false, 'Sign in as the person who started this connection, then try again.');
    return;
  }

  // The seller can simply say no on the platform's page; that is not an error.
  if (req.query.error || req.query.error_description) {
    await q(`UPDATE connect_states SET used_at = now() WHERE state = $1`, [state]);
    finish(false, `${PLATFORM_NAME[pending.platform] ?? pending.platform} did not grant access.`,
      String(req.query.error_description ?? req.query.error));
    return;
  }

  let granted;
  try {
    granted = await exchangeCode(pending.platform, req.query);
  } catch (err) {
    await q(`UPDATE connect_states SET used_at = now() WHERE state = $1`, [state]);
    finish(false, 'The marketplace would not complete the connection.', err.message);
    return;
  }

  const label = pending.label || granted.label
    || `${PLATFORM_NAME[pending.platform] ?? pending.platform} shop`;
  const account = await tx(async (client) => {
    await client.query(`UPDATE connect_states SET used_at = now() WHERE state = $1`, [state]);
    const { rows: saved } = await client.query(
      `INSERT INTO platform_accounts
         (business_id, platform, label, external_id, credentials, sync_enabled)
       VALUES ($1, $2, $3, $4, $5, true)
       ON CONFLICT (business_id, platform, external_id) WHERE external_id IS NOT NULL
       DO UPDATE SET credentials = EXCLUDED.credentials,
                     label = EXCLUDED.label,
                     sync_enabled = true,
                     last_error = NULL
       RETURNING id, platform, label, external_id`,
      [pending.business_id, pending.platform, label.slice(0, 120),
       granted.externalId || null, encryptCredentials(granted.credentials)]);
    await logAction(client, {
      businessId: pending.business_id,
      action: 'ACCOUNT_CONNECTED',
      actor: req.user.email,
      actorUserId: req.user.id,
      // The tokens themselves are never logged, only that they arrived.
      detail: { platform: pending.platform, label, authorized: true },
    });
    return saved[0];
  });

  finish(true, `${label} is connected.`,
    `Authorized on ${PLATFORM_NAME[pending.platform] ?? pending.platform}. `
    + 'You can close this window.');
  void account;
}));

/**
 * The page the marketplace's redirect lands on. It exists to tell the window
 * that opened it what happened and then get out of the way.
 */
function connectResultPage(ok, message, detail) {
  const esc = (text) => String(text ?? '').replace(/[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${ok ? 'Connected' : 'Not connected'}</title>
<style>
  body { margin:0; min-height:100vh; display:grid; place-items:center;
         background:#0b1017; color:#e6edf6;
         font-family:ui-sans-serif,system-ui,-apple-system,sans-serif; padding:24px; }
  .card { max-width:420px; text-align:center; }
  .mark { width:46px; height:46px; border-radius:999px; margin:0 auto 14px;
          display:grid; place-items:center; font-size:22px;
          background:${ok ? '#10381f' : '#3a1414'}; color:${ok ? '#4ade80' : '#fca5a5'}; }
  h1 { font-size:17px; margin:0 0 6px; }
  p { margin:0; font-size:13.5px; color:#93a3b8; line-height:1.5; }
</style>
<div class="card">
  <div class="mark">${ok ? '&#10003;' : '!'}</div>
  <h1>${esc(message)}</h1>
  <p>${esc(detail ?? '')}</p>
</div>
<script>
  // Tell the dashboard that opened this window, then close.
  try {
    window.opener && window.opener.postMessage(
      { source: 'virtual-office-connect', ok: ${ok ? 'true' : 'false'},
        message: ${JSON.stringify(message)} }, window.location.origin);
  } catch (e) { /* opened directly rather than from the dashboard */ }
  setTimeout(function () { try { window.close(); } catch (e) {} }, ${ok ? 1200 : 4000});
</script>`;
}

/**
 * Connect a seller account by hand. The fallback for a platform this
 * deployment has no app credentials for — still owners only, because these
 * are keys to a real shop.
 */
app.post('/api/accounts', wrap(async (req, res) => {
  const businessId = assertUuid(req.body?.business_id, 'business_id');
  requireOwner(req.user, businessId);

  const platform = req.body?.platform;
  if (!PLATFORMS.includes(platform)) throw new HttpError(400, 'unknown platform');
  const label = String(req.body?.label ?? '').trim();
  if (label.length < 2) throw new HttpError(400, 'give the account a name you will recognise');

  const credentials = req.body?.credentials ?? {};
  if (typeof credentials !== 'object' || Array.isArray(credentials)) {
    throw new HttpError(400, 'credentials must be an object');
  }
  const missing = missingCredentials(platform, credentials);
  if (missing.length) {
    throw new HttpError(400, `${platform} also needs: ${missing.join(', ')}`);
  }

  const account = await tx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO platform_accounts
         (business_id, platform, label, external_id, region, credentials)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${ACCOUNT_COLUMNS.replaceAll('a.', '')}`,
      [businessId, platform, label,
       req.body?.external_id ?? credentials.shop_id ?? credentials.seller_id ?? null,
       req.body?.region ?? 'PH',
       encryptCredentials(credentials)],
    );
    await logAction(client, {
      businessId,
      action: 'ACCOUNT_CONNECTED',
      actor: req.user.email,
      actorUserId: req.user.id,
      detail: { platform, label },
    });
    return rows[0];
  }).catch((err) => {
    if (err.code === '23505') {
      throw new HttpError(409, 'that account is already connected to this business');
    }
    throw err;
  });

  res.status(201).json({ ok: true, account: publicAccount(account) });
}));

/** Rename it, pause its sync, or replace its credentials. */
app.patch('/api/accounts/:id', wrap(async (req, res) => {
  const accountId = assertUuid(req.params.id, 'account_id');
  const existing = await readAccountRow(accountId);
  if (!existing) throw new HttpError(404, 'account not found');
  requireOwner(req.user, existing.business_id);

  const sets = [];
  const params = [accountId];
  const push = (sql, value) => { params.push(value); sets.push(`${sql} = $${params.length}`); };

  if (req.body?.label !== undefined) {
    const label = String(req.body.label).trim();
    if (label.length < 2) throw new HttpError(400, 'give the account a name you will recognise');
    push('label', label);
  }
  if (req.body?.sync_enabled !== undefined) {
    if (typeof req.body.sync_enabled !== 'boolean') {
      throw new HttpError(400, 'sync_enabled must be true or false');
    }
    push('sync_enabled', req.body.sync_enabled);
  }
  if (req.body?.region !== undefined) push('region', String(req.body.region));
  if (req.body?.credentials !== undefined) {
    const merged = { ...(decryptCredentials(existing.credentials) ?? {}), ...req.body.credentials };
    const missing = missingCredentials(existing.platform, merged);
    if (missing.length) {
      throw new HttpError(400, `${existing.platform} also needs: ${missing.join(', ')}`);
    }
    push('credentials', encryptCredentials(merged));
    push('last_error', null);
  }
  if (!sets.length) throw new HttpError(400, 'nothing to change');

  const account = await tx(async (client) => {
    const { rows } = await client.query(
      `UPDATE platform_accounts SET ${sets.join(', ')} WHERE id = $1
       RETURNING ${ACCOUNT_COLUMNS.replaceAll('a.', '')}`,
      params,
    );
    await logAction(client, {
      businessId: existing.business_id,
      action: req.body?.sync_enabled === false ? 'ACCOUNT_SYNC_PAUSED' : 'ACCOUNT_UPDATED',
      actor: req.user.email,
      actorUserId: req.user.id,
      detail: {
        platform: existing.platform,
        changed: Object.keys(req.body ?? {}).filter((k) => k !== 'credentials')
          .concat(req.body?.credentials ? ['credentials'] : []),
      },
    });
    return rows[0];
  });

  res.json({ ok: true, account: publicAccount(account) });
}));

app.delete('/api/accounts/:id', wrap(async (req, res) => {
  const accountId = assertUuid(req.params.id, 'account_id');
  const existing = await readAccountRow(accountId);
  if (!existing) throw new HttpError(404, 'account not found');
  requireOwner(req.user, existing.business_id);

  await tx(async (client) => {
    await client.query('DELETE FROM platform_accounts WHERE id = $1', [accountId]);
    await logAction(client, {
      businessId: existing.business_id,
      action: 'ACCOUNT_DISCONNECTED',
      actor: req.user.email,
      actorUserId: req.user.id,
      detail: { platform: existing.platform, label: existing.label },
    });
  });
  res.json({ ok: true });
}));

// ------------------------------------------------------------ social posts
// Posts live here and are copied out to the platforms. Editing one never goes
// straight out: it files an approval like any other outbound work, and only
// the dispatch workflow pushes the change once a human has said yes.

const PLATFORMS = ['facebook', 'instagram', 'tiktok', 'shopee', 'lazada', 'x'];
const SUBSCRIPTION_STATUSES = ['TRIAL', 'ACTIVE', 'PAST_DUE', 'CANCELLED'];

const POST_COLUMNS = `
  p.id, p.business_id, p.agent_id, p.title, p.body, p.media_url,
  p.status, p.created_at, p.updated_at,
  COALESCE((
    SELECT json_agg(json_build_object(
             'account_id', t.account_id, 'label', acc.label,
             'platform', t.platform, 'external_id', t.external_id,
             'state', t.state, 'last_synced_at', t.last_synced_at,
             'last_error', t.last_error) ORDER BY t.platform, acc.label)
      FROM social_post_targets t
      JOIN platform_accounts acc ON acc.id = t.account_id
     WHERE t.post_id = p.id
  ), '[]') AS targets`;

async function readPosts(scope, { platform, limit = 100 } = {}) {
  const where = businessClause(scope, { column: 'p.business_id' });
  const params = [...where.params];
  let platformSql = '';
  if (platform && platform !== 'all') {
    if (!PLATFORMS.includes(platform)) throw new HttpError(400, 'unknown platform');
    params.push(platform);
    // Filtering by platform means "posts that go to this platform", so the
    // list never mixes channels together.
    platformSql = ` AND EXISTS (SELECT 1 FROM social_post_targets t2
                                 WHERE t2.post_id = p.id AND t2.platform = $${params.length})`;
  }
  params.push(Math.min(Number(limit) || 100, 200));
  const { rows } = await q(
    `SELECT ${POST_COLUMNS} FROM social_posts p
      WHERE ${where.sql}${platformSql}
      ORDER BY p.updated_at DESC
      LIMIT $${params.length}`,
    params,
  );
  return rows;
}

async function readPost(id) {
  assertUuid(id, 'post_id');
  const { rows } = await q(
    `SELECT ${POST_COLUMNS} FROM social_posts p WHERE p.id = $1`, [id]);
  return rows[0] ?? null;
}

app.use('/api/posts', requireUser);

app.get('/api/posts', wrap(async (req, res) => {
  res.json({
    platforms: PLATFORMS,
    posts: await readPosts(scopeFor(req.user, req.query.business_id), {
      platform: req.query.platform,
      limit: req.query.limit,
    }),
  });
}));

app.get('/api/posts/:id', wrap(async (req, res) => {
  const post = await readPost(req.params.id);
  if (!post) throw new HttpError(404, 'post not found');
  assertInScope(req.user, post.business_id);
  res.json(post);
}));

// Which platforms a caption can actually be posted to. Shopee and Lazada take
// a listing, not a post, and nothing writes to X yet — offering them here
// would file work the sync workflow can only refuse.
const POSTABLE = ['facebook', 'instagram', 'tiktok'];

/**
 * Write a post. This is a draft and reaches nobody: it has somewhere to go,
 * and `POST /api/posts/:id/publish` is what files the approval that sends it.
 * Composing is how a post comes into existence from the dashboard; the other
 * two ways are the Marketing desk drafting one and a sync pulling one in.
 */
app.post('/api/posts', wrap(async (req, res) => {
  const businessId = assertUuid(req.body?.business_id, 'business_id');
  assertInScope(req.user, businessId);
  const title = String(req.body?.title ?? '').trim();
  const body = String(req.body?.body ?? '').trim();
  if (!title) throw new HttpError(400, 'title is required');
  if (!body) throw new HttpError(400, 'body is required');
  const mediaUrl = req.body?.media_url ? String(req.body.media_url) : null;

  const accounts = await accountsFor(businessId, req.body ?? {});
  const wrong = accounts.filter((a) => !POSTABLE.includes(a.platform));
  if (wrong.length) {
    throw new HttpError(400,
      `${wrong.map((a) => a.label).join(', ')} cannot take a post`
      + ` — ${[...new Set(wrong.map((a) => a.platform))].join(' and ')} take a listing instead`);
  }
  // The post belongs to a desk, because the approval it files later sits on
  // one. Marketing is whose job this is; deskFor falls back to a desk that
  // is actually on the floor if Marketing has been taken off it.
  const agentId = await deskFor(businessId, 'Marketing');

  const post = await tx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO social_posts (business_id, agent_id, title, body, media_url, status)
       VALUES ($1, $2, $3, $4, $5, 'DRAFT') RETURNING id`,
      [businessId, agentId, title, body, mediaUrl],
    );
    await syncTargets(client, rows[0].id, accounts);
    await logAction(client, {
      businessId,
      agentId,
      action: 'POST_COMPOSED',
      actor: req.user.email,
      actorUserId: req.user.id,
      detail: { title, accounts: accounts.map((a) => a.label) },
    });
    return rows[0];
  });

  res.status(201).json({ ok: true, published: false, post: await readPost(post.id) });
}));

/**
 * Ask the Marketing desk to write one. Nothing is drafted here — this hands
 * the job to the marketing workflow, which checks the desk out, reads the
 * product and the desk's enabled skills, asks the model for a caption and
 * files it back as a draft with an approval on it. So the answer to this is
 * "the desk is working on it", not a post.
 */
app.post('/api/posts/ask', wrap(async (req, res) => {
  const businessId = assertUuid(req.body?.business_id, 'business_id');
  assertInScope(req.user, businessId);
  const productId = req.body?.product_id
    ? assertUuid(req.body.product_id, 'product_id') : null;
  const brief = req.body?.brief ? String(req.body.brief).slice(0, 1000) : null;
  if (!productId && !brief) {
    throw new HttpError(400, 'say which product to promote, or give a brief');
  }
  if (!N8N_MARKETING_WEBHOOK_URL) {
    throw new HttpError(503,
      'N8N_MARKETING_WEBHOOK_URL is not set, so there is no desk to send this to');
  }

  // Where it would go, settled here so the desk is not left guessing and the
  // refusal names the shop rather than coming back from a workflow.
  const asked = req.body?.account_ids ?? req.body?.platforms;
  let accounts;
  if (asked === undefined) {
    const { rows } = await q(
      `SELECT id, platform, label FROM platform_accounts
        WHERE business_id = $1 AND platform = ANY($2::text[]) AND sync_enabled
        ORDER BY platform, created_at`,
      [businessId, POSTABLE]);
    accounts = rows;
    if (!accounts.length) {
      throw new HttpError(400,
        'connect a Facebook page, an Instagram account or a TikTok account first'
        + ' — there is nowhere for a post to go');
    }
  } else {
    accounts = await accountsFor(businessId, req.body ?? {});
    const wrong = accounts.filter((a) => !POSTABLE.includes(a.platform));
    if (wrong.length) {
      throw new HttpError(400, `${wrong.map((a) => a.label).join(', ')} cannot take a post`);
    }
  }

  const { rows: business } = await q(
    `SELECT code, name, business_type, is_active, closed_at
       FROM businesses WHERE id = $1`, [businessId]);
  if (business[0]?.closed_at) throw new HttpError(409, 'this office is closed');
  if (!business[0]?.is_active) throw new HttpError(409, 'this business is suspended');

  // A paused desk would abort the run at checkout, so say so now rather than
  // letting the request look accepted and nothing ever arrive.
  const { rows: desk } = await q(
    `SELECT id, status FROM agents
      WHERE business_id = $1 AND department = 'Marketing' AND removed_at IS NULL`,
    [businessId]);
  if (!desk[0]) throw new HttpError(409, 'the Marketing desk is not on this floor');
  if (desk[0].status === 'PAUSED') {
    throw new HttpError(409, 'the Marketing desk is paused — resume it first');
  }

  const queued = await callWebhook(N8N_MARKETING_WEBHOOK_URL, {
    business_id: businessId,
    business_code: business[0].code,
    business_name: business[0].name,
    business_type: business[0].business_type,
    department: 'Marketing',
    product_id: productId,
    brief,
    account_ids: accounts.map((a) => a.id),
    requested_by: req.user.email,
  }, 'marketing');
  if (!queued.ok) {
    throw new HttpError(502, 'the marketing workflow did not take the job'
      + (queued.status ? ` (HTTP ${queued.status})` : ''));
  }

  await tx((client) => logAction(client, {
    businessId,
    agentId: desk[0].id,
    action: 'MARKETING_DRAFT_REQUESTED',
    actor: req.user.email,
    actorUserId: req.user.id,
    detail: { product_id: productId, brief, accounts: accounts.map((a) => a.label) },
  }));

  res.status(202).json({ ok: true, asked: true,
    accounts: accounts.map((a) => ({ id: a.id, platform: a.platform, label: a.label })) });
}));

/**
 * Edit a post. This does not touch any platform — it files an approval
 * carrying the new text and the platforms it would go to. Approving it is what
 * sends the update out.
 */
app.patch('/api/posts/:id', wrap(async (req, res) => {
  const postId = assertUuid(req.params.id, 'post_id');
  const user = req.user;
  const title = req.body?.title == null ? null : String(req.body.title).trim();
  const body = req.body?.body == null ? null : String(req.body.body).trim();
  if (body !== null && !body) throw new HttpError(400, 'body cannot be empty');
  const asked = req.body?.account_ids ?? req.body?.platforms;

  const existing = await readPost(postId);
  if (!existing) throw new HttpError(404, 'post not found');
  assertInScope(user, existing.business_id);

  const nextTitle = title ?? existing.title;
  const nextBody = body ?? existing.body;
  // Left alone, a post keeps the accounts it already goes out on.
  const accounts = asked === undefined
    ? existing.targets.map((t) => ({ id: t.account_id, platform: t.platform, label: t.label }))
    : await accountsFor(existing.business_id, req.body ?? {});
  if (!accounts.length) throw new HttpError(400, 'say which accounts this goes out on');
  const targets = [...new Set(accounts.map((a) => a.platform))];
  const live = existing.targets.filter((t) => t.state === 'PUBLISHED');

  // A post that has never been published anywhere is just a draft: save it.
  if (!live.length) {
    const saved = await tx(async (client) => {
      const { rows } = await client.query(
        `UPDATE social_posts SET title = $2, body = $3 WHERE id = $1 RETURNING id`,
        [postId, nextTitle, nextBody],
      );
      await syncTargets(client, postId, accounts);
      await logAction(client, {
        businessId: existing.business_id,
        agentId: existing.agent_id,
        action: 'POST_EDITED',
        actor: user.email,
        actorUserId: user.id,
        detail: { accounts: accounts.map((a) => a.label), platforms: targets },
      });
      return rows[0];
    });
    res.json({ ok: true, published: false, post: await readPost(saved.id) });
    return;
  }

  // It is live somewhere, so the change needs approving before it goes out.
  const approval = await tx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO approvals (business_id, agent_id, payload_json)
       VALUES ($1, $2, $3::jsonb)
       RETURNING id, business_id, agent_id, status, payload_json, created_at`,
      [existing.business_id, existing.agent_id, JSON.stringify({
        type: 'post_update',
        title: `Update "${existing.title}" on ${live.map((t) => t.label).join(', ')}`,
        draft: nextBody,
        channel: targets[0],
        post_id: postId,
        platforms: targets,
        // The copies this chases, each on the account that carries it: a
        // business with two pages has two copies and two ids out there.
        targets: live.map((t) => ({ account_id: t.account_id, platform: t.platform,
          label: t.label, external_id: t.external_id })),
        previous_body: existing.body,
        source: { post_id: postId, edited_by: user.email },
      })],
    );
    await client.query(
      `UPDATE social_posts SET status = 'PENDING_UPDATE' WHERE id = $1`, [postId]);
    await client.query(
      `UPDATE social_post_targets SET state = 'UPDATE_PENDING'
        WHERE post_id = $1 AND account_id = ANY($2::uuid[]) AND state = 'PUBLISHED'`,
      [postId, live.map((t) => t.account_id)],
    );
    if (existing.agent_id) {
      await settleAgent(client, {
        agentId: existing.agent_id,
        businessId: existing.business_id,
        status: 'AWAITING_APPROVAL',
        message: `Post update waiting: ${existing.title}`.slice(0, 500),
      });
    }
    await logAction(client, {
      businessId: existing.business_id,
      agentId: existing.agent_id,
      approvalId: rows[0].id,
      action: 'POST_UPDATE_SUBMITTED',
      actor: user.email,
      actorUserId: user.id,
      detail: { post_id: postId, platforms: targets },
    });
    return rows[0];
  });

  res.json({ ok: true, published: false, needs_approval: true, approval_id: approval.id });
}));

/**
 * Put a post on the platforms it is not on yet. Like an edit, this does not
 * touch anything outside: it files an approval, and approving is what sends.
 */
app.post('/api/posts/:id/publish', wrap(async (req, res) => {
  const postId = assertUuid(req.params.id, 'post_id');
  const user = req.user;
  const post = await readPost(postId);
  if (!post) throw new HttpError(404, 'post not found');
  assertInScope(user, post.business_id);

  // Either a list of accounts, or nothing at all, which means every copy
  // that has not gone out yet.
  const asked = req.body?.account_ids ?? req.body?.platforms;
  const wanted = asked === undefined
    ? null
    : new Set((await accountsFor(post.business_id, req.body ?? {})).map((a) => a.id));

  const going = post.targets
    .filter((t) => ['NOT_PUBLISHED', 'FAILED'].includes(t.state))
    .filter((t) => !wanted || wanted.has(t.account_id));
  if (!going.length) {
    throw new HttpError(409, 'every account you asked for already has this post');
  }
  const pending = [...new Set(going.map((t) => t.platform))];

  const approval = await tx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO approvals (business_id, agent_id, payload_json)
       VALUES ($1, $2, $3::jsonb)
       RETURNING id`,
      [post.business_id, post.agent_id, JSON.stringify({
        type: 'post_publish',
        title: `Publish "${post.title}" to ${going.map((t) => t.label).join(', ')}`,
        draft: post.body,
        channel: pending[0],
        post_id: postId,
        platforms: pending,
        // Which account each copy goes out on. The sync workflow reads its
        // credentials per account, so this is what decides whose page it
        // lands on rather than whatever the environment happened to name.
        targets: going.map((t) => ({ account_id: t.account_id, platform: t.platform,
          label: t.label })),
        source: { post_id: postId, requested_by: user.email },
      })],
    );
    await client.query(
      `UPDATE social_post_targets SET state = 'PUBLISH_PENDING', last_error = NULL
        WHERE post_id = $1 AND account_id = ANY($2::uuid[])`,
      [postId, going.map((t) => t.account_id)],
    );
    if (post.agent_id) {
      await settleAgent(client, {
        agentId: post.agent_id,
        businessId: post.business_id,
        status: 'AWAITING_APPROVAL',
        message: `Post waiting to go out: ${post.title}`.slice(0, 500),
      });
    }
    await logAction(client, {
      businessId: post.business_id,
      agentId: post.agent_id,
      approvalId: rows[0].id,
      action: 'POST_PUBLISH_SUBMITTED',
      actor: user.email,
      actorUserId: user.id,
      detail: { post_id: postId, accounts: going.map((t) => t.label), platforms: pending },
    });
    return rows[0];
  });

  res.json({
    ok: true,
    needs_approval: true,
    approval_id: approval.id,
    platforms: pending,
    accounts: going.map((t) => ({ id: t.account_id, platform: t.platform, label: t.label })),
  });
}));

/** Keep the target rows matching the accounts the post should go out on. */
async function syncTargets(client, postId, accounts) {
  const ids = accounts.map((a) => a.id);
  await client.query(
    `DELETE FROM social_post_targets
      WHERE post_id = $1 AND NOT (account_id = ANY($2::uuid[])) AND state <> 'PUBLISHED'`,
    [postId, ids],
  );
  for (const account of accounts) {
    await client.query(
      `INSERT INTO social_post_targets (post_id, account_id, platform)
       VALUES ($1, $2, $3) ON CONFLICT (post_id, account_id) DO NOTHING`,
      [postId, account.id, account.platform],
    );
  }
}

/**
 * Which connected accounts a request means.
 *
 * Accounts are the real thing — a post goes out on a page or a shop, not on
 * a platform — so `account_ids` is the straight answer. A list of platforms
 * is still accepted because it reads naturally and is what the older callers
 * send, but it is only unambiguous while the business has one account there.
 * With two Facebook pages, "facebook" is a question, not an instruction, and
 * it is refused with both names rather than guessed at.
 */
async function accountsFor(businessId, { account_ids: accountIds, platforms }) {
  const { rows: all } = await q(
    `SELECT id, platform, label FROM platform_accounts
      WHERE business_id = $1 ORDER BY platform, created_at`, [businessId]);

  if (Array.isArray(accountIds) && accountIds.length) {
    const picked = accountIds.map((id) => {
      assertUuid(id, 'account_id');
      const found = all.find((a) => a.id === id);
      if (!found) throw new HttpError(404, 'that account is not on this business');
      return found;
    });
    return picked;
  }

  if (!Array.isArray(platforms) || !platforms.length) {
    throw new HttpError(400, 'say which accounts this goes out on');
  }
  const out = [];
  for (const platform of platforms) {
    if (!PLATFORMS.includes(platform)) throw new HttpError(400, `unknown platform: ${platform}`);
    const here = all.filter((a) => a.platform === platform);
    if (!here.length) {
      throw new HttpError(400, `no ${platform} account is connected to this business`);
    }
    if (here.length > 1) {
      throw new HttpError(400,
        `this business has ${here.length} ${platform} accounts (${here.map((a) => a.label).join(', ')})`
        + ' — say which one by account_id');
    }
    out.push(here[0]);
  }
  return out;
}


// ------------------------------------------------------------- products
// The business's catalogue. A product is written here and listed on whichever
// connected accounts its owner picks — two Shopee shops and a Lazada account
// are three separate listings of the same product.

const PRODUCT_COLUMNS = `
  p.id, p.business_id, p.sku, p.name, p.description, p.price, p.currency,
  p.stock, p.weight_kg, p.images, p.platform_meta, p.status,
  p.created_at, p.updated_at,
  COALESCE((
    SELECT json_agg(json_build_object(
             'account_id', l.account_id, 'platform', acc.platform,
             'label', acc.label, 'external_id', l.external_id,
             'state', l.state, 'last_synced_at', l.last_synced_at,
             'last_error', l.last_error) ORDER BY acc.platform, acc.label)
      FROM product_listings l
      JOIN platform_accounts acc ON acc.id = l.account_id
     WHERE l.product_id = p.id
  ), '[]') AS listings`;

async function readProducts(scope, { platform, accountId, limit = 100 } = {}) {
  const where = businessClause(scope, { column: 'p.business_id' });
  const params = [...where.params];
  let filterSql = '';
  if (accountId) {
    assertUuid(accountId, 'account_id');
    params.push(accountId);
    filterSql = ` AND EXISTS (SELECT 1 FROM product_listings l2
                               WHERE l2.product_id = p.id AND l2.account_id = $${params.length})`;
  } else if (platform && platform !== 'all') {
    if (!PLATFORMS.includes(platform)) throw new HttpError(400, 'unknown platform');
    params.push(platform);
    filterSql = ` AND EXISTS (SELECT 1 FROM product_listings l2
                               JOIN platform_accounts a2 ON a2.id = l2.account_id
                              WHERE l2.product_id = p.id AND a2.platform = $${params.length})`;
  }
  params.push(Math.min(Number(limit) || 100, 200));
  const { rows } = await q(
    `SELECT ${PRODUCT_COLUMNS} FROM products p
      WHERE ${where.sql}${filterSql}
      ORDER BY p.updated_at DESC
      LIMIT $${params.length}`,
    params,
  );
  return rows;
}

/**
 * Which desk owns a piece of catalogue work. Inventory keeps the stock, so a
 * listing belongs to that desk; any desk will do if a floor is missing one,
 * because every approval has to sit somewhere a person can click it.
 */
async function deskFor(businessId, department = 'Inventory') {
  const { rows } = await q(
    `SELECT id FROM agents
      WHERE business_id = $1 AND removed_at IS NULL
      ORDER BY (department = $2) DESC, desk_y, desk_x
      LIMIT 1`,
    [businessId, department],
  );
  if (!rows[0]) throw new HttpError(409, 'this business has no desks to put the work on');
  return rows[0].id;
}

async function readProduct(id) {
  assertUuid(id, 'product_id');
  const { rows } = await q(
    `SELECT ${PRODUCT_COLUMNS} FROM products p WHERE p.id = $1`, [id]);
  return rows[0] ?? null;
}

function readProductBody(body, { partial = false } = {}) {
  const out = {};
  const need = (name, value) => {
    if (value === undefined) {
      if (partial) return;
      throw new HttpError(400, `${name} is required`);
    }
    out[name] = value;
  };
  if (body?.sku !== undefined || !partial) {
    const sku = String(body?.sku ?? '').trim();
    if (!/^[A-Za-z0-9._-]{2,48}$/.test(sku)) {
      throw new HttpError(400, 'sku must be 2-48 characters: letters, numbers, . _ -');
    }
    out.sku = sku;
  }
  if (body?.name !== undefined || !partial) {
    const name = String(body?.name ?? '').trim();
    if (name.length < 2) throw new HttpError(400, 'name is required');
    out.name = name;
  }
  if (body?.description !== undefined) out.description = String(body.description);
  if (body?.price !== undefined || !partial) {
    const price = Number(body?.price);
    if (!Number.isFinite(price) || price < 0) throw new HttpError(400, 'price must be a number');
    out.price = price;
  }
  if (body?.currency !== undefined) {
    const currency = String(body.currency).toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw new HttpError(400, 'currency must be a 3-letter code');
    out.currency = currency;
  }
  if (body?.stock !== undefined) {
    const stock = Number(body.stock);
    if (!Number.isInteger(stock) || stock < 0) throw new HttpError(400, 'stock must be a whole number');
    out.stock = stock;
  }
  if (body?.weight_kg !== undefined) {
    const weight = Number(body.weight_kg);
    // Every marketplace prices shipping off this, so it cannot be zero.
    if (!Number.isFinite(weight) || weight <= 0) throw new HttpError(400, 'weight_kg must be above zero');
    out.weight_kg = weight;
  }
  if (body?.images !== undefined) {
    if (!Array.isArray(body.images)) throw new HttpError(400, 'images must be a list of urls');
    out.images = body.images.map((u) => String(u));
  }
  if (body?.platform_meta !== undefined) {
    if (typeof body.platform_meta !== 'object' || Array.isArray(body.platform_meta)) {
      throw new HttpError(400, 'platform_meta must be an object keyed by platform');
    }
    out.platform_meta = body.platform_meta;
  }
  void need;
  return out;
}

app.use('/api/products', requireUser);

app.get('/api/products', wrap(async (req, res) => {
  const scope = scopeFor(req.user, req.query.business_id);
  res.json({
    platforms: PLATFORMS,
    accounts: await readAccounts(scope),
    products: await readProducts(scope, {
      platform: req.query.platform,
      accountId: req.query.account_id,
      limit: req.query.limit,
    }),
  });
}));

app.get('/api/products/:id', wrap(async (req, res) => {
  const product = await readProduct(req.params.id);
  if (!product) throw new HttpError(404, 'product not found');
  assertInScope(req.user, product.business_id);
  res.json(product);
}));

app.post('/api/products', wrap(async (req, res) => {
  const businessId = assertUuid(req.body?.business_id, 'business_id');
  assertInScope(req.user, businessId);
  // The catalogue is what the business sells and what it sells it for, so
  // writing to it is an owner's job. A reviewer still sees all of it and
  // still approves what goes out; they just do not set the price.
  requireOwner(req.user, businessId);
  const fields = readProductBody(req.body);

  const product = await tx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO products
         (business_id, sku, name, description, price, currency, stock, weight_kg, images, platform_meta)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb)
       RETURNING id`,
      [businessId, fields.sku, fields.name, fields.description ?? '',
       fields.price, fields.currency ?? 'PHP', fields.stock ?? 0,
       fields.weight_kg ?? 0.5, JSON.stringify(fields.images ?? []),
       JSON.stringify(fields.platform_meta ?? {})],
    );
    await logAction(client, {
      businessId,
      action: 'PRODUCT_CREATED',
      actor: req.user.email,
      actorUserId: req.user.id,
      detail: { sku: fields.sku },
    });
    return rows[0];
  }).catch((err) => {
    if (err.code === '23505') throw new HttpError(409, `sku ${fields.sku} already exists here`);
    throw err;
  });

  res.status(201).json({ ok: true, product: await readProduct(product.id) });
}));

/**
 * Edit a product. Anything already listed somewhere needs approving before the
 * change reaches a marketplace; the copy here is updated either way, because
 * this app is where the catalogue lives.
 */
app.patch('/api/products/:id', wrap(async (req, res) => {
  const productId = assertUuid(req.params.id, 'product_id');
  const existing = await readProduct(productId);
  if (!existing) throw new HttpError(404, 'product not found');
  assertInScope(req.user, existing.business_id);
  requireOwner(req.user, existing.business_id);
  const fields = readProductBody(req.body, { partial: true });
  if (!Object.keys(fields).length) throw new HttpError(400, 'nothing to change');

  // What actually changed, in words, so the person approving a price cut sees
  // the old number next to the new one instead of just the new one.
  const changes = Object.entries(fields)
    .filter(([name]) => !['images', 'platform_meta'].includes(name))
    .map(([name, value]) => {
      const was = existing[name];
      return String(was) === String(value) ? null : `${name}: ${was} -> ${value}`;
    })
    .filter(Boolean);

  const sets = [];
  const params = [productId];
  for (const [name, value] of Object.entries(fields)) {
    params.push(['images', 'platform_meta'].includes(name) ? JSON.stringify(value) : value);
    sets.push(`${name} = $${params.length}${['images', 'platform_meta'].includes(name) ? '::jsonb' : ''}`);
  }

  const live = existing.listings.filter((l) => l.state === 'LISTED');
  const deskId = live.length ? await deskFor(existing.business_id) : null;

  const result = await tx(async (client) => {
    await client.query(`UPDATE products SET ${sets.join(', ')} WHERE id = $1`, params);
    if (!live.length) {
      await logAction(client, {
        businessId: existing.business_id,
        action: 'PRODUCT_EDITED',
        actor: req.user.email,
        actorUserId: req.user.id,
        detail: { sku: existing.sku, changes },
      });
      return { approvalId: null };
    }

    const { rows } = await client.query(
      `INSERT INTO approvals (business_id, agent_id, payload_json)
       VALUES ($1, $2, $3::jsonb) RETURNING id`,
      [existing.business_id, deskId, JSON.stringify({
        type: 'product_update',
        title: `Update "${existing.name}" on ${live.map((l) => l.label).join(', ')}`,
        draft: `${fields.name ?? existing.name} — ${fields.currency ?? existing.currency} ${fields.price ?? existing.price}, `
             + `${fields.stock ?? existing.stock} in stock\n\n`
             + (changes.length ? `Changing:\n${changes.join('\n')}\n\n` : '')
             + `${fields.description ?? existing.description}`,
        channel: live[0].platform,
        product_id: productId,
        account_ids: live.map((l) => l.account_id),
        fields: Object.keys(fields),
        source: { product_id: productId, edited_by: req.user.email },
      })],
    );
    await client.query(
      `UPDATE product_listings SET state = 'UPDATE_PENDING'
        WHERE product_id = $1 AND account_id = ANY($2::uuid[]) AND state = 'LISTED'`,
      [productId, live.map((l) => l.account_id)],
    );
    await settleAgent(client, {
      agentId: deskId,
      businessId: existing.business_id,
      status: 'AWAITING_APPROVAL',
      message: `Catalogue update waiting: ${existing.name}`.slice(0, 500),
    });
    await logAction(client, {
      businessId: existing.business_id,
      agentId: deskId,
      approvalId: rows[0].id,
      action: 'PRODUCT_UPDATE_SUBMITTED',
      actor: req.user.email,
      actorUserId: req.user.id,
      detail: { sku: existing.sku, accounts: live.length, changes },
    });
    return { approvalId: rows[0].id };
  });

  res.json({
    ok: true,
    needs_approval: result.approvalId !== null,
    approval_id: result.approvalId,
    product: await readProduct(productId),
  });
}));

/**
 * Delete a product. Taking a listing down is itself something a marketplace
 * sees, so a product that is live somewhere cannot simply vanish from here:
 * the delist is filed, the shops are told, and the row goes when they have
 * all answered. A product that is live nowhere is just a row, and goes now.
 *
 * Stock is not a reason to refuse — a shop stops selling things it still has
 * — but an unpaid order against it is, because deleting the product would
 * leave that order pointing at nothing.
 */
app.delete('/api/products/:id', wrap(async (req, res) => {
  const productId = assertUuid(req.params.id, 'product_id');
  const existing = await readProduct(productId);
  if (!existing) throw new HttpError(404, 'product not found');
  assertInScope(req.user, existing.business_id);
  requireOwner(req.user, existing.business_id);

  const { rows: owed } = await q(
    `SELECT count(*)::int AS open FROM order_items i
       JOIN orders o ON o.id = i.order_id
      WHERE i.product_id = $1 AND o.status IN ('UNPAID','PAID','READY_TO_SHIP','SHIPPED')`,
    [productId]);
  if (owed[0].open > 0) {
    throw new HttpError(409,
      `${owed[0].open} order(s) are still open against ${existing.sku} — finish or cancel them first`);
  }
  const { rows: held } = await q(
    `SELECT count(*)::int AS held FROM live_claims c
       JOIN live_basket_items b ON b.id = c.basket_item_id
      WHERE b.product_id = $1 AND c.status IN ('HELD','CHECKOUT_SENT')`,
    [productId]);
  if (held[0].held > 0) {
    throw new HttpError(409,
      `${held[0].held} live claim(s) are holding ${existing.sku} — let them run out first`);
  }

  // A hidden listing is still the shop's, so a delist takes it down as well.
  const live = existing.listings.filter(
    (l) => ['LISTED', 'UPDATE_PENDING', 'HIDDEN'].includes(l.state));
  if (!live.length) {
    await tx(async (client) => {
      await client.query(`DELETE FROM products WHERE id = $1 AND business_id = ANY($2::uuid[])`,
        [productId, req.user.businessIds]);
      await logAction(client, {
        businessId: existing.business_id,
        action: 'PRODUCT_DELETED',
        actor: req.user.email,
        actorUserId: req.user.id,
        detail: { sku: existing.sku, name: existing.name },
      });
    });
    res.json({ ok: true, deleted: true });
    return;
  }

  const deskId = await deskFor(existing.business_id);
  const approval = await tx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO approvals (business_id, agent_id, payload_json)
       VALUES ($1, $2, $3::jsonb) RETURNING id`,
      [existing.business_id, deskId, JSON.stringify({
        type: 'product_delist',
        title: `Take "${existing.name}" off ${live.map((l) => l.label).join(', ')}`,
        draft: `${existing.name} (${existing.sku}) comes down from `
             + `${live.map((l) => l.label).join(', ')} and is deleted from the catalogue here.\n\n`
             + `${existing.stock} are still on the shelf.`,
        channel: live[0].platform,
        product_id: productId,
        account_ids: live.map((l) => l.account_id),
        // Where each row was before it went in flight. A delist can pull in
        // a HIDDEN listing, and a shared rollback that sends everything back
        // to LISTED would then say a hidden listing is on sale.
        listings: live.map((l) => ({ account_id: l.account_id, was: l.state })),
        delete_after: true,
        source: { product_id: productId, requested_by: req.user.email },
      })],
    );
    await client.query(
      `UPDATE product_listings SET state = 'UPDATE_PENDING', last_error = NULL
        WHERE product_id = $1 AND account_id = ANY($2::uuid[])`,
      [productId, live.map((l) => l.account_id)]);
    await settleAgent(client, {
      agentId: deskId,
      businessId: existing.business_id,
      status: 'AWAITING_APPROVAL',
      message: `Delist waiting: ${existing.name}`.slice(0, 500),
    });
    await logAction(client, {
      businessId: existing.business_id,
      agentId: deskId,
      approvalId: rows[0].id,
      action: 'PRODUCT_DELIST_SUBMITTED',
      actor: req.user.email,
      actorUserId: req.user.id,
      detail: { sku: existing.sku, accounts: live.map((l) => l.label) },
    });
    return rows[0];
  });

  res.json({
    ok: true,
    deleted: false,
    needs_approval: true,
    approval_id: approval.id,
    note: `it is still live on ${live.length} shop(s); it goes when they confirm`,
  });
}));

/**
 * Hide a product's listings, or show them again.
 *
 * Hiding is not delisting and the difference matters to a seller: the
 * marketplace keeps the listing and its id, the buyer cannot see it, and
 * showing it again is one call rather than a fresh listing that loses its
 * reviews and its history. A product out of stock for a fortnight wants this;
 * a product the shop has stopped selling wants DELETE.
 *
 * Both directions are the same approval kind with `hidden` saying which way,
 * because they put the same rows in flight and hand them to the same sender.
 * Each listing's state before it went in travels on the row, so a rejection
 * puts a hidden listing back to HIDDEN and a live one back to LISTED rather
 * than guessing one of them.
 */
async function fileHideApproval(req, res, hidden) {
  const productId = assertUuid(req.params.id, 'product_id');
  const product = await readProduct(productId);
  if (!product) throw new HttpError(404, 'product not found');
  assertInScope(req.user, product.business_id);
  requireOwner(req.user, product.business_id);

  const from = hidden ? 'LISTED' : 'HIDDEN';
  const asked = req.body?.account_ids;
  if (asked !== undefined) {
    if (!Array.isArray(asked) || !asked.length) {
      throw new HttpError(400, 'name at least one account, or leave it out for all of them');
    }
    for (const id of asked) assertUuid(id, 'account_id');
  }
  const wanted = asked === undefined ? null : new Set(asked);
  const going = product.listings.filter(
    (l) => l.state === from && (!wanted || wanted.has(l.account_id)));
  if (!going.length) {
    throw new HttpError(409, hidden
      ? 'none of those listings is live, so there is nothing to hide'
      : 'none of those listings is hidden, so there is nothing to show');
  }

  const deskId = await deskFor(product.business_id, 'Inventory');
  const where = going.map((l) => l.label).join(', ');
  const approval = await tx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO approvals (business_id, agent_id, payload_json)
       VALUES ($1, $2, $3::jsonb) RETURNING id`,
      [product.business_id, deskId, JSON.stringify({
        type: 'product_hide',
        title: hidden
          ? `Hide "${product.name}" on ${where}`
          : `Show "${product.name}" again on ${where}`,
        draft: hidden
          ? `${product.name} (${product.sku}) stops being visible on ${where}. `
            + 'The listing stays, so it can be put back without losing its reviews.'
          : `${product.name} (${product.sku}) becomes visible again on ${where}.`,
        channel: going[0].platform,
        product_id: productId,
        hidden,
        // What to put each row back to if this is turned down or nothing
        // takes it. Not a guess: it is where the row actually was.
        listings: going.map((l) => ({ account_id: l.account_id, was: l.state })),
        source: { product_id: productId, requested_by: req.user.email },
      })],
    );
    await client.query(
      `UPDATE product_listings SET state = 'UPDATE_PENDING', last_error = NULL
        WHERE product_id = $1 AND account_id = ANY($2::uuid[])`,
      [productId, going.map((l) => l.account_id)]);
    await settleAgent(client, {
      agentId: deskId,
      businessId: product.business_id,
      status: 'AWAITING_APPROVAL',
      message: `${hidden ? 'Hide' : 'Show'} waiting: ${product.name}`.slice(0, 500),
    });
    await logAction(client, {
      businessId: product.business_id,
      agentId: deskId,
      approvalId: rows[0].id,
      action: hidden ? 'PRODUCT_HIDE_SUBMITTED' : 'PRODUCT_SHOW_SUBMITTED',
      actor: req.user.email,
      actorUserId: req.user.id,
      detail: { sku: product.sku, accounts: going.map((l) => l.label) },
    });
    return rows[0];
  });

  res.json({
    ok: true,
    needs_approval: true,
    approval_id: approval.id,
    accounts: going.map((l) => ({ id: l.account_id, platform: l.platform, label: l.label })),
  });
}

app.post('/api/products/:id/hide', wrap((req, res) => fileHideApproval(req, res, true)));
app.post('/api/products/:id/show', wrap((req, res) => fileHideApproval(req, res, false)));

/**
 * List a product on the accounts its owner picked. Like everything else that
 * leaves the building, it waits for a human.
 */
app.post('/api/products/:id/publish', wrap(async (req, res) => {
  const productId = assertUuid(req.params.id, 'product_id');
  const product = await readProduct(productId);
  if (!product) throw new HttpError(404, 'product not found');
  assertInScope(req.user, product.business_id);
  requireOwner(req.user, product.business_id);

  const accountIds = req.body?.account_ids;
  if (!Array.isArray(accountIds) || !accountIds.length) {
    throw new HttpError(400, 'choose at least one account to list it on');
  }
  for (const id of accountIds) assertUuid(id, 'account_id');

  // Only this business's accounts, and only ones that are syncing.
  const { rows: accounts } = await q(
    `SELECT id, platform, label, sync_enabled, credentials
       FROM platform_accounts
      WHERE id = ANY($1::uuid[]) AND business_id = $2`,
    [accountIds, product.business_id],
  );
  if (accounts.length !== accountIds.length) {
    throw new HttpError(404, 'one of those accounts does not belong to this business');
  }
  const paused = accounts.filter((a) => !a.sync_enabled);
  if (paused.length) {
    throw new HttpError(409,
      `sync is paused for ${paused.map((a) => a.label).join(', ')} — turn it back on first`);
  }
  const unconfigured = accounts.filter(
    (a) => missingCredentials(a.platform, decryptCredentials(a.credentials)).length);
  if (unconfigured.length) {
    throw new HttpError(409,
      `${unconfigured.map((a) => a.label).join(', ')} still needs credentials`);
  }

  // A marketplace will refuse a listing without its own required bits, so say
  // so here rather than letting it fail halfway out.
  const needs = [];
  for (const account of accounts) {
    const meta = product.platform_meta?.[account.platform] ?? {};
    if (['shopee', 'lazada', 'tiktok'].includes(account.platform) && !meta.category_id) {
      needs.push(`${account.label} needs a ${account.platform} category_id`);
    }
  }
  if (!product.images?.length) needs.push('the product needs at least one image');
  if (needs.length) throw new HttpError(400, needs.join('; '));

  const agentId = await deskFor(product.business_id);

  const approval = await tx(async (client) => {
    for (const account of accounts) {
      await client.query(
        `INSERT INTO product_listings (product_id, account_id, state)
         VALUES ($1, $2, 'PUBLISH_PENDING')
         ON CONFLICT (product_id, account_id) DO UPDATE
           SET state = CASE WHEN product_listings.state = 'LISTED'
                            THEN 'UPDATE_PENDING' ELSE 'PUBLISH_PENDING' END,
               last_error = NULL`,
        [productId, account.id],
      );
    }
    const { rows } = await client.query(
      `INSERT INTO approvals (business_id, agent_id, payload_json)
       VALUES ($1, $2, $3::jsonb) RETURNING id`,
      [product.business_id, agentId, JSON.stringify({
        type: 'product_publish',
        title: `List "${product.name}" on ${accounts.map((a) => a.label).join(', ')}`,
        draft: `${product.name} — ${product.currency} ${product.price}, ${product.stock} in stock\n\n${product.description}`,
        channel: accounts[0].platform,
        product_id: productId,
        account_ids: accounts.map((a) => a.id),
        source: { product_id: productId, requested_by: req.user.email },
      })],
    );
    await settleAgent(client, {
      agentId,
      businessId: product.business_id,
      status: 'AWAITING_APPROVAL',
      message: `Listing waiting: ${product.name}`.slice(0, 500),
    });
    await logAction(client, {
      businessId: product.business_id,
      agentId,
      approvalId: rows[0].id,
      action: 'PRODUCT_PUBLISH_SUBMITTED',
      actor: req.user.email,
      actorUserId: req.user.id,
      detail: { sku: product.sku, accounts: accounts.map((a) => a.label) },
    });
    return rows[0];
  });

  res.json({
    ok: true,
    needs_approval: true,
    approval_id: approval.id,
    accounts: accounts.map((a) => ({ id: a.id, platform: a.platform, label: a.label })),
  });
}));

// ------------------------------------------- what the gate does with each kind
// Registered here, after the readers they use exist. A post edit and a
// product listing each go to their own workflow and each know how to put
// their rows back; everything else falls through to the dispatch workflow,
// which routes by `channel`.

/**
 * A rollback puts back the copies *this* approval took, and no others.
 *
 * Two approvals can be in flight against one post or one product at the same
 * time — edit this page while that one waits, hide this shop while an edit
 * waits on the other — so a rollback keyed on the post or the product alone
 * reaches into work it does not own. It would hand the second approval's rows
 * to the first approval's verb, and then leave the second with nothing pending
 * so its own send quietly does nothing at all. `accountIds` is the same list
 * `approvalCovers()` reads in the senders and `One Item Per Account` reads in
 * the workflows: the copies the approval named. Null means every pending copy,
 * for rows filed before a kind named them.
 */
const scopedTo = (accountIds) => (Array.isArray(accountIds) && accountIds.length
  ? { sql: ' AND account_id = ANY($4::uuid[])', params: [accountIds] }
  : { sql: '', params: [null] });

const postRollback = (postId, failed, accountIds = null) => tx(async (client) => {
  const only = scopedTo(accountIds);
  // An edit that was chasing a live post leaves it live; one that had not
  // gone out yet goes back to not published.
  await client.query(
    `UPDATE social_post_targets SET state = $2, last_error = $3
      WHERE post_id = $1 AND state = 'UPDATE_PENDING'${only.sql}`,
    [postId, failed ? 'FAILED' : 'PUBLISHED', failed ?? null, ...only.params]);
  await client.query(
    `UPDATE social_post_targets SET state = $2, last_error = $3
      WHERE post_id = $1 AND state = 'PUBLISH_PENDING'${only.sql}`,
    [postId, failed ? 'FAILED' : 'NOT_PUBLISHED', failed ?? null, ...only.params]);
  await client.query(
    `UPDATE social_posts SET status = CASE
         WHEN EXISTS (SELECT 1 FROM social_post_targets
                       WHERE post_id = $1 AND state = 'PUBLISHED')
         THEN 'PUBLISHED' ELSE 'DRAFT' END
      WHERE id = $1 AND NOT EXISTS (
        SELECT 1 FROM social_post_targets
         WHERE post_id = $1 AND state IN ('UPDATE_PENDING', 'PUBLISH_PENDING'))`,
    [postId]);
});

const productRollback = (productId, failed, accountIds = null) => tx(async (client) => {
  const only = scopedTo(accountIds);
  await client.query(
    `UPDATE product_listings SET state = $2, last_error = $3
      WHERE product_id = $1 AND state = 'UPDATE_PENDING'${only.sql}`,
    [productId, failed ? 'FAILED' : 'LISTED', failed ?? null, ...only.params]);
  await client.query(
    `UPDATE product_listings SET state = $2, last_error = $3
      WHERE product_id = $1 AND state = 'PUBLISH_PENDING'${only.sql}`,
    [productId, failed ? 'FAILED' : 'NOT_LISTED', failed ?? null, ...only.params]);
});

/** The copies an approval named, in the shape a rollback takes. */
const namedAccounts = (payload) => {
  const named = [
    ...(payload?.targets ?? []).map((t) => t.account_id),
    ...(payload?.account_ids ?? []),
    ...(payload?.listings ?? []).map((l) => l.account_id),
  ].filter(Boolean);
  return named.length ? [...new Set(named)] : null;
};

for (const type of ['post_update', 'post_publish']) {
  registerApprovalType(type, {
    label: 'post sync',
    webhook: () => N8N_POST_SYNC_WEBHOOK_URL,
    enrich: async (payload) => ({ post: await readPost(payload.post_id) }),
    onDispatchFailed: (payload, why) =>
      postRollback(payload.post_id, why, namedAccounts(payload)),
    onRejected: async (payload) => {
      await postRollback(payload.post_id, null, namedAccounts(payload));
      return { post_update: 'discarded' };
    },
  });
}

/**
 * A promo the Marketing desk wrote. It goes out through the post sync exactly
 * like a post a person published, which is why it carries the same enriched
 * `post` — the sync workflow cannot tell the difference and does not need to.
 *
 * The difference is the no. A rejected promo is not a decision against the
 * product, it is feedback on the caption, so this is the one post kind that
 * replays: the copies go back to not-sent, and the brief goes to the Marketing
 * workflow with the feedback and the draft that was turned down. The desk
 * rewrites the same post rather than leaving a second one behind it.
 */
registerApprovalType('post_promo', {
  label: 'post sync',
  webhook: () => N8N_POST_SYNC_WEBHOOK_URL,
  enrich: async (payload) => ({ post: await readPost(payload.post_id) }),
  onDispatchFailed: (payload, why) =>
    postRollback(payload.post_id, why, namedAccounts(payload)),
  onRejected: async (payload, feedback) => {
    await postRollback(payload.post_id, null, namedAccounts(payload));
    const again = await callWebhook(N8N_MARKETING_WEBHOOK_URL, {
      ...(payload.source ?? {}),
      feedback,
      previous_draft: payload.draft ?? null,
    }, 'marketing retry');
    return { post_promo: again.ok
      ? 'the desk is rewriting it'
      : 'kept as a draft — the marketing workflow did not take the rewrite' };
  },
});

/**
 * Put each listing back where it actually was, from the `was` the approval
 * recorded when it took the row.
 *
 * `productRollback` cannot do this: it sends every UPDATE_PENDING row to
 * LISTED, which is right for an edit and wrong for anything that can take a
 * row out of some other state. A turned-down *show* would claim a listing is
 * visible while it is still hidden, and a turned-down *delist* would do the
 * same to a hidden listing it had pulled in.
 */
const restoreListings = async (payload, failed) => {
  // A row filed before `listings` existed carries only `account_ids`, and
  // there is no recorded `was` to put it back to. Doing nothing at all would
  // strand it in UPDATE_PENDING for ever — reading "· updating" on screen,
  // refused by hide and by publish alike — so those fall back to the shared
  // rollback they were filed under, scoped to the accounts they did name.
  if (!(payload.listings ?? []).length) {
    return productRollback(payload.product_id, failed, namedAccounts(payload));
  }
  return tx(async (client) => {
    for (const row of payload.listings) {
      await client.query(
        `UPDATE product_listings SET state = $3, last_error = $4
          WHERE product_id = $1 AND account_id = $2 AND state = 'UPDATE_PENDING'`,
        [payload.product_id, row.account_id, failed ? 'FAILED' : row.was, failed ?? null]);
    }
  });
};

/**
 * A workflow wins only where a workflow can do the job.
 *
 * `workflow_product_sync.json` creates and edits listings and does nothing
 * else: its `One Item Per Account` node picks copies out of
 * `payload.account_ids` and then sets `action` to `create` or `update` from
 * whether the listing already has an id, never reading the `action` the
 * backend sent. So handing it a delist gets the listing *re-pushed* instead
 * of removed, and handing it a hide — whose payload names its copies in
 * `listings`, not `account_ids` — gets no items at all, an empty 200, and
 * rows left in UPDATE_PENDING for ever because nothing failed.
 *
 * Taking a listing down or out of sight is therefore not deferred to a
 * webhook: it goes to `senders.js`, which implements both directions on all
 * three marketplaces. This is the one place the usual order is reversed, and
 * it is reversed on a fact about the shipped workflow rather than a
 * preference — if a seller's own workflow grows a delist branch, this is the
 * line to change.
 */
const SYNC_CANNOT = '';

registerApprovalType('product_delist', {
  label: 'product sync',
  webhook: () => SYNC_CANNOT,
  enrich: async (payload) => ({
    product: await readProduct(payload.product_id),
    // Kept for a seller who wires their own: this is a removal, not an edit.
    action: 'delist',
  }),
  onDispatchFailed: (payload, why) => restoreListings(payload, why),
  onRejected: async (payload) => {
    await restoreListings(payload, null);
    return { delete: 'cancelled — the product stays' };
  },
});

registerApprovalType('product_hide', {
  label: 'product sync',
  webhook: () => SYNC_CANNOT,
  enrich: async (payload) => ({
    product: await readProduct(payload.product_id),
    action: payload.hidden === false ? 'show' : 'hide',
  }),
  onDispatchFailed: (payload, why) => restoreListings(payload, why),
  onRejected: async (payload) => {
    await restoreListings(payload, null);
    return { [payload.hidden === false ? 'show' : 'hide']: 'discarded' };
  },
});

for (const type of ['product_publish', 'product_update']) {
  registerApprovalType(type, {
    label: 'product sync',
    webhook: () => N8N_PRODUCT_SYNC_WEBHOOK_URL,
    enrich: async (payload) => ({ product: await readProduct(payload.product_id) }),
    onDispatchFailed: (payload, why) =>
      productRollback(payload.product_id, why, namedAccounts(payload)),
    onRejected: async (payload) => {
      await productRollback(payload.product_id, null, namedAccounts(payload));
      return { product_update: 'discarded' };
    },
  });
}

// ---------------------------------------------------------- platform API
// For whoever runs this deployment and sells it on. The hard rule here is
// that a platform operator sees ACTIVITY, never CONTENT: no draft text, no
// payload, no feedback, no customer names. Those columns are not selected
// anywhere below. Reading a business's actual work needs a user_businesses
// grant from that business, like it does for anybody else.

app.use('/api/platform', requirePlatformOwner);

app.get('/api/platform/overview', wrap(async (_req, res) => {
  const { rows: businesses } = await q(
    `SELECT b.id, b.code, b.name, b.business_type, b.timezone, b.currency,
            b.is_active, b.created_at, b.closed_at, b.closed_reason,
            -- Who shut it, so the operator is not guessing which of the
            -- floor's people decided this.
            (SELECT email FROM users WHERE id = b.closed_by) AS closed_by,
            (SELECT count(*) FROM agents a
              WHERE a.business_id = b.id AND a.removed_at IS NULL) AS agent_count,
            (SELECT count(*) FROM user_businesses ub WHERE ub.business_id = b.id) AS member_count
       FROM businesses b
      ORDER BY b.created_at`,
  );

  // The desk grid: department and status only, which is configuration rather
  // than anyone's customer data.
  // Desks that are ON the floor. A floor opened with seven of the eleven,
  // or one that has had a desk taken off, should read as seven here —
  // otherwise the operator's grid shows desks that are not there.
  const { rows: desks } = await q(
    `SELECT business_id, department, status, desk_x, desk_y FROM agents
      WHERE removed_at IS NULL
      ORDER BY business_id, desk_y, desk_x`,
  );

  const { rows: counts } = await q(
    `SELECT business_id,
            count(*) FILTER (WHERE status = 'PENDING') AS pending,
            count(*) FILTER (WHERE status = 'APPROVED'
                             AND resolved_at > now() - interval '24 hours') AS approved_24h,
            count(*) FILTER (WHERE status = 'REJECTED'
                             AND resolved_at > now() - interval '24 hours') AS rejected_24h,
            max(created_at) AS last_draft_at
       FROM approvals GROUP BY business_id`,
  );

  const { rows: activity } = await q(
    `SELECT business_id, max(created_at) AS last_action_at,
            count(*) FILTER (WHERE created_at > now() - interval '24 hours') AS actions_24h
       FROM action_logs GROUP BY business_id`,
  );

  // What each floor pays. This is billing, not tenant content: the rule the
  // portal keeps is that the operator never reads a draft, a recipient or a
  // customer's name, and a plan and a renewal date are none of those.
  const { rows: subs } = await q(
    `SELECT business_id, plan, status, monthly_price, renews_on, started_on,
            note, paused_from
       FROM subscriptions`,
  );

  // Who answers for each floor. Account administration, not tenant content:
  // the operator already reads every account and its grants in full on
  // /api/platform/users, and a business with no owner on it is exactly the
  // thing the operator needs to see — a floor nobody has been handed yet.
  const owners = await ownersOf(businesses.map((b) => b.id));

  const byId = (rows) => Object.fromEntries(rows.map((r) => [r.business_id, r]));
  const countsById = byId(counts);
  const activityById = byId(activity);
  const subsById = byId(subs);

  res.json({
    businessTypes: BUSINESS_TYPES,
    businesses: businesses.map((b) => ({
      ...b,
      line: businessLine(b.business_type),
      owners: owners[b.id] ?? [],
      agent_count: Number(b.agent_count),
      member_count: Number(b.member_count),
      desks: desks.filter((d) => d.business_id === b.id)
        .map(({ department, status }) => ({ department, status })),
      pending: Number(countsById[b.id]?.pending ?? 0),
      approved_24h: Number(countsById[b.id]?.approved_24h ?? 0),
      rejected_24h: Number(countsById[b.id]?.rejected_24h ?? 0),
      last_draft_at: countsById[b.id]?.last_draft_at ?? null,
      last_action_at: activityById[b.id]?.last_action_at ?? null,
      actions_24h: Number(activityById[b.id]?.actions_24h ?? 0),
      subscription: subsById[b.id]
        ? { ...subsById[b.id], monthly_price: Number(subsById[b.id].monthly_price) }
        : null,
    })),
  });
}));

/**
 * Set what a floor pays. The operator's call and nobody else's — a business
 * owner reads their own subscription but does not get to rewrite it.
 *
 * Nothing in the app reads this to decide anything. Shutting a floor off is
 * still `businesses.is_active`, set deliberately, because a missed payment
 * locking a seller out mid-conversation with a buyer should be a decision
 * somebody makes, not a side effect of a date passing.
 */
app.patch('/api/platform/subscriptions/:businessId', wrap(async (req, res) => {
  const businessId = assertUuid(req.params.businessId, 'business_id');
  const fields = {};
  if (req.body?.plan !== undefined) {
    const plan = String(req.body.plan).trim();
    if (!plan || plan.length > 40) throw new HttpError(400, 'plan must be 1-40 characters');
    fields.plan = plan;
  }
  if (req.body?.status !== undefined) {
    if (!SUBSCRIPTION_STATUSES.includes(req.body.status)) {
      throw new HttpError(400, `status must be one of: ${SUBSCRIPTION_STATUSES.join(', ')}`);
    }
    fields.status = req.body.status;
  }
  if (req.body?.monthly_price !== undefined) {
    const price = Number(req.body.monthly_price);
    if (!Number.isFinite(price) || price < 0) throw new HttpError(400, 'monthly_price must be 0 or more');
    fields.monthly_price = price;
  }
  if (req.body?.renews_on !== undefined) {
    const on = req.body.renews_on;
    if (on !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(on))) {
      throw new HttpError(400, 'renews_on must be YYYY-MM-DD or null');
    }
    fields.renews_on = on || null;
  }
  if (req.body?.note !== undefined) {
    fields.note = String(req.body.note).slice(0, 500) || null;
  }
  if (!Object.keys(fields).length) throw new HttpError(400, 'nothing to change');

  const keys = Object.keys(fields);
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
  const row = await tx(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO subscriptions (business_id) VALUES ($1)
       ON CONFLICT (business_id) DO NOTHING
       RETURNING business_id`,
      [businessId],
    );
    if (!rows[0]) {
      const { rows: exists } = await client.query(
        'SELECT 1 FROM businesses WHERE id = $1', [businessId]);
      if (!exists[0]) throw new HttpError(404, 'no such business');
    }
    const { rows: updated } = await client.query(
      `UPDATE subscriptions SET ${sets} WHERE business_id = $1
       RETURNING business_id, plan, status, monthly_price, renews_on, started_on, note`,
      [businessId, ...keys.map((k) => fields[k])],
    );
    // The floor's own log, so its owner can see their bill was changed and
    // by whom, rather than finding a new figure one morning.
    await logAction(client, {
      businessId,
      action: 'SUBSCRIPTION_UPDATED',
      actor: req.user.email,
      actorUserId: req.user.id,
      detail: { changed: keys },
    });
    return updated[0];
  });
  res.json({ ok: true, subscription: { ...row, monthly_price: Number(row.monthly_price) } });
}));

/** Open a new floor: the business plus its nine desks, laid out as usual. */
app.post('/api/platform/businesses', wrap(async (req, res) => {
  const given = String(req.body?.code ?? '').trim().toUpperCase();
  const name = String(req.body?.name ?? '').trim();
  const businessType = String(req.body?.business_type ?? 'general');
  const timezone = String(req.body?.timezone ?? 'Asia/Manila');
  const currency = String(req.body?.currency ?? 'PHP').toUpperCase();

  if (given && !/^[A-Z][A-Z0-9_]{2,31}$/.test(given)) {
    throw new HttpError(400, 'code must be 3-32 characters: A-Z, 0-9 and underscore');
  }
  if (name.length < 2) throw new HttpError(400, 'name is required');
  if (!BUSINESS_TYPES.includes(businessType)) throw new HttpError(400, 'unknown business type');
  if (!/^[A-Z]{3}$/.test(currency)) throw new HttpError(400, 'currency must be a 3-letter code');

  const departments = await departmentsFrom(req.body);

  // A code is optional now, because the desk picker that used to live on a
  // business's own dashboard asks for a name and a trade and nothing else —
  // it moved here when opening a floor became the operator's alone, and
  // making the operator invent a code to use it would be a worse portal.
  // Given one, it is used as given and a clash is a 409; left out, it is
  // derived from the name and a clash just takes the next spelling.
  // A floor opens with the person who runs it, because a floor with nobody
  // on it is a floor nobody can sign in to — and the operator holds no
  // membership anywhere, so they cannot use it either. Opening one and
  // handing it over used to be two steps and one of them was easy to
  // forget; now the owner's details are part of opening it.
  const ownerEmail = String(req.body?.owner_email ?? '').trim().toLowerCase();
  const ownerName = String(req.body?.owner_name ?? '').trim();
  if (!ownerEmail) throw new HttpError(400, 'the business owner\u2019s email is required');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(ownerEmail)) {
    throw new HttpError(400, 'that is not a valid email for the owner');
  }
  const { rows: clash } = await q('SELECT 1 FROM users WHERE lower(email) = $1',
    [ownerEmail]);
  if (clash[0]) {
    throw new HttpError(409,
      'an account already uses that email — open the floor without them and '
      + 'add them to it instead');
  }

  // Generated, never taken from the request: one that arrived in a body is
  // already in a shell history and a proxy log.
  const ownerPassword = crypto.randomBytes(12).toString('base64url');

  let business = null;
  let owner = null;
  let lastError = null;
  for (let attempt = 0; attempt < (given ? 1 : 12) && !business; attempt += 1) {
    const code = given || codeFromName(name, attempt);
    try {
      business = await tx(async (client) => {
        const floor = await openFloor(client, {
          code, name, businessType, timezone, currency,
          createdBy: req.user.id, departments,
        });
        // Same transaction: a floor that exists with no way in, or an
        // account grated on a floor that rolled back, are both worse than
        // the whole thing failing.
        owner = await createUser({
          email: ownerEmail, password: ownerPassword, displayName: ownerName,
        }, client);
        await grantBusiness(owner.id, floor.id, 'owner', client);
        // The operator chose this password, so it is temporary by
        // definition — the owner changes it before they can do anything.
        await client.query(
          'UPDATE users SET must_change_password = true WHERE id = $1', [owner.id]);
        return floor;
      });
    } catch (err) {
      if (err.code !== '23505') throw err;
      lastError = err;
      if (given) throw new HttpError(409, `a business already uses the code ${given}`);
    }
  }
  if (!business) {
    throw new HttpError(409, 'could not find a free code for that name',
      { detail: lastError?.detail });
  }

  // The password is readable exactly here and never again: it is not stored
  // in clear anywhere, and `/api/platform/users` is the same. Hand it over
  // and the owner is made to change it at first sign-in.
  res.status(201).json({
    ok: true,
    business,
    line: businessLine(businessType),
    owner: { ...owner, must_change_password: true },
    password: ownerPassword,
  });
}));

// ------------------------------------------------- password reset requests
//
// Somebody who cannot sign in asked for help, and the operator is the one
// who decides. There is no email in this stack and no automatic reset: a
// person looks at an identity document, satisfies themselves, and hands
// over a temporary password out of band.

/** The queue. The ID image is never in this payload — only whether there is
 *  one — so a list of requests is not a list of passports. */
/**
 * What this deployment keeps and for how long.
 *
 * Activity, not content: the policy is the same on every floor and names no
 * business, no customer and no draft, so it does not touch the promise the
 * portal makes on screen. The counts are row counts of the app's own
 * housekeeping tables — how many sessions are open, how many requests are
 * waiting — and not of anybody's work.
 */
app.get('/api/platform/retention', wrap(async (req, res) => {
  const { rows } = await q(`
    SELECT
      (SELECT count(*) FROM sessions)                                        AS sessions,
      (SELECT count(*) FROM sessions WHERE expires_at < now())               AS sessions_lapsed,
      (SELECT count(*) FROM connect_states WHERE expires_at < now())         AS connects_spent,
      (SELECT count(*) FROM login_attempts)                                  AS throttle_rows,
      (SELECT count(*) FROM password_reset_requests WHERE status = 'OPEN')   AS resets_open,
      (SELECT count(*) FROM password_reset_requests
        WHERE status = 'OPEN' AND id_image IS NOT NULL)                      AS ids_held,
      (SELECT count(*) FROM password_reset_requests WHERE status <> 'OPEN')  AS resets_resolved,
      (SELECT count(*) FROM password_reset_requests
        WHERE status <> 'OPEN' AND id_image IS NOT NULL)                     AS ids_orphaned,
      (SELECT count(*) FROM action_logs)                                     AS logs,
      (SELECT min(created_at) FROM action_logs)                              AS oldest_log
  `);
  res.json({ ok: true, policy: describePolicy(), held: rows[0] });
}));

app.get('/api/platform/reset-requests', wrap(async (req, res) => {
  const status = String(req.query.status ?? 'OPEN').toUpperCase();
  if (!['OPEN', 'APPROVED', 'REJECTED', 'ALL'].includes(status)) {
    throw new HttpError(400, 'unknown status');
  }
  const { rows } = await q(
    `SELECT r.id, r.email, r.status, r.note, r.id_kind, r.ip,
            r.created_at, r.resolved_at, r.resolved_note,
            r.id_image IS NOT NULL AS has_id,
            u.display_name, u.is_active,
            r.user_id IS NOT NULL AS account_exists,
            COALESCE(
              (SELECT string_agg(b.name || ' (' || ub.role || ')', ', ')
                 FROM user_businesses ub JOIN businesses b ON b.id = ub.business_id
                WHERE ub.user_id = r.user_id), '') AS floors,
            v.email AS resolved_by_email
       FROM password_reset_requests r
       LEFT JOIN users u ON u.id = r.user_id
       LEFT JOIN users v ON v.id = r.resolved_by
      WHERE ($1 = 'ALL' OR r.status = $1)
      ORDER BY r.created_at DESC
      LIMIT 200`, [status]);
  res.json({ requests: rows, open: rows.filter((r) => r.status === 'OPEN').length });
}));

/** The ID itself, one request at a time, operator only and never cached. */
app.get('/api/platform/reset-requests/:id/id', wrap(async (req, res) => {
  const id = assertUuid(req.params.id, 'request_id');
  const { rows } = await q(
    'SELECT id_image, id_mime FROM password_reset_requests WHERE id = $1', [id]);
  if (!rows[0]?.id_image) throw new HttpError(404, 'no ID on that request');
  res.setHeader('content-type', rows[0].id_mime ?? 'image/jpeg');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('content-disposition', 'inline');
  res.send(rows[0].id_image);
}));

/**
 * Approve: a new temporary password, shown once, and the account is made to
 * change it before it can do anything. Every session it had is dropped,
 * because a reset is usually asked for when somebody else may be in there.
 *
 * The ID image is deleted here. The operator keeps the record — who asked,
 * when, what kind of document they showed, who approved it — and not the
 * document, which is the part that would be a liability sitting in a
 * database for years.
 */
app.post('/api/platform/reset-requests/:id/approve', wrap(async (req, res) => {
  const id = assertUuid(req.params.id, 'request_id');
  const { rows } = await q(
    'SELECT * FROM password_reset_requests WHERE id = $1', [id]);
  const request = rows[0];
  if (!request) throw new HttpError(404, 'no such request');
  if (request.status !== 'OPEN') throw new HttpError(409, 'that request is already resolved');
  if (!request.user_id) {
    throw new HttpError(409,
      'there is no account for that address, so there is nothing to reset');
  }

  const password = crypto.randomBytes(12).toString('base64url');
  const hash = await hashPassword(password);

  await tx(async (client) => {
    await client.query(
      `UPDATE users SET password_hash = $2, must_change_password = true
        WHERE id = $1`, [request.user_id, hash]);
    // Everything signed in as them goes: the reset exists because the
    // account may be in somebody else's hands.
    await client.query('DELETE FROM sessions WHERE user_id = $1', [request.user_id]);
    await client.query(
      `UPDATE password_reset_requests
          SET status = 'APPROVED', resolved_at = now(), resolved_by = $2,
              resolved_note = $3,
              -- The ID has done its job. Keeping it would mean holding
              -- identity documents indefinitely for no further purpose.
              id_image = NULL, id_mime = NULL
        WHERE id = $1`,
      [id, req.user.id, String(req.body?.note ?? '').trim().slice(0, 500) || null]);
  });

  res.json({
    ok: true,
    email: request.email,
    password,
    note: 'Shown once. Hand it over yourself — nothing is emailed. They will '
      + 'be made to set their own before they can use the dashboard.',
  });
}));

/** Turn one down. The ID goes the same way: it was only ever for this. */
app.post('/api/platform/reset-requests/:id/reject', wrap(async (req, res) => {
  const id = assertUuid(req.params.id, 'request_id');
  const { rowCount } = await q(
    `UPDATE password_reset_requests
        SET status = 'REJECTED', resolved_at = now(), resolved_by = $2,
            resolved_note = $3, id_image = NULL, id_mime = NULL
      WHERE id = $1 AND status = 'OPEN'`,
    [id, req.user.id, String(req.body?.note ?? '').trim().slice(0, 500) || null]);
  if (!rowCount) throw new HttpError(409, 'that request is already resolved');
  res.json({ ok: true });
}));

/** Suspend or restore a floor. Suspended businesses disappear from their own
 *  dashboards but nothing is deleted. */
app.patch('/api/platform/businesses/:id', wrap(async (req, res) => {
  const id = assertUuid(req.params.id, 'business_id');
  if (typeof req.body?.is_active !== 'boolean') {
    throw new HttpError(400, 'is_active must be true or false');
  }
  const { rows } = await q(
    `UPDATE businesses SET is_active = $2 WHERE id = $1
     RETURNING id, code, name, is_active`,
    [id, req.body.is_active],
  );
  if (!rows[0]) throw new HttpError(404, 'business not found');
  // Suspending shuts a floor the same way closing does, so the sockets on it
  // have to go for the same reason — scope is re-read per request, a socket
  // is not. Restoring leaves them alone: a reconnect brings the floor back.
  const sockets = req.body.is_active ? 0 : closeFloorSockets(id);
  res.json({ ok: true, business: rows[0], sockets });
}));

/**
 * Open a floor its owner closed or paused.
 *
 * Only here, and that is the point. A close takes the floor out of its own
 * people's scope, so there is no screen left for them to undo it from — the
 * operator is the way back, which makes closing a decision rather than a
 * toggle. Nothing was deleted, so this is one column and the floor is whole:
 * same orders, same messages, same notes, same desks where they stood.
 *
 * A paused subscription goes back to what it actually was, from
 * `paused_from`. A cancelled one is left cancelled on purpose — the floor is
 * open again, but what it pays is the operator's to set, in the card beside
 * this, rather than something a restore quietly decides.
 */
app.post('/api/platform/businesses/:id/restore', wrap(async (req, res) => {
  const id = assertUuid(req.params.id, 'business_id');
  const { rows: found } = await q(
    'SELECT id, code, name, closed_at, closed_reason FROM businesses WHERE id = $1', [id]);
  const business = found[0];
  if (!business) throw new HttpError(404, 'business not found');
  if (!business.closed_at) throw new HttpError(409, 'this office is not closed');

  const restored = await tx(async (client) => {
    const { rows } = await client.query(
      `UPDATE businesses SET closed_at = NULL, closed_reason = NULL, closed_by = NULL
        WHERE id = $1
        RETURNING id, code, name, is_active, business_type`,
      [id]);
    await client.query(
      `UPDATE subscriptions
          SET status = COALESCE(paused_from, status), paused_from = NULL
        WHERE business_id = $1 AND status = 'PAUSED'`,
      [id]);
    await logAction(client, {
      businessId: id,
      action: 'OFFICE_REOPENED',
      actor: req.user.email,
      actorUserId: req.user.id,
      detail: { code: business.code, was: business.closed_reason },
    });
    return rows[0];
  });

  res.json({ ok: true, business: restored, was: business.closed_reason });
}));

/** Accounts, so a new customer can be handed their own sign-in. */
app.get('/api/platform/users', wrap(async (_req, res) => {
  const { rows } = await q(
    `SELECT u.id, u.email, u.display_name, u.is_active, u.is_platform_owner,
            u.created_at, u.last_login_at,
            -- business_id rides along because the access chips in the portal
            -- are controls now rather than a read-out: each one revokes or
            -- changes a role, and both are addressed by id.
            COALESCE(json_agg(json_build_object(
                       'business_id', b.id, 'code', b.code,
                       'name', b.name, 'role', ub.role)
                     ORDER BY b.code) FILTER (WHERE b.id IS NOT NULL), '[]') AS access
       FROM users u
  LEFT JOIN user_businesses ub ON ub.user_id = u.id
  LEFT JOIN businesses b ON b.id = ub.business_id
   GROUP BY u.id
   ORDER BY u.created_at`,
  );
  res.json(rows);
}));

/**
 * Put a person on a floor. The only route in the app that creates an account
 * or grants anybody access to a business, and it is behind
 * `requirePlatformOwner` with the rest of the portal — so inviting a business
 * owner is the operator's act and nobody else's. There is no sign-up page, no
 * tenant-side invite, and nothing here can set `is_platform_owner`: a second
 * operator is refused by `users_single_platform_owner` even if some future
 * route tried, and the way to move it is `scripts/transfer-owner.js`.
 */
app.post('/api/platform/users', wrap(async (req, res) => {
  const businessId = assertUuid(req.body?.business_id, 'business_id');
  const role = req.body?.role ?? 'owner';
  if (!['owner', 'reviewer'].includes(role)) throw new HttpError(400, 'role must be owner or reviewer');

  // Checked before the account is made, or a business id that does not exist
  // creates the user, fails the grant on the foreign key and answers 500 —
  // leaving an account behind that nobody asked for and nobody can use.
  const { rows: target } = await q('SELECT id, name FROM businesses WHERE id = $1', [businessId]);
  if (!target[0]) throw new HttpError(404, 'business not found');

  // Generated here rather than chosen, so a password is never typed into the
  // portal and never travels in a request body.
  const password = crypto.randomBytes(12).toString('base64url');
  const user = await createUser({
    email: req.body?.email,
    password,
    displayName: req.body?.display_name,
  }).catch((err) => {
    if (err.code === '23505') throw new HttpError(409, 'an account already uses that email');
    throw err;
  });
  await grantBusiness(user.id, businessId, role);
  // Same rule as handing a floor over: the operator chose this password, so
  // it is temporary by definition and the account must set its own before
  // it can do anything. Leaving it off here would mean the invite form and
  // the new-office form handed out two different kinds of password, which
  // is the sort of difference nobody remembers a month later.
  await q('UPDATE users SET must_change_password = true WHERE id = $1', [user.id]);

  // The only time this password is ever readable.
  res.status(201).json({ ok: true, user, password, must_change_password: true });
}));

/**
 * Shut a person out, now rather than eventually.
 *
 * Deleting the grant is only half of it, and the quiet half is the one that
 * matters. REST closes by itself: `resolveSession()` re-reads
 * `user_businesses` on every single request, so the next call a revoked
 * person makes already sees the smaller scope. The **socket** does not —
 * `io.use()` resolves the user once at connect and the socket stays in its
 * `biz:<uuid>` rooms, so without this an open dashboard keeps receiving that
 * floor's approvals, drafts and logs until somebody reloads the page.
 *
 * So both: the sessions go, which stops the cookie resolving at all, and any
 * socket this process is holding for them is disconnected, which makes the
 * dashboard reconnect and be turned away. A second backend instance holds its
 * own sockets and this cannot reach them — theirs drop on their next
 * reconnect, when the session is gone. On a serverless deployment there are
 * no sockets to begin with, so the session delete is the whole of it.
 */
async function endAccess(userId) {
  const sessions = await dropSessions(userId);
  let sockets = 0;
  for (const socket of io.sockets.sockets.values()) {
    if (socket.data?.user?.id === userId) { socket.disconnect(true); sockets += 1; }
  }
  return { sessions, sockets };
}

/** The floors this account is on, for logging a change against each of them. */
async function floorsOf(userId) {
  const { rows } = await q(
    `SELECT ub.business_id, ub.role, b.code FROM user_businesses ub
       JOIN businesses b ON b.id = ub.business_id
      WHERE ub.user_id = $1`, [userId]);
  return rows;
}

const readUser = async (id) => (await q(
  `SELECT id, email, display_name, is_active, is_platform_owner FROM users WHERE id = $1`,
  [id])).rows[0] ?? null;

/**
 * Take a person off one floor, or change what they may do on it.
 *
 * `PUT` with a role grants or re-grants — the same upsert the invite uses, so
 * moving somebody from reviewer to owner is this and not a second account.
 * `DELETE` revokes. Both are the operator's, like every other write in here.
 */
app.put('/api/platform/users/:id/access/:businessId', wrap(async (req, res) => {
  const userId = assertUuid(req.params.id, 'user_id');
  const businessId = assertUuid(req.params.businessId, 'business_id');
  const role = req.body?.role;
  if (!['owner', 'reviewer'].includes(role)) {
    throw new HttpError(400, 'role must be owner or reviewer');
  }
  const user = await readUser(userId);
  if (!user) throw new HttpError(404, 'account not found');
  const { rows: business } = await q(
    'SELECT id, code, name FROM businesses WHERE id = $1', [businessId]);
  if (!business[0]) throw new HttpError(404, 'business not found');

  await grantBusiness(userId, businessId, role);
  await tx((client) => logAction(client, {
    businessId,
    action: 'ACCESS_GRANTED',
    actor: req.user.email,
    actorUserId: req.user.id,
    detail: { account: user.email, role },
  }));
  // A demotion takes effect on the next request by itself, but the socket
  // they already hold was scoped at connect — so it is closed either way.
  const ended = await endAccess(userId);
  res.json({ ok: true, user, business: business[0], role, ...ended });
}));

app.delete('/api/platform/users/:id/access/:businessId', wrap(async (req, res) => {
  const userId = assertUuid(req.params.id, 'user_id');
  const businessId = assertUuid(req.params.businessId, 'business_id');
  const user = await readUser(userId);
  if (!user) throw new HttpError(404, 'account not found');

  const gone = await revokeBusiness(userId, businessId);
  if (!gone) throw new HttpError(404, 'that account is not on that business');

  await tx((client) => logAction(client, {
    businessId,
    action: 'ACCESS_REVOKED',
    actor: req.user.email,
    actorUserId: req.user.id,
    detail: { account: user.email },
  }));
  const ended = await endAccess(userId);

  // A floor can be left with nobody on it — the operator opens one that way
  // and the portal says so in amber. It is reported rather than refused,
  // because refusing would make "replace this owner" depend on doing it in
  // the right order, and the state is both visible and one invite from fixed.
  const owners = await ownersOf([businessId]);
  res.json({ ok: true, user, owners_left: (owners[businessId] ?? []).length, ...ended });
}));

/**
 * Switch a whole account off, or back on.
 *
 * Wider than a revoke and simpler: `resolveSession()` joins on `u.is_active`,
 * so a switched-off account resolves no session anywhere, on any floor. The
 * row stays, with its grants, so switching it back on restores exactly what
 * it had — which is what you want for somebody on leave, or an account you
 * suspect rather than one you are finished with.
 *
 * The operator cannot switch themselves off. There would be no way back: no
 * route can set the flag or reactivate an account except this one, and it
 * needs an operator to call it, so the deployment would be locked out of its
 * own portal until somebody opened psql.
 */
app.patch('/api/platform/users/:id', wrap(async (req, res) => {
  const userId = assertUuid(req.params.id, 'user_id');
  if (typeof req.body?.is_active !== 'boolean') {
    throw new HttpError(400, 'is_active must be true or false');
  }
  const user = await readUser(userId);
  if (!user) throw new HttpError(404, 'account not found');
  if (user.is_platform_owner && req.body.is_active === false) {
    throw new HttpError(409,
      'that is the platform operator — switching it off would lock this deployment '
      + 'out of its own portal. Move the role with scripts/transfer-owner.js first.');
  }

  const floors = await floorsOf(userId);
  const updated = await setUserActive(userId, req.body.is_active);
  // One line per floor they are on, because each floor's own log is where a
  // person goes to find out why somebody stopped appearing.
  await tx(async (client) => {
    for (const floor of floors) {
      await logAction(client, {
        businessId: floor.business_id,
        action: req.body.is_active ? 'ACCOUNT_REACTIVATED' : 'ACCOUNT_DEACTIVATED',
        actor: req.user.email,
        actorUserId: req.user.id,
        detail: { account: user.email, role: floor.role },
      });
    }
  });

  // Switching an account back on does not hand it a session; it signs in
  // again like anybody else.
  const ended = req.body.is_active ? { sessions: 0, sockets: 0 } : await endAccess(userId);
  res.json({ ok: true, user: updated, floors: floors.map((f) => f.code), ...ended });
}));

// ---------------------------------------------------------- internal REST
// For n8n only. The browser never sends this header.

app.use('/api/internal', (req, _res, next) => {
  if (!secretsMatch(req.get('x-internal-token'), INTERNAL_TOKEN)) {
    return next(new HttpError(401, 'bad or missing x-internal-token'));
  }
  next();
});

/**
 * The scheduled sweep, for a host where nothing holds a timer.
 *
 * Its own door rather than a second credential on `/api/internal/*`, because
 * what arrives is a scheduler and not n8n: Vercel sends
 * `Authorization: Bearer $CRON_SECRET` and nothing else, and teaching the
 * internal middleware to accept that would hand every internal route a
 * second key. This one path, one secret, and the same `sweepRetention()` the
 * hourly timer calls — there is still one implementation of the policy.
 *
 * Three things worth keeping:
 *
 *   * **Unset means shut.** With no `CRON_SECRET` the route refuses rather
 *     than running unauthenticated, which is the same reasoning as the setup
 *     route refusing the development token: a guard with no value is not a
 *     guard, and Vercel's own documentation is explicit that a scheduled path
 *     is a public URL. The sweep then does not run, loudly, in the schedule
 *     log — which is the failure you want, because the other way round is a
 *     stranger being able to run it.
 *   * **Timing-safe.** `secretsMatch()`, not `===`.
 *   * **A failed rule is a failed run.** The internal route answers 200 with
 *     `ok: false` because a person is reading it. Nobody reads this one, so a
 *     rule that failed has to come back as a 500 or it is a green tick over a
 *     policy that did not run.
 *
 * POST because that is what a Vercel path schedule sends by default.
 */
app.post('/api/cron/retention', wrap(async (req, res) => {
  const secret = process.env.CRON_SECRET ?? '';
  if (!secret) {
    throw new HttpError(503, 'this deployment has no CRON_SECRET set, so the '
      + 'scheduled sweep is refused rather than run unauthenticated');
  }
  if (!secretsMatch(req.get('authorization'), `Bearer ${secret}`)) {
    throw new HttpError(401, 'bad or missing cron authorization');
  }

  const { swept, failures } = await sweepRetention(q);
  if (failures.length) {
    // Visible as a failed run rather than a green tick over a policy that
    // only half happened.
    return res.status(500).json({ ok: false, swept, failures });
  }
  return res.json({ ok: true, swept });
}));

/**
 * Run the sweep now.
 *
 * It lives under `/api/internal/*` because the deployment that needs it is
 * the serverless one, where nothing holds a timer and the caller is a cron
 * rather than a person — the same door n8n comes through. On a host with a
 * process the hourly timer already does this and calling it is merely
 * harmless.
 */
app.post('/api/internal/retention/sweep', wrap(async (req, res) => {
  const { swept, failures } = await sweepRetention(q);
  // A rule that failed is reported rather than thrown: the other rules did
  // run, and a cron that sees a 500 learns nothing about which.
  res.json({ ok: failures.length === 0, swept, failures });
}));


/** Claim a desk for a run. 423 if the agent is paused, which aborts the run. */
/**
 * Take a desk for a job. The only way an agent moves to WORKING, whoever is
 * asking: n8n through /api/internal/agents/checkout, or the backend's own
 * runner in desks.js. A paused desk and a suspended floor refuse here, once,
 * rather than in two places that could drift apart.
 *
 * Comes back with the desk's enabled skills and its memory, because a prompt
 * built without them is a stranger doing the job.
 */
async function claimDesk({ department, businessId = null, businessCode = null, message, actor = 'n8n' }) {
  const result = await tx(async (client) => {
    const { rows } = await client.query(
      `SELECT ag.id, ag.business_id, ag.status,
              ${FLOOR_OPEN} AS open, b.closed_at, b.closed_reason
         FROM agents ag JOIN businesses b ON b.id = ag.business_id
        WHERE ag.department = $1
          AND ag.removed_at IS NULL
          AND ($2::uuid IS NULL OR ag.business_id = $2::uuid)
          AND ($3::text IS NULL OR b.code = $3::text)
        FOR UPDATE OF ag`,
      [department, businessId ?? null, businessCode ?? null],
    );
    const target = rows[0];
    if (!target) return { notFound: true };
    if (!target.open) return { shut: shutBody(target) };
    if (target.status === 'PAUSED') return { paused: true, agentId: target.id };

    const { rows: updated } = await client.query(
      `UPDATE agents SET status = 'WORKING', last_message = $2
        WHERE id = $1 AND status <> 'PAUSED'
        RETURNING ${AGENT_COLUMNS}`,
      [target.id, message],
    );
    await logAction(client, {
      businessId: target.business_id,
      agentId: target.id,
      action: 'AGENT_CHECKOUT',
      actor,
      detail: { department, task: message },
    });
    return { agent: updated[0] };
  });

  if (result.agent) {
    const [skills, memory] = await Promise.all([
      readEnabledSkills(result.agent.id),
      readMemory(q, result.agent.id),
    ]);
    return { ...result, skills, memory };
  }
  return result;
}

app.post('/api/internal/agents/checkout', wrap(async (req, res) => {
  const { business_code: businessCode, department } = req.body ?? {};
  const businessId = req.body?.business_id;
  const message = req.body?.task ? String(req.body.task).slice(0, 500) : 'Working';
  if (!department) throw new HttpError(400, 'department is required');
  if (!businessId && !businessCode) {
    throw new HttpError(400, 'business_id or business_code is required');
  }
  if (businessId) assertUuid(businessId, 'business_id');

  const result = await claimDesk({ department, businessId, businessCode, message });
  if (result.notFound) throw new HttpError(404, 'no agent for that business and department');
  if (result.shut) { res.status(423).json(result.shut); return; }
  if (result.paused) {
    res.status(423).json({ ok: false, status: 'PAUSED', agent_id: result.agentId,
      error: 'agent is paused — abort this run' });
    return;
  }
  // The enabled skills go back with the agent so n8n can shape the prompt
  // around what this desk is actually meant to do — and, beside them, what
  // it has learnt from the jobs before this one. Skills are what the desk
  // can do; memory is what it knows about this particular business, and a
  // desk without it starts every run as a stranger.
  res.json({ ok: true, agent: result.agent, skills: result.skills, memory: result.memory });
}));

/**
 * Put a draft in the queue. The one way a PENDING row is created, whether the
 * draft came from n8n or from the backend's own runner — so the promise that
 * nothing reaches a customer unread is kept in a single place.
 */
async function fileDraft({ agentId, payload, actor = 'n8n' }) {
  return tx(async (client) => {
    const { rows: agents } = await client.query(
      `SELECT ag.id, ag.business_id, ag.status, ag.removed_at,
              ${FLOOR_OPEN} AS open, b.closed_at, b.closed_reason
         FROM agents ag JOIN businesses b ON b.id = ag.business_id
        WHERE ag.id = $1 FOR UPDATE OF ag`, [agentId]);
    const agent = agents[0];
    if (!agent || agent.removed_at) return { notFound: true };
    if (!agent.open) return { shut: shutBody(agent) };
    if (agent.status === 'PAUSED') return { paused: true };

    const { rows } = await client.query(
      `INSERT INTO approvals (business_id, agent_id, payload_json)
       VALUES ($1, $2, $3::jsonb)
       RETURNING id, business_id, agent_id, status, payload_json, created_at`,
      [agent.business_id, agent.id, JSON.stringify(payload)],
    );
    const approval = rows[0];

    await settleAgent(client, {
      agentId: agent.id,
      businessId: agent.business_id,
      status: 'AWAITING_APPROVAL',
      message: payload.title ? String(payload.title).slice(0, 500) : 'Awaiting approval',
    });
    await logAction(client, {
      businessId: agent.business_id,
      agentId: agent.id,
      approvalId: approval.id,
      action: 'DRAFT_SUBMITTED',
      actor,
      detail: { type: payload.type ?? null, channel: payload.channel ?? null },
    });
    return { approval };
  });
}

/** File a draft for human review. */
app.post('/api/internal/approvals', wrap(async (req, res) => {
  const agentId = assertUuid(req.body?.agent_id, 'agent_id');
  const payload = req.body?.payload ?? req.body?.payload_json;
  if (!payload || typeof payload !== 'object') {
    throw new HttpError(400, 'payload object is required');
  }
  if (!payload.draft) throw new HttpError(400, 'payload.draft is required');

  const result = await fileDraft({ agentId, payload });

  if (result.notFound) throw new HttpError(404, 'agent not found');
  if (result.shut) { res.status(423).json(result.shut); return; }
  if (result.paused) {
    res.status(423).json({ ok: false, status: 'PAUSED',
      error: 'agent is paused — draft not filed' });
    return;
  }
  res.status(201).json({ ok: true, approval: result.approval });
}));

/**
 * Pull a post in from a platform, or record one the bot has just published.
 * Keyed on (platform, external_id), so re-importing the same post updates the
 * copy here instead of making a second one.
 */
app.post('/api/internal/posts', wrap(async (req, res) => {
  const { business_code: businessCode, title, body } = req.body ?? {};
  const businessId = req.body?.business_id;
  const department = req.body?.department ?? 'Marketing';
  const targets = req.body?.targets;
  if (!title || !body) throw new HttpError(400, 'title and body are required');
  if (!Array.isArray(targets) || !targets.length) {
    throw new HttpError(400, 'targets must be a non-empty list');
  }
  for (const t of targets) {
    if (!PLATFORMS.includes(t?.platform)) throw new HttpError(400, `unknown platform: ${t?.platform}`);
  }
  if (!businessId && !businessCode) {
    throw new HttpError(400, 'business_id or business_code is required');
  }
  if (businessId) assertUuid(businessId, 'business_id');

  const result = await tx(async (client) => {
    const { rows: found } = await client.query(
      `SELECT b.id, ${FLOOR_OPEN} AS open, b.closed_at, b.closed_reason
         FROM businesses b
        WHERE ($1::uuid IS NULL OR b.id = $1::uuid)
          AND ($2::text IS NULL OR b.code = $2::text)`,
      [businessId ?? null, businessCode ?? null],
    );
    const business = found[0];
    if (!business) return { notFound: true };
    if (!business.open) return { shut: shutBody(business) };

    // Which account each copy is on. A post that comes in from the platform
    // belongs to the account it was found on; told only a platform, that is
    // unambiguous while the business has one account there.
    const { rows: accounts } = await client.query(
      `SELECT id, platform, label FROM platform_accounts
        WHERE business_id = $1 ORDER BY platform, created_at`, [business.id]);
    const resolved = [];
    for (const target of targets) {
      let account = null;
      if (target.account_id) {
        account = accounts.find((a) => a.id === target.account_id);
      } else {
        const here = accounts.filter((a) => a.platform === target.platform);
        if (here.length === 1) [account] = here;
      }
      if (!account) {
        return { noAccount: target.platform, several:
          accounts.filter((a) => a.platform === target.platform).length > 1 };
      }
      resolved.push({ ...target, account });
    }

    // Does one of these copies already exist here?
    const withIds = resolved.filter((t) => t.external_id);
    let postId = null;
    if (withIds.length) {
      const { rows } = await client.query(
        `SELECT p.id FROM social_posts p
           JOIN social_post_targets t ON t.post_id = p.id
          WHERE p.business_id = $1
            AND (t.account_id, t.external_id) IN (
              SELECT * FROM unnest($2::uuid[], $3::text[]))
          LIMIT 1`,
        [business.id, withIds.map((t) => t.account.id),
         withIds.map((t) => String(t.external_id))],
      );
      postId = rows[0]?.id ?? null;
    }

    const { rows: agents } = await client.query(
      `SELECT id FROM agents WHERE business_id = $1 AND department = $2`,
      [business.id, department],
    );
    const agentId = agents[0]?.id ?? null;

    if (postId) {
      await client.query(
        `UPDATE social_posts SET title = $2, body = $3, media_url = $4, status = 'PUBLISHED'
          WHERE id = $1`,
        [postId, title, body, req.body?.media_url ?? null],
      );
    } else {
      const { rows } = await client.query(
        `INSERT INTO social_posts (business_id, agent_id, title, body, media_url, status)
         VALUES ($1, $2, $3, $4, $5, 'PUBLISHED')
         RETURNING id`,
        [business.id, agentId, title, body, req.body?.media_url ?? null],
      );
      postId = rows[0].id;
    }

    for (const target of resolved) {
      await client.query(
        `INSERT INTO social_post_targets
           (post_id, account_id, platform, external_id, state, last_synced_at)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (post_id, account_id) DO UPDATE
           SET external_id = EXCLUDED.external_id,
               state = EXCLUDED.state,
               last_synced_at = now(),
               last_error = NULL`,
        [postId, target.account.id, target.account.platform, target.external_id ?? null,
         target.external_id ? 'PUBLISHED' : 'NOT_PUBLISHED'],
      );
    }

    await logAction(client, {
      businessId: business.id,
      agentId,
      action: 'POST_SYNCED_IN',
      actor: 'n8n',
      detail: { accounts: resolved.map((t) => t.account.label) },
    });
    return { postId };
  });

  if (result.notFound) throw new HttpError(404, 'business not found');
  if (result.shut) { res.status(423).json(result.shut); return; }
  // A copy with no account behind it has nowhere to live and nothing to be
  // published with, so it is refused here rather than written as a row that
  // can never sync.
  if (result.noAccount) {
    throw new HttpError(400, result.several
      ? `this business has several ${result.noAccount} accounts — name one by account_id`
      : `no ${result.noAccount} account is connected to this business`);
  }
  res.status(201).json({ ok: true, post: await readPost(result.postId) });
}));

/**
 * The Marketing desk files a promo it has written.
 *
 * This is the one place a desk puts a post of its own on the floor, and it is
 * deliberately the same gate a person goes through: the post is written as a
 * draft, its copies are marked PUBLISH_PENDING, and an approval carrying the
 * caption is filed on the desk. Approving it runs the post sync; turning it
 * down puts the copies back to NOT_PUBLISHED and replays the brief with the
 * feedback, so the desk rewrites the caption instead of the work being lost.
 *
 * `post_id` means this is that rewrite: the same post is updated rather than a
 * second one appearing next to the first.
 */
app.post('/api/internal/posts/draft', wrap(async (req, res) => {
  const department = req.body?.department ?? 'Marketing';
  const title = String(req.body?.title ?? '').trim();
  const body = String(req.body?.body ?? '').trim();
  if (!title) throw new HttpError(400, 'title is required');
  if (!body) throw new HttpError(400, 'body is required');
  const mediaUrl = req.body?.media_url ? String(req.body.media_url) : null;
  const productId = req.body?.product_id
    ? assertUuid(req.body.product_id, 'product_id') : null;
  const existingPostId = req.body?.post_id
    ? assertUuid(req.body.post_id, 'post_id') : null;

  const businessCode = req.body?.business_code ?? null;
  const askedBusinessId = req.body?.business_id
    ? assertUuid(req.body.business_id, 'business_id') : null;
  if (!askedBusinessId && !businessCode) {
    throw new HttpError(400, 'business_id or business_code is required');
  }
  const { rows: businesses } = await q(
    `SELECT id FROM businesses
      WHERE ($1::uuid IS NULL OR id = $1::uuid)
        AND ($2::text IS NULL OR code = $2::text)`,
    [askedBusinessId, businessCode]);
  const business = businesses[0];
  if (!business) throw new HttpError(404, 'business not found');
  const closed = await internalGate(business.id);
  if (closed) { res.status(423).json(closed); return; }
  const businessId = business.id;

  const accounts = await accountsFor(businessId, req.body ?? {});
  const wrong = accounts.filter((a) => !POSTABLE.includes(a.platform));
  if (wrong.length) {
    throw new HttpError(400,
      `${wrong.map((a) => a.label).join(', ')} cannot take a post`);
  }

  const result = await tx(async (client) => {
    const { rows: agents } = await client.query(
      `SELECT id, status, removed_at FROM agents
        WHERE business_id = $1 AND department = $2 FOR UPDATE`,
      [businessId, department]);
    const desk = agents[0];
    if (!desk || desk.removed_at) return { noDesk: true };
    if (desk.status === 'PAUSED') return { paused: true };

    let postId = existingPostId;
    if (postId) {
      const { rows } = await client.query(
        `UPDATE social_posts SET title = $2, body = $3, media_url = $4, agent_id = $5
          WHERE id = $1 AND business_id = $6 RETURNING id`,
        [postId, title, body, mediaUrl, desk.id, businessId]);
      if (!rows[0]) return { noPost: true };
    } else {
      const { rows } = await client.query(
        `INSERT INTO social_posts (business_id, agent_id, title, body, media_url, status)
         VALUES ($1, $2, $3, $4, $5, 'DRAFT') RETURNING id`,
        [businessId, desk.id, title, body, mediaUrl]);
      postId = rows[0].id;
    }

    await syncTargets(client, postId, accounts);
    // On its way out, so nothing reads as a post that is merely sitting there.
    await client.query(
      `UPDATE social_post_targets SET state = 'PUBLISH_PENDING', last_error = NULL
        WHERE post_id = $1 AND account_id = ANY($2::uuid[]) AND state <> 'PUBLISHED'`,
      [postId, accounts.map((a) => a.id)]);

    // What a rejection replays. Built here rather than taken from the request,
    // so a rewrite always knows the product, the shops and the post it is for.
    const source = {
      ...(req.body?.source ?? {}),
      business_id: businessId,
      department,
      product_id: productId,
      brief: req.body?.brief ?? null,
      account_ids: accounts.map((a) => a.id),
      post_id: postId,
    };
    const { rows: filed } = await client.query(
      `INSERT INTO approvals (business_id, agent_id, payload_json)
       VALUES ($1, $2, $3::jsonb)
       RETURNING id, business_id, agent_id, status, payload_json, created_at`,
      [businessId, desk.id, JSON.stringify({
        type: 'post_promo',
        title: `Post "${title}" to ${accounts.map((a) => a.label).join(', ')}`,
        draft: body,
        channel: accounts[0].platform,
        post_id: postId,
        product_id: productId,
        media_url: mediaUrl,
        platforms: [...new Set(accounts.map((a) => a.platform))],
        targets: accounts.map((a) => ({ account_id: a.id, platform: a.platform,
          label: a.label })),
        source,
      })]);
    const approval = filed[0];

    await settleAgent(client, {
      agentId: desk.id,
      businessId,
      status: 'AWAITING_APPROVAL',
      message: `Promo for ${accounts.map((a) => a.label).join(', ')}`,
    });
    await logAction(client, {
      businessId,
      agentId: desk.id,
      approvalId: approval.id,
      action: 'DRAFT_SUBMITTED',
      actor: 'n8n',
      detail: { type: 'post_promo', post_id: postId, product_id: productId,
        rewrite: Boolean(existingPostId) },
    });
    return { postId, approval };
  });

  if (result.noDesk) throw new HttpError(404, `no ${department} desk on this floor`);
  if (result.noPost) throw new HttpError(404, 'post not found on this business');
  if (result.paused) {
    res.status(423).json({ ok: false, status: 'PAUSED',
      error: 'the desk is paused — draft not filed' });
    return;
  }
  res.status(201).json({ ok: true, approval: result.approval,
    post: await readPost(result.postId) });
}));

/**
 * The catalogue, for a desk that has to pick something to sell. Only what is
 * on an open floor, and only the fields a caption is written from.
 */
app.get('/api/internal/products', wrap(async (req, res) => {
  const businessCode = req.query.business_code ?? null;
  const businessId = req.query.business_id
    ? assertUuid(req.query.business_id, 'business_id') : null;
  const { rows } = await q(
    `SELECT p.id, p.business_id, p.sku, p.name, p.description, p.price, p.currency,
            p.stock, p.images, p.status, b.code AS business_code, b.name AS business_name,
            b.business_type
       FROM products p
       JOIN businesses b ON b.id = p.business_id AND ${FLOOR_OPEN}
      WHERE ($1::uuid IS NULL OR p.business_id = $1::uuid)
        AND ($2::text IS NULL OR b.code = $2::text)
        AND p.status <> 'ARCHIVED'
      ORDER BY p.stock > 0 DESC, p.updated_at DESC
      LIMIT 200`,
    [businessId, businessCode]);
  res.json({ products: rows });
}));

/**
 * The only way credentials ever come back out. n8n calls this with the
 * internal token to get the keys for one account, and the read is logged, so
 * there is a record of every time a secret left the database.
 */
/**
 * Every connected account on every floor that is open, so a sweep can fan out
 * without being told what exists. A suspended business is simply not in the
 * list, which is how it stops being swept at all rather than being refused one
 * call at a time.
 *
 * Credentials are not here — they come one account at a time from the route
 * below, which logs each read.
 */
app.get('/api/internal/accounts', wrap(async (req, res) => {
  const KINDS = {
    chat: ['shopee', 'lazada', 'tiktok', 'facebook', 'instagram'],
    market: ['shopee', 'lazada', 'tiktok'],
    live: ['tiktok', 'facebook'],
    post: POSTABLE,
  };
  const wanted = KINDS[String(req.query.kinds ?? '')] ?? PLATFORMS;
  const { rows } = await q(
    `SELECT a.id, a.business_id, a.platform, a.label, a.external_id, a.region,
            a.sync_enabled, a.last_synced_at, b.code AS business_code
       FROM platform_accounts a
       JOIN businesses b ON b.id = a.business_id AND ${FLOOR_OPEN}
      WHERE a.platform = ANY($1::text[])
      ORDER BY b.code, a.platform, a.label`,
    [wanted]);
  res.json({ accounts: rows });
}));

/** The floors that are open, for a sweep that runs per business. */
app.get('/api/internal/businesses', wrap(async (_req, res) => {
  const { rows } = await q(
    `SELECT id, code, name, business_type, timezone, currency
       FROM businesses WHERE is_active ORDER BY code`);
  res.json({ businesses: rows });
}));

app.get('/api/internal/accounts/:id/credentials', wrap(async (req, res) => {
  const accountId = assertUuid(req.params.id, 'account_id');
  const account = await readAccountRow(accountId);
  if (!account) throw new HttpError(404, 'account not found');

  const { rows: business } = await q(
    'SELECT is_active, closed_at, closed_reason FROM businesses WHERE id = $1',
    [account.business_id]);
  if (!business[0]?.is_active || business[0]?.closed_at) {
    res.status(423).json(shutBody(business[0]));
    return;
  }
  if (!account.sync_enabled) {
    res.status(423).json({ ok: false, status: 'SYNC_PAUSED',
      error: `sync is paused for ${account.label}` });
    return;
  }

  await tx((client) => logAction(client, {
    businessId: account.business_id,
    action: 'ACCOUNT_CREDENTIALS_READ',
    actor: 'n8n',
    detail: { platform: account.platform, label: account.label },
  }));

  res.json({
    ok: true,
    account: {
      id: account.id, platform: account.platform, label: account.label,
      external_id: account.external_id, region: account.region,
    },
    credentials: decryptCredentials(account.credentials),
  });
}));

/**
 * Write down what one shop did with one listing. Shared by the route n8n
 * reports to and by the in-process sender, so a listing's state can only
 * ever be set one way — and the delete-after-delist decision is made in one
 * place rather than twice.
 */
async function recordProductListing({ productId, accountId, state, externalId = null,
                                      error = null, delisting = false, actor = 'n8n' }) {
  const product = await readProduct(productId);
  if (!product) throw new HttpError(404, 'product not found');

  await tx(async (client) => {
    await client.query(
      `UPDATE product_listings
          SET state = $3,
              external_id = COALESCE($4, external_id),
              last_synced_at = now(),
              last_error = $5
        WHERE product_id = $1 AND account_id = $2`,
      [productId, accountId, state, externalId, error],
    );
    await client.query(
      `UPDATE platform_accounts
          SET last_synced_at = now(), last_error = $2
        WHERE id = $1`,
      [accountId, state === 'FAILED' ? (error ?? 'listing failed') : null],
    );
    // Listed anywhere at all means the product is out there.
    await client.query(
      `UPDATE products SET status = CASE
           WHEN EXISTS (SELECT 1 FROM product_listings
                         WHERE product_id = $1 AND state = 'LISTED')
           THEN 'LISTED' ELSE 'DRAFT' END
        WHERE id = $1 AND NOT EXISTS (
          SELECT 1 FROM product_listings
           WHERE product_id = $1 AND state IN ('PUBLISH_PENDING','UPDATE_PENDING'))`,
      [productId],
    );
    await logAction(client, {
      businessId: product.business_id,
      // What the shop did, not whether it was the one state we expected. A
      // hide and a delist both succeed into a state that is not LISTED, and
      // calling either a failure puts a lie in the log a seller reads.
      action: { LISTED: 'PRODUCT_LISTED', HIDDEN: 'PRODUCT_HIDDEN',
        NOT_LISTED: 'PRODUCT_DELISTED' }[state] ?? 'PRODUCT_LISTING_FAILED',
      actor,
      detail: { sku: product.sku, state, error },
    });

    // A delete that was waiting on the shops happens here, once none of them
    // still carries it and none is still mid-flight. A shop that refused to
    // take it down keeps the product alive on purpose: deleting it here would
    // leave a listing out there with nothing behind it.
    if (delisting === true) {
      const { rows } = await client.query(
        `SELECT count(*) FILTER (WHERE state IN ('LISTED','PUBLISH_PENDING',
                                                 'UPDATE_PENDING','HIDDEN'))::int AS blocking,
                count(*) FILTER (WHERE state = 'FAILED')::int AS failed
           FROM product_listings WHERE product_id = $1`, [productId]);
      if (rows[0].blocking === 0 && rows[0].failed === 0) {
        await client.query(`DELETE FROM products WHERE id = $1`, [productId]);
        await logAction(client, {
          businessId: product.business_id,
          action: 'PRODUCT_DELETED',
          actor,
          detail: { sku: product.sku, name: product.name, after: 'delist' },
        });
      }
    }
  });
}

/** n8n reports what happened to one product listing. */
app.post('/api/internal/products/:id/listings', wrap(async (req, res) => {
  const productId = assertUuid(req.params.id, 'product_id');
  const accountId = assertUuid(req.body?.account_id, 'account_id');
  const state = req.body?.state;
  if (!['LISTED', 'FAILED', 'NOT_LISTED', 'HIDDEN'].includes(state)) {
    throw new HttpError(400, 'state must be LISTED, HIDDEN, FAILED or NOT_LISTED');
  }

  await recordProductListing({
    productId, accountId, state,
    externalId: req.body?.external_id ?? null,
    error: req.body?.error ?? null,
    delisting: req.body?.delisting === true,
  });

  res.json({ ok: true, product: await readProduct(productId) });
}));

/**
 * Write down what one platform did with one copy of a post. Shared by the
 * route n8n reports to and by the in-process sender, so a copy's state can
 * only ever be set one way. The account is what a result belongs to: two
 * pages on one platform are two rows, not one overwriting the other.
 */
async function recordPostTarget({ postId, accountId, state, externalId = null,
                                  error = null, actor = 'n8n' }) {
  const post = await readPost(postId);
  if (!post) throw new HttpError(404, 'post not found');
  const platform = (post.targets ?? []).find((t) => t.account_id === accountId)?.platform ?? null;

  await tx(async (client) => {
    await client.query(
      `UPDATE social_post_targets
          SET state = $3,
              external_id = COALESCE($4, external_id),
              last_synced_at = now(),
              last_error = $5
        WHERE post_id = $1 AND account_id = $2`,
      [postId, accountId, state, externalId, error],
    );
    // Once nothing is still pending, the post itself is settled again.
    await client.query(
      `UPDATE social_posts SET status = 'PUBLISHED'
        WHERE id = $1 AND NOT EXISTS (
          SELECT 1 FROM social_post_targets
           WHERE post_id = $1 AND state IN ('UPDATE_PENDING', 'PUBLISH_PENDING'))`,
      [postId]);
    // In the same transaction as the state it describes, and inside the
    // shared function so the in-process senders write it too. Without this
    // a post that went out from here changed no log id at all, and the
    // dashboard — which only refetches when that id moves — would sit on
    // "sending" for a copy that is already live.
    await logAction(client, {
      businessId: post.business_id,
      agentId: post.agent_id,
      action: state === 'PUBLISHED' ? 'POST_SYNCED_OUT' : 'POST_SYNC_FAILED',
      actor,
      detail: { platform, state, error },
    });
  });
}

/**
 * The keys of one connected account, for a sender that is about to act as
 * it. The same rule as the token-gated route: never `$env`, and the read is
 * written to the log every time.
 */
async function credentialsForAccount(accountId) {
  if (!accountId) throw new HttpError(400, 'no account to send as');
  const account = await readAccountRow(accountId);
  if (!account) throw new HttpError(404, 'account not found');
  // The same two refusals the token-gated route makes before it hands keys
  // over. Suspension closes a business everywhere, and "everywhere" has to
  // include the path that does not go through HTTP.
  const { rows: business } = await q(
    'SELECT is_active, closed_at, closed_reason FROM businesses WHERE id = $1',
    [account.business_id]);
  if (!business[0]?.is_active || business[0]?.closed_at) {
    throw new HttpError(423, shutBody(business[0]).error);
  }
  if (!account.sync_enabled) {
    throw new HttpError(423, `sync is paused for ${account.label}`);
  }
  await tx((client) => logAction(client, {
    businessId: account.business_id,
    action: 'ACCOUNT_CREDENTIALS_READ',
    actor: 'sender',
    detail: { platform: account.platform, label: account.label },
  }));
  return decryptCredentials(account.credentials);
}

/** n8n reports back what happened to one platform copy. */
app.post('/api/internal/posts/:id/targets', wrap(async (req, res) => {
  const postId = assertUuid(req.params.id, 'post_id');
  const { platform, external_id: externalId, error } = req.body ?? {};
  const state = req.body?.state;
  if (!['PUBLISHED', 'FAILED', 'NOT_PUBLISHED'].includes(state)) {
    throw new HttpError(400, 'state must be PUBLISHED, FAILED or NOT_PUBLISHED');
  }

  const post = await readPost(postId);
  if (!post) throw new HttpError(404, 'post not found');

  // Which copy this is about. The account is the answer; a platform on its
  // own only is while the post goes to one account there, so a business with
  // two pages gets told to name which, rather than having both rows written
  // with one page's result.
  const accountId = req.body?.account_id
    ? assertUuid(req.body.account_id, 'account_id') : null;
  let target = null;
  if (accountId) {
    target = post.targets.find((t) => t.account_id === accountId);
    if (!target) throw new HttpError(404, 'that account does not carry this post');
  } else {
    if (!PLATFORMS.includes(platform)) throw new HttpError(400, 'unknown platform');
    const here = post.targets.filter((t) => t.platform === platform);
    if (!here.length) throw new HttpError(404, `this post has no ${platform} copy`);
    if (here.length > 1) {
      throw new HttpError(400,
        `this post goes to ${here.length} ${platform} accounts — name one by account_id`);
    }
    target = here[0];
  }

  await recordPostTarget({
    postId, accountId: target.account_id, state,
    externalId: externalId ?? null, error: error ?? null,
  });

  res.json({ ok: true, post: await readPost(postId) });
}));

/**
 * Release a desk without filing anything (run finished or failed).
 *
 * Deliberately still allowed for a suspended business: this is the call a run
 * makes on its way out, it can only move an agent to IDLE, and blocking it
 * would strand a desk in WORKING until the business came back.
 */
/** Hand a desk back. PAUSED still wins, through settleAgent(). */
async function releaseDesk(agentId, message = null, status = 'IDLE', actor = 'n8n') {
  return tx(async (client) => {
    const { rows } = await client.query(
      `SELECT id, business_id FROM agents WHERE id = $1`, [agentId]);
    if (!rows[0]) return undefined;
    const settled = await settleAgent(client, {
      agentId, businessId: rows[0].business_id, status, message,
    });
    await logAction(client, {
      businessId: rows[0].business_id,
      agentId,
      action: 'AGENT_RELEASE',
      actor,
      detail: { status, agent_paused: settled === null, message },
    });
    return settled;
  });
}

app.post('/api/internal/agents/:id/release', wrap(async (req, res) => {
  const agentId = assertUuid(req.params.id, 'agent_id');
  const status = req.body?.status ?? 'IDLE';
  if (!['IDLE', 'WORKING'].includes(status)) {
    throw new HttpError(400, 'status must be IDLE or WORKING');
  }
  const message = req.body?.message ? String(req.body.message).slice(0, 500) : null;

  const agent = await releaseDesk(agentId, message, status);

  if (agent === undefined) throw new HttpError(404, 'agent not found');
  res.json({ ok: true, agent, paused: agent === null });
}));

// ------------------------------------------- the selling floor's own routes
// The inbox, the orders and the money live in commerce.js; the live streams
// in live.js. Both are handed the same helpers this file uses, so there is
// one tenant filter, one logger, one gate — not three copies of each.

/**
 * Where a module hangs the one function another module needs from it —
 * commerce.js owns writing a sent message down, and the sender in
 * senders.js has to use that exact one rather than a second copy.
 */
const outbound = {};

/** What desks.js is allowed to do: claim, file, release. Nothing else. */
const deskContext = (business = null) => ({ claimDesk, fileDraft, releaseDesk, business });

const moduleContext = {
  outbound,
  q, tx, wrap, HttpError, assertUuid, businessClause, scopeFor, requireOwner,
  assertInScope, logAction, settleAgent, deskFor, requireUser,
  registerApprovalType, internalGate, callWebhook, dispatchApproval,
  // No fallback to the dispatch workflow on purpose.
  // `workflow_approval_dispatch.json` has no `chat_reply` branch — a channel
  // it does not route falls through to a no-op — so sending an inbox reply
  // there answered 200, cleared nothing, and left the buyer unanswered with
  // the thread stuck on AWAITING_APPROVAL and no failure recorded anywhere.
  // Unset now means the senders in this process, which cover every one of
  // the six channels, which is also what preflight promises.
  chatWebhookUrl: () => N8N_CHAT_WEBHOOK_URL,
  orderSyncWebhookUrl: () => N8N_PRODUCT_SYNC_WEBHOOK_URL,
  liveWebhookUrl: () => N8N_LIVE_WEBHOOK_URL || N8N_DISPATCH_WEBHOOK_URL,
};

// First, and that is load-bearing: commerce.js's inbound-message route calls
// `ctx.customers.resolveCustomer`, which this registration is what puts on
// the context. Registering it after commerce would still work — the route
// reads it per request, long after startup — but it would work by timing
// rather than by construction, and the next module to reach for it at
// registration time would break without anybody touching it.
registerCustomers(app, moduleContext);
registerCommerce(app, moduleContext);
registerLive(app, moduleContext);
registerUploads(app, moduleContext);
registerNotes(app, moduleContext);
registerMemory(app, moduleContext);
registerSetup(app, moduleContext);

// -------------------------------------------------------------- errors

app.use((err, _req, res, _next) => {
  // A body over the parser's limit is the client's fault, not ours, and
  // saying 500 sends somebody looking for a broken server.
  if (err?.type === 'entity.too.large') {
    res.status(413).json({ ok: false, error: 'that is too large to send' });
    return;
  }
  const status = err instanceof HttpError ? err.status : 500;
  if (status >= 500) console.error('[api]', err);
  // With no long-lived process there is no boot check, so an unreachable
  // database first shows itself here — as a 500 on somebody's sign-in, which
  // reads on screen as a wrong password. Say what to change instead.
  const detail = err.detail
    ?? (status >= 500 ? explainConnectionError(err) ?? undefined : undefined);
  res.status(status).json({ ok: false, error: err.message, detail });
});

// --------------------------------------------------------------- the database
// Before the port opens, and before the LISTEN client starts retrying into
// the dark: one query, and a readable reason if it fails.
if (!SERVERLESS) {
  try {
    await assertReachable();
    console.log(`[db] connected — TLS ${describeSsl()}`);
  } catch {
    console.error('[api] not starting without a database.');
    process.exit(1);
  }
}

// ------------------------------------------------- realtime: NOTIFY -> UI

let listenerReady = false;

const stopListening = SERVERLESS ? null : listen('office_events', async (event) => {
  try {
    if (event.entity === 'agent') {
      const agent = event.op === 'DELETE' ? null : await readAgent(event.id);
      // A desk taken off the floor is still a row, but to everything that
      // draws the floor it is gone — so it goes out as a deletion.
      broadcast(event.business_id, 'agent:update',
        agent && !agent.removed_at
          ? agent
          : { id: event.id, business_id: event.business_id, deleted: true });
    } else if (event.entity === 'approval') {
      const approval = event.op === 'DELETE' ? null : await readApproval(event.id);
      broadcast(event.business_id, 'approval:update',
        approval ?? { id: event.id, business_id: event.business_id, deleted: true });
    } else if (event.entity === 'action_log') {
      const log = await readLog(event.id);
      if (log) broadcast(event.business_id, 'log:append', log);
    } else {
      // Everything else — a post, a product, a conversation, an order, a
      // payment, a live session — is a collection the dashboard refetches. We
      // say which one changed and let it ask; the row it gets back is then the
      // committed one, which is the whole point of going through the database.
      broadcast(event.business_id, 'collection:changed',
        { entity: event.entity, id: event.id, op: event.op });
    }
  } catch (err) {
    console.error('[realtime] could not fan out', event, err.message);
  }
}, {
  onReady: () => {
    listenerReady = true;
    // Anything that changed while we were disconnected is invisible to us, so
    // tell every client to refetch rather than guess.
    io.emit('resync', { reason: 'listener reconnected' });
  },
  onLost: (reason) => {
    listenerReady = false;
    io.emit('realtime:degraded', { reason });
  },
});

// Lapsed sessions are rejected on sight; this just stops the table growing.
// A serverless instance is frozen between requests, so an hourly timer there
// would fire somewhere between never and at random — the sweep belongs to a
// process that actually stays running.
const sessionSweep = SERVERLESS ? null : setInterval(() => {
  // The whole retention policy, not only the sessions it started as — see
  // backend/retention.js. On serverless there is no process to hold a timer,
  // so the same sweep is a route instead and something outside has to call it.
  sweepRetention(q)
    .then(({ failures }) => {
      for (const why of failures) console.error('[retention] rule failed:', why);
    })
    .catch((err) => console.error('[retention] sweep failed:', err.message));
}, 60 * 60 * 1000);
sessionSweep?.unref();

if (!SERVERLESS) {
  server.listen(PORT, process.env.BIND_HOST ?? '0.0.0.0', () => {
    console.log(`[api] virtual office backend on :${PORT}`);
  });

  const shutdown = async (signal) => {
    console.log(`[api] ${signal} — shutting down`);
    clearInterval(sessionSweep);
    io.close();
    server.close();
    await stopListening();
    await closePool();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// What a serverless host imports. On a long-lived host nothing reads this,
// because the port is already open by the time the module finishes.
export default app;
