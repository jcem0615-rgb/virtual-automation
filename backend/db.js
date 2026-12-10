// Postgres access: one pool for queries, a `tx()` helper for guarded writes,
// and a self-healing LISTEN client for the realtime path.
import fs from 'node:fs';
import pg from 'pg';

const { Pool, Client } = pg;

// --------------------------------------------------------------- TLS
// Every managed Postgres insists on TLS, and most of them present a
// certificate signed by their own root rather than one Node already trusts.
// So both connection strings an operator naturally reaches for fail, in
// different ways and with errors that say nothing about the fix: with no
// `sslmode` node-postgres connects in the clear and the server hangs up,
// and with `sslmode=require` it verifies the chain in full and throws
// `self-signed certificate`.
//
// So TLS is decided here, once, and the pool and every LISTEN client are
// built from the same object. A realtime path that negotiated differently
// from the queries would be a very slow thing to find.
//
//   DATABASE_SSL=off         plain TCP — a socket on this machine, compose
//   DATABASE_SSL=no-verify   encrypted, certificate not checked
//   DATABASE_SSL=verify      encrypted, chain checked against a trusted root
//   DATABASE_CA_CERT         that root, as PEM text or as a path
//
// `require` is deliberately not a value here: libpq means "encrypt, do not
// check" by it and node-postgres means "check in full", and a word that
// means both is worse than no word.
//
// Unset, it is off for a database on this machine and `verify` for one
// reached over a network — defaulting a remote database to "encrypted but
// unverified" would be a downgrade nobody asked for and nobody saw. An
// `sslmode` already in DATABASE_URL wins: that is the operator speaking.

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function databaseCa() {
  const inline = process.env.DATABASE_CA_CERT ?? '';
  if (inline.includes('BEGIN CERTIFICATE')) return inline;
  const path = inline || process.env.PGSSLROOTCERT || '';
  if (!path) return null;
  try {
    return fs.readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`cannot read the database root certificate at ${path}: ${err.message}`);
  }
}

function databaseHost() {
  try {
    return new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    return '';
  }
}

/** The `ssl` option for pg, or undefined to leave the decision to DATABASE_URL. */
function sslOption() {
  if (/[?&]sslmode=/i.test(process.env.DATABASE_URL ?? '')) return undefined;

  const ca = databaseCa();
  const host = databaseHost();
  // No dot in the hostname means a name only this network resolves — a
  // compose service, a Kubernetes service. Those are not out on the internet.
  const nearby = !host || LOCAL_HOSTS.has(host) || !host.includes('.');
  const asked = (process.env.DATABASE_SSL ?? '').trim().toLowerCase();
  const mode = asked || (ca || !nearby ? 'verify' : 'off');

  if (mode === 'off' || mode === 'disable') return false;
  if (mode === 'no-verify') return { rejectUnauthorized: false, ...(ca ? { ca } : {}) };
  if (mode === 'verify') return { rejectUnauthorized: true, ...(ca ? { ca } : {}) };
  throw new Error(
    `DATABASE_SSL=${asked} is not one of off, no-verify, verify`
    + ' (there is no "require" here on purpose — see db.js)');
}

/** What the pool and every LISTEN client connect with. Built once. */
export const connection = (() => {
  const ssl = sslOption();
  return {
    connectionString: process.env.DATABASE_URL,
    ...(ssl === undefined ? {} : { ssl }),
  };
})();

/** One line for the boot log and for preflight. */
export function describeSsl() {
  const inUrl = (process.env.DATABASE_URL ?? '').match(/[?&]sslmode=([a-z-]+)/i);
  if (inUrl) return `sslmode=${inUrl[1].toLowerCase()}, taken from DATABASE_URL`;
  const { ssl } = connection;
  if (!ssl) return 'off (the connection is in the clear)';
  if (!ssl.rejectUnauthorized) return 'on, certificate NOT verified';
  return `on, certificate verified${ssl.ca ? ' against DATABASE_CA_CERT' : ''}`;
}

export const pool = new Pool({
  ...connection,
  max: Number(process.env.PG_POOL_MAX ?? 10),
  idleTimeoutMillis: 30_000,
});

// A pool error on an idle client must not take the process down.
pool.on('error', (err) => console.error('[db] idle client error:', err.message));

// Node and Postgres both report a bad DATABASE_URL accurately and uselessly.
// This turns the half-dozen we actually see into the thing to change.
const TLS_TRUST_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

export function explainConnectionError(err) {
  const code = err?.code ?? '';
  const message = err?.message ?? String(err);

  if (TLS_TRUST_CODES.has(code)) {
    return `the database's certificate is not one this host trusts (${code}).`
      + ' Managed Postgres usually signs its own: either give that root as'
      + ' DATABASE_CA_CERT, or accept an unchecked chain with'
      + ' DATABASE_SSL=no-verify.';
  }
  if (/does not support SSL/i.test(message)) {
    return 'this database does not speak TLS at all. DATABASE_SSL=off.';
  }
  if (/SSL.{0,20}required|no encryption/i.test(message)) {
    return 'this database insists on TLS and the connection went out in the'
      + ' clear. DATABASE_SSL=verify, or no-verify if it signs its own'
      + ' certificate.';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `the host in DATABASE_URL does not resolve (${code}) — check the spelling.`;
  }
  if (code === 'ECONNREFUSED') return 'nothing is listening on that host and port.';
  if (code === 'ETIMEDOUT') return 'the database never answered — a firewall, or the wrong port.';
  if (code === '28P01') return 'the password in DATABASE_URL was refused.';
  if (code === '3D000') return 'there is no database by that name on the server.';
  if (code === '42P01') {
    return 'the server is reachable but the schema is not there yet —'
      + ' npm run migrate, or psql < database/schema.sql.';
  }
  return null;
}

/**
 * One query before the port opens. Without it a wrong DATABASE_URL is an app
 * that starts, serves the login page, and answers every sign-in with a 500 —
 * which looks like a broken password rather than a broken deployment.
 */
export async function assertReachable() {
  try {
    // Reachable is not the same as ready: a brand new database answers
    // SELECT 1 perfectly and then has no `users` table to sign anybody in
    // against, which reads on screen as a wrong password.
    const { rows } = await pool.query(
      "SELECT to_regclass('public.users') IS NOT NULL AS ready");
    if (!rows[0].ready) {
      const err = new Error('the schema has not been applied to this database');
      err.code = '42P01';
      throw err;
    }
  } catch (err) {
    console.error(`[db] cannot reach the database: ${err.message}`);
    const why = explainConnectionError(err);
    if (why) console.error(`[db] ${why}`);
    console.error(`[db] TLS is ${describeSsl()}.`);
    throw err;
  }
}

export function q(text, params) {
  return pool.query(text, params);
}

/** Run `fn` inside a transaction. Rolls back on throw, always releases. */
export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export class HttpError extends Error {
  constructor(status, message, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ids never reach SQL as text without passing through here. */
export function assertUuid(value, label = 'id') {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new HttpError(400, `${label} must be a uuid`);
  }
  return value;
}

/**
 * Tenant isolation, in one place. Every query that returns operational rows
 * composes its WHERE from this, and it takes the list of businesses the caller
 * is allowed to see — produced by scopeFor() from the signed-in user, never
 * from the request. There is deliberately no "everything" branch: an empty
 * list matches no rows rather than all of them.
 */
export function businessClause(businessIds, { column = 'business_id', index = 1 } = {}) {
  const list = (Array.isArray(businessIds) ? businessIds : [businessIds]).filter(Boolean);
  for (const id of list) assertUuid(id, 'business_id');
  return { sql: `${column} = ANY($${index}::uuid[])`, params: [list] };
}

const CHANNEL_RE = /^[a-z_][a-z0-9_]*$/;

/**
 * LISTEN on `channel` with its own dedicated connection, reconnecting with
 * backoff. Returns a stop function. `onReady` fires on every (re)connect so
 * callers can resync state they may have missed while disconnected.
 */
export function listen(channel, onNotification, { onReady, onLost } = {}) {
  if (!CHANNEL_RE.test(channel)) throw new Error(`unsafe channel name: ${channel}`);

  let client = null;
  let stopped = false;
  let backoff = 500;
  let timer = null;

  const schedule = () => {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = null;
      connect();
    }, backoff);
    backoff = Math.min(backoff * 2, 10_000);
  };

  const drop = (reason) => {
    if (client) {
      const dying = client;
      client = null;
      dying.removeAllListeners();
      dying.end().catch(() => {});
      onLost?.(reason);
    }
    schedule();
  };

  async function connect() {
    if (stopped) return;
    client = new Client(connection);
    client.on('error', (err) => {
      console.error(`[db] LISTEN ${channel} error:`, err.message);
      drop(err.message);
    });
    client.on('end', () => drop('connection ended'));
    client.on('notification', (msg) => {
      if (msg.channel !== channel) return;
      try {
        onNotification(JSON.parse(msg.payload));
      } catch (err) {
        console.error(`[db] bad ${channel} payload:`, err.message);
      }
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${channel}`);
      backoff = 500;
      console.log(`[db] LISTEN ${channel} ready`);
      onReady?.();
    } catch (err) {
      console.error(`[db] LISTEN ${channel} connect failed:`, err.message);
      drop(err.message);
    }
  }

  connect();

  return async function stop() {
    stopped = true;
    if (timer) clearTimeout(timer);
    const dying = client;
    client = null;
    if (dying) {
      dying.removeAllListeners();
      await dying.end().catch(() => {});
    }
  };
}

export async function closePool() {
  await pool.end().catch(() => {});
}
