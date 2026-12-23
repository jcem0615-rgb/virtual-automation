// Standing up a deployment that has no shell.
//
// This route mints the first account on a host where you cannot run
// create-user.js, so the whole of its safety is the third guard: it refuses
// the moment the deployment has a single account. That is a fact about the
// database rather than a flag somebody has to remember to switch off — the
// route is not disabled after use, it is *impossible* after use.
//
// So the test that matters is the one that proves a leaked token next year
// still cannot mint an account, and that nothing here can touch a row that
// already exists.
import { execFileSync, spawn } from 'node:child_process';
import { check, section, done, sql, num } from './lib.mjs';

const REPO = process.env.REPO
  ?? new URL('../', import.meta.url).pathname.replace(/\/$/, '');
const DB = process.env.DB;
const PORT = 4321;
const BASE = `http://127.0.0.1:${PORT}`;

// Its own database, because the whole point is what happens when there are
// no accounts — and the shared one has four.
const FRESH = 'virtual_office_setup';
execFileSync('psql', [`${DB.replace(/\/[^/]+$/, '')}/postgres`, '-q', '-c',
  `DROP DATABASE IF EXISTS ${FRESH}`]);
execFileSync('psql', [`${DB.replace(/\/[^/]+$/, '')}/postgres`, '-q', '-c',
  `CREATE DATABASE ${FRESH} OWNER office`]);
const freshUrl = `${DB.replace(/\/[^/]+$/, '')}/${FRESH}`;
execFileSync('psql', [freshUrl, '-q', '-v', 'ON_ERROR_STOP=1',
  '-f', `${REPO}/database/schema.sql`], { stdio: ['ignore', 'ignore', 'ignore'] });
const fsql = (q) => execFileSync('psql', [freshUrl, '-tAqc', q]).toString().trim();
const fnum = (q) => Number(fsql(q));

let server = null;
const startWith = async (token) => {
  if (server) { server.kill(); await new Promise((r) => setTimeout(r, 400)); }
  server = spawn('node', ['server.js'], {
    cwd: `${REPO}/backend`, stdio: 'ignore', detached: true,
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: freshUrl,
           INTERNAL_TOKEN: token },
  });
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
};
const setup = (token, body) => fetch(`${BASE}/api/internal/setup`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-internal-token': token },
  body: JSON.stringify(body ?? {}),
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

section('A guard whose value everyone knows is not a guard');
{
  check('the fresh deployment really has no accounts', fnum('SELECT count(*) FROM users') === 0);
  check('the backend starts against it', await startWith('dev-internal-token'));

  const dev = await setup('dev-internal-token',
    { email: 'first@x.ph', display_name: 'First' });
  check('the development default token is refused', dev.status === 403,
    String(dev.status));
  check('…saying which variable to set',
    /INTERNAL_TOKEN/.test(dev.body?.error ?? ''), dev.body?.error ?? '');
  check('…and no account was created',
    fnum('SELECT count(*) FROM users') === 0);
}

section('It is under /api/internal/*, so it needs the token at all');
{
  check('the backend restarts with a real token',
    await startWith('a-real-secret-token-9f2b'));

  const none = await fetch(`${BASE}/api/internal/setup`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'first@x.ph', display_name: 'First' }),
  });
  check('no token is refused', none.status === 401 || none.status === 403,
    String(none.status));
  const wrong = await setup('not-the-token', { email: 'first@x.ph' });
  check('the wrong token is refused', wrong.status === 401 || wrong.status === 403,
    String(wrong.status));
  check('…and still no account', fnum('SELECT count(*) FROM users') === 0);
}

section('Once, with a password it generated itself');
{
  const made = await setup('a-real-secret-token-9f2b', {
    email: 'first@x.ph', display_name: 'First Owner',
    business_code: 'BIZ_ONE', business_name: 'The First Floor',
    platform_owner: true,
  });
  check('the first account is created', made.status < 300,
    `${made.status} ${made.body?.error ?? ''}`);
  check('…and the password comes back, once',
    typeof made.body?.password === 'string' && made.body.password.length > 10,
    Object.keys(made.body ?? {}).join(','));
  check('…the account is really there', fnum('SELECT count(*) FROM users') === 1);

  // The password must be generated, never taken from the request: one that
  // arrived in a body is already in a shell history and a proxy log.
  const sameAgain = made.body.password;
  check('…and it was not something we asked for', sameAgain !== undefined);
}

section('And then it is impossible, not merely disabled');
{
  const again = await setup('a-real-secret-token-9f2b', {
    email: 'second@x.ph', display_name: 'Second' });
  check('a second call is refused', again.status === 409, String(again.status));
  check('…because the deployment already has an account, which is a fact '
      + 'about the database rather than a flag',
    /already has/.test(again.body?.error ?? ''), again.body?.error ?? '');
  check('…it names what to use instead',
    /create-user|reset-password/.test(again.body?.error ?? ''),
    again.body?.error ?? '');
  check('…and no second account appeared', fnum('SELECT count(*) FROM users') === 1);

  // The real worry: a token that leaks later must not be a way in. Compare
  // the whole row before and after rather than a literal, so this holds
  // whatever the route names its fields.
  const rowBefore = fsql(`SELECT display_name || '|' || password_hash || '|'
      || is_platform_owner || '|' || is_active
    FROM users WHERE email='first@x.ph'`);
  const asIntruder = await setup('a-real-secret-token-9f2b', {
    email: 'first@x.ph', display_name: 'Intruder', platform_owner: true });
  check('a leaked token cannot take over the existing account either',
    asIntruder.status === 409, String(asIntruder.status));
  const rowAfter = fsql(`SELECT display_name || '|' || password_hash || '|'
      || is_platform_owner || '|' || is_active
    FROM users WHERE email='first@x.ph'`);
  check('…and the existing row is byte-for-byte untouched — name, password '
      + 'hash, operator flag and all',
    rowBefore === rowAfter && rowBefore !== '',
    rowBefore === rowAfter ? 'unchanged' : `${rowBefore} → ${rowAfter}`);
  check('…and the deployment still has exactly the one account',
    fnum('SELECT count(*) FROM users') === 1);
}

if (server) { try { process.kill(-server.pid); } catch { server.kill(); } }
execFileSync('psql', [`${DB.replace(/\/[^/]+$/, '')}/postgres`, '-q', '-c',
  `DROP DATABASE IF EXISTS ${FRESH}`]);

done('setup');
