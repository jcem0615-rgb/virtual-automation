// What every suite needs: a way to sign in, a way to talk to the API, a way
// to reach the database directly, and a way to say what should be true.
//
// Checks are deliberately plain. `check(name, ok, extra)` prints one line,
// and `extra` is shown on failure *and* on success — a passing test that
// prints what it actually saw is how you notice a test that passes for the
// wrong reason.
import { execFileSync } from 'node:child_process';

export const API = process.env.API ?? 'http://127.0.0.1:4100';
export const DB = process.env.DB
  ?? 'postgres://office:office@127.0.0.1:5433/virtual_office';
export const TOKEN = process.env.INTERNAL_TOKEN ?? 'dev-internal-token';
export const PW = 'correct horse battery';

export const sql = (q) => execFileSync('psql', [DB, '-tAqc', q]).toString().trim();
export const sqlRows = (q) => sql(q).split('\n').filter(Boolean).map((l) => l.split('|'));
export const one = (q) => sql(q);
export const num = (q) => Number(sql(q));

let pass = 0; let fail = 0;
const failures = [];

export function check(name, ok, extra = '') {
  const tail = extra === '' ? '' : ` :: ${extra}`;
  if (ok) { pass++; console.log(`  ok   ${name}${tail}`); }
  else { fail++; failures.push(name); console.log(`  FAIL ${name}${tail}`); }
  return ok;
}

export function section(title) { console.log(`\n${title}`); }

export function done(suite) {
  console.log(`\n${suite}: ${pass} passed, ${fail} failed`);
  if (fail) console.log(`  failed: ${failures.join('; ')}`);
  process.exit(fail ? 1 : 0);
}

/** Sign in and get a caller bound to that session's cookie. */
export async function signIn(email, password = PW) {
  const r = await fetch(`${API}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (r.status >= 300) throw new Error(`login ${email} -> ${r.status}`);
  const cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const call = async (path, init = {}) => {
    const res = await fetch(`${API}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', cookie, ...(init.headers || {}) },
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  call.cookie = cookie;
  call.post = (p, b) => call(p, { method: 'POST', body: JSON.stringify(b ?? {}) });
  call.put = (p, b) => call(p, { method: 'PUT', body: JSON.stringify(b ?? {}) });
  call.patch = (p, b) => call(p, { method: 'PATCH', body: JSON.stringify(b ?? {}) });
  call.del = (p) => call(p, { method: 'DELETE' });
  return call;
}

/** A caller with no session at all. */
export const anon = async (path, init = {}) => {
  const res = await fetch(`${API}${path}`, {
    ...init, headers: { 'content-type': 'application/json', ...(init.headers || {}) },
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

/** n8n's door: the internal token, never a cookie. */
export const internal = async (path, init = {}) => {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      'x-internal-token': TOKEN,
      ...(init.headers || {}),
    },
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};
internal.post = (p, b) => internal(p, { method: 'POST', body: JSON.stringify(b ?? {}) });

/**
 * Invite somebody and get them signed in and usable.
 *
 * Both routes that hand out a password the operator chose mark it temporary,
 * so a freshly invited account is refused everything until it sets its own.
 * That is the point of the feature, and it means a test that just signs in
 * with the handed-over password gets a 403 — so this does what a real person
 * does: signs in, sets their own password, and hands back a caller that
 * works, plus the password it ended up with.
 */
export async function invited(operator, body) {
  const made = await operator.post('/api/platform/users', body);
  if (made.status >= 300) {
    throw new Error(`invite failed: ${made.status} ${made.body?.error ?? ''}`);
  }
  const temporary = made.body.password;
  const chosen = `chosen-${Math.random().toString(36).slice(2)}-pw`;
  const first = await signIn(body.email, temporary);
  const set = await first.post('/api/auth/password',
    { current_password: temporary, new_password: chosen });
  if (set.status !== 200) {
    throw new Error(`could not clear the temporary password: ${set.status}`);
  }
  return { call: await signIn(body.email, chosen), password: chosen, made };
}

export const uuid = () => sql('SELECT gen_random_uuid()');
export const bizId = (code) => sql(`SELECT id FROM businesses WHERE code='${code}'`);
export const deskId = (code, dept) => sql(
  `SELECT a.id FROM agents a JOIN businesses b ON b.id = a.business_id
    WHERE b.code='${code}' AND a.department='${dept}' AND a.removed_at IS NULL`);

/** Put the floors back to a known state between suites. */
export function resetData() {
  sql(`DELETE FROM approvals; DELETE FROM action_logs; DELETE FROM messages;
       DELETE FROM conversations; DELETE FROM customers;
       DELETE FROM social_post_targets; DELETE FROM social_posts;
       DELETE FROM product_listings; DELETE FROM order_items; DELETE FROM payments;
       DELETE FROM payouts; DELETE FROM orders; DELETE FROM products;
       DELETE FROM platform_accounts; DELETE FROM agent_memory;
       DELETE FROM business_notes;
       UPDATE agents SET status='IDLE', removed_at=NULL;
       UPDATE businesses SET is_active=true, closed_at=NULL,
              closed_reason=NULL, closed_by=NULL;
       UPDATE reply_rules SET auto_reply=false;`);
}

/** A connected shop, with keys the mock will accept.
 *
 * Sealed with the real `encryptCredentials` rather than a fixture string, so
 * the senders read them back the way they will in production — a test that
 * wrote plaintext would never exercise the decrypt path at all.
 */
export async function makeAccount(code, platform, label, creds, extra = {}) {
  const { encryptCredentials } = await import(
    `${process.env.REPO
       ?? new URL('../', import.meta.url).pathname.replace(/\/$/, '')}/backend/secrets.js`);
  const sealed = encryptCredentials(creds).replace(/'/g, "''");
  const region = extra.region ? `'${extra.region}'` : 'NULL';
  return sql(`INSERT INTO platform_accounts
      (business_id, platform, label, external_id, credentials, region)
    VALUES ('${bizId(code)}','${platform}','${label.replace(/'/g, "''")}',
            '${extra.external_id ?? `${platform}-ext-1`}', '${sealed}', ${region})
    RETURNING id`);
}
