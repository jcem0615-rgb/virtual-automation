// What the app keeps, and what the sweep is allowed to take.
//
// The first section is the one that matters. Everything else here checks that
// housekeeping rows go when they are meant to, which is tidiness; that section
// checks the sweep cannot reach a business's own records, which is the
// difference between retention and data loss. If somebody later adds a rule
// to `POLICY` that ages out old orders or old messages to save space, that
// section is what fails.
import {
  check, section, done, sql, num, bizId, internal, signIn, anon, API, TOKEN,
} from './lib.mjs';

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
import {
  POLICY, describePolicy, KEEP_OPEN_IDS, KEEP_RESOLVED_RESETS, KEEP_LOGS,
} from '../backend/retention.js';

const sweep = () => internal('/api/internal/retention/sweep', { method: 'POST' });
const scrub = () => sql(`
  DELETE FROM password_reset_requests WHERE email LIKE '%@retention.test';
  DELETE FROM sessions WHERE token_hash LIKE 'retention-%';
  DELETE FROM login_attempts WHERE email LIKE '%@retention.test';
`);

scrub();
const floor = bizId('BIZ_ELEC');

section('The sweep cannot reach a business’s own work');
{
  // Orders, messages, products, notes, approvals, memory and customers are
  // the seller's books. `closed_at` exists precisely so that shutting an
  // office keeps them, and a retention rule that aged them out would undo
  // that quietly and on a timer.
  const books = ['orders', 'messages', 'conversations', 'products', 'social_posts',
    'business_notes', 'approvals', 'agent_memory', 'customers', 'agents',
    'businesses', 'users', 'platform_accounts', 'subscriptions'];
  const before = Object.fromEntries(books.map((t) => [t, num(`SELECT count(*) FROM ${t}`)]));

  // Age every one of them well past the longest retention period there is,
  // so if any rule did reach them it would certainly fire.
  for (const t of ['orders', 'messages', 'conversations', 'products', 'business_notes']) {
    sql(`UPDATE ${t} SET created_at = now() - interval '5 years'`);
  }

  const ran = await sweep();
  check('the sweep runs', ran.status === 200 && ran.body.ok === true,
    JSON.stringify(ran.body?.failures ?? ran.status));

  const after = Object.fromEntries(books.map((t) => [t, num(`SELECT count(*) FROM ${t}`)]));
  const lost = books.filter((t) => after[t] !== before[t]);
  check('…and every business record is still there, five years old or not',
    lost.length === 0, lost.map((t) => `${t}: ${before[t]}→${after[t]}`).join(', '));

  check('…no rule in the policy even names one of those tables',
    POLICY.every((r) => {
      const statement = r.sql();
      if (!statement) return true;
      return !/\b(orders|messages|conversations|products|social_posts|business_notes|approvals|agent_memory|customers)\b/
        .test(statement[0]);
    }));
}

section('Rows that were already dead are cleared away');
{
  const user = sql(`SELECT id FROM users WHERE email='rhea@elecfix.ph'`);
  sql(`INSERT INTO sessions (user_id, token_hash, expires_at)
       VALUES ('${user}', 'retention-lapsed', now() - interval '1 day'),
              ('${user}', 'retention-live',   now() + interval '7 days')`);
  sql(`INSERT INTO login_attempts (email, ip, first_at, last_at)
       VALUES ('old@retention.test', '198.51.100.1', now() - interval '1 hour', now() - interval '1 hour'),
              ('new@retention.test', '198.51.100.2', now(), now())`);

  const ran = await sweep();
  check('a lapsed session goes',
    num(`SELECT count(*) FROM sessions WHERE token_hash='retention-lapsed'`) === 0);
  check('…and a live one stays, which is the whole distinction',
    num(`SELECT count(*) FROM sessions WHERE token_hash='retention-live'`) === 1);
  check('a closed throttle window goes',
    num(`SELECT count(*) FROM login_attempts WHERE email='old@retention.test'`) === 0);
  check('…and an open one stays, or the lockout is no lockout',
    num(`SELECT count(*) FROM login_attempts WHERE email='new@retention.test'`) === 1);
  check('the sweep says what it took', typeof ran.body.swept.sessions === 'number');
  sql(`DELETE FROM sessions WHERE token_hash='retention-live'`);
  sql(`DELETE FROM login_attempts WHERE email LIKE '%@retention.test'`);
}

section('An identity document does not outlive the decision it was for');
{
  // The rule this file exists for. A request nobody gets round to deciding
  // keeps a photograph of somebody's passport in the database — not by any
  // decision, just by nobody making one.
  const img = `decode('${Buffer.from('not-really-a-passport').toString('base64')}', 'base64')`;
  const mk = (email, ageDays, status = 'OPEN') => sql(`
    INSERT INTO password_reset_requests (email, status, id_kind, id_image, id_mime, created_at, resolved_at)
    VALUES ('${email}', '${status}', 'passport', ${img}, 'image/jpeg',
            now() - interval '${ageDays} days',
            ${status === 'OPEN' ? 'NULL' : `now() - interval '${ageDays} days'`})
    RETURNING id`);

  const stale = mk('stale@retention.test', KEEP_OPEN_IDS + 5);
  const fresh = mk('fresh@retention.test', 1);

  await sweep();

  check('an unread request past the window expires',
    sql(`SELECT status FROM password_reset_requests WHERE id='${stale}'`) === 'EXPIRED');
  check('…and the photograph is gone',
    sql(`SELECT id_image IS NULL FROM password_reset_requests WHERE id='${stale}'`) === 't');
  check('…and it says why, so the operator is not left guessing',
    /Expired unread/.test(sql(`SELECT resolved_note FROM password_reset_requests WHERE id='${stale}'`)));
  check('a request filed yesterday is untouched',
    sql(`SELECT status FROM password_reset_requests WHERE id='${fresh}'`) === 'OPEN');
  check('…and still has its ID, because the operator has not looked yet',
    sql(`SELECT id_image IS NOT NULL FROM password_reset_requests WHERE id='${fresh}'`) === 't');

  // An expired request is not a decided one: nobody may hand out a password
  // on the strength of a document the app has already deleted.
  const operator = await signIn('boss@virtualoffice.ph');
  const tryIt = await operator.post(`/api/platform/reset-requests/${stale}/approve`, {});
  check('an expired request cannot then be approved', tryIt.status === 409,
    `${tryIt.status} ${tryIt.body?.error ?? ''}`);

  scrub();
}

section('A decided request keeps the record and not the document');
{
  const img = `decode('${Buffer.from('x').toString('base64')}', 'base64')`;
  const old = sql(`
    INSERT INTO password_reset_requests (email, status, created_at, resolved_at, resolved_note)
    VALUES ('gone@retention.test', 'APPROVED',
            now() - interval '${KEEP_RESOLVED_RESETS + 10} days',
            now() - interval '${KEEP_RESOLVED_RESETS + 10} days', 'done')
    RETURNING id`);
  const recent = sql(`
    INSERT INTO password_reset_requests (email, status, created_at, resolved_at, resolved_note)
    VALUES ('kept@retention.test', 'APPROVED', now() - interval '2 days',
            now() - interval '2 days', 'done')
    RETURNING id`);
  // The safety net: a resolved row should never still hold an image, because
  // approve and reject both NULL it. Plant one anyway.
  const leaked = sql(`
    INSERT INTO password_reset_requests (email, status, id_image, id_mime, created_at, resolved_at)
    VALUES ('leak@retention.test', 'REJECTED', ${img}, 'image/jpeg',
            now() - interval '1 day', now() - interval '1 day')
    RETURNING id`);

  await sweep();

  check('a decision older than the period is deleted',
    num(`SELECT count(*) FROM password_reset_requests WHERE id='${old}'`) === 0);
  check('…a recent one is kept, so the operator can still see what they did',
    num(`SELECT count(*) FROM password_reset_requests WHERE id='${recent}'`) === 1);
  check('…and a document that somehow survived its decision is dropped anyway',
    sql(`SELECT id_image IS NULL FROM password_reset_requests WHERE id='${leaked}'`) === 't');
  scrub();
}

section('The audit trail is aged, not abolished');
{
  const before = num('SELECT count(*) FROM action_logs');
  sql(`INSERT INTO action_logs (business_id, action, actor, created_at)
       VALUES ('${floor}', 'RETENTION_TEST', 'old@retention.test', now() - interval '${KEEP_LOGS + 30} days'),
              ('${floor}', 'RETENTION_TEST', 'new@retention.test', now())`);

  await sweep();

  check('a log older than the period goes',
    num(`SELECT count(*) FROM action_logs WHERE actor='old@retention.test'`) === 0);
  check('…a recent one stays, or there is no audit trail at all',
    num(`SELECT count(*) FROM action_logs WHERE actor='new@retention.test'`) === 1);
  check('…and the rest of the log is untouched',
    num('SELECT count(*) FROM action_logs') >= before);
  sql(`DELETE FROM action_logs WHERE action='RETENTION_TEST'`);
}

section('Switching a rule off means keeping, not deleting everything');
{
  // `now() - interval '0 days'` is now, so a rule that read a period of zero
  // literally rather than as "off" would delete the entire table. The guard
  // is that `sql()` returns null instead of a statement.
  const off = POLICY.filter((r) => typeof r.keeps === 'function');
  check('every configurable rule can be switched off', off.length === 3, String(off.length));
  for (const rule of off) {
    const statement = rule.sql();
    check(`${rule.key} builds a statement while it is on`, statement !== null);
    check(`…and it is bounded by an interval, never bare`,
      /interval/.test(statement[0]) && statement[1].length === 1);
    check(`…with the period as a parameter rather than spliced in`,
      /\$1/.test(statement[0]));
  }
}

section('Who may read the policy, and who may run the sweep');
{
  const noToken = await anon('/api/internal/retention/sweep', { method: 'POST' });
  check('the sweep needs the internal token', noToken.status === 401, String(noToken.status));

  const wrong = await fetch(`${API}/api/internal/retention/sweep`, {
    method: 'POST', headers: { 'x-internal-token': `${TOKEN}-nope` },
  });
  check('…and the right one', wrong.status === 401, String(wrong.status));

  const operator = await signIn('boss@virtualoffice.ph');
  const read = await operator('/api/platform/retention');
  check('the operator reads the policy', read.status === 200, String(read.status));
  check('…which lists every rule', read.body.policy.length === POLICY.length);
  check('…says how long each thing is kept', read.body.policy.every((r) => r.keeps));
  check('…and counts what is held', typeof read.body.held.sessions !== 'undefined');
  check('…including how many identity documents are sitting there right now',
    'ids_held' in read.body.held);

  // Activity, never content: the portal's promise applies here too.
  const printed = JSON.stringify(read.body);
  check('…and names no business, customer or draft',
    !/payload_json|draft|recipient|buyer/i.test(printed));

  const owner = await signIn('rhea@elecfix.ph');
  check('an owner cannot read it', (await owner('/api/platform/retention')).status === 403);
  const reviewer = await signIn('review@elecfix.ph');
  check('nor a reviewer', (await reviewer('/api/platform/retention')).status === 403);
}

section('The scheduled door: shut without a secret, shut with the wrong one');
{
  // The serverless deployment has no timer, so the policy only runs if
  // something calls it — and Vercel's own docs are explicit that a scheduled
  // path is a public URL. This is the guard on that URL.
  const call = (headers = {}) => fetch(`${API}/api/cron/retention`, { method: 'POST', headers });

  // The harness runs the backend with no CRON_SECRET, which is itself the
  // first case: unset must mean shut, not open.
  const unset = await call();
  check('with no CRON_SECRET the sweep is refused, not run unguarded',
    unset.status === 503, String(unset.status));
  check('…and it says why', /CRON_SECRET/.test(JSON.stringify(await unset.json())));

  // The internal token is not a key to this door, and the cron secret is not
  // a key to the internal one. Two doors, two secrets, neither widened.
  const withInternal = await call({ 'x-internal-token': TOKEN });
  check('the internal token does not open the cron door',
    withInternal.status === 503, String(withInternal.status));

  const cronAtInternal = await fetch(`${API}/api/internal/retention/sweep`, {
    method: 'POST', headers: { authorization: 'Bearer anything' },
  });
  check('…and a bearer token does not open the internal one',
    cronAtInternal.status === 401, String(cronAtInternal.status));
}

section('With a secret set, the schedule can run and nobody else can');
{
  // A second backend, started with CRON_SECRET, because the harness's own is
  // deliberately without one.
  const { spawn } = await import('node:child_process');
  const secret = 'a-secret-only-the-scheduler-has';
  const port = 4141;
  const child = spawn('node', ['server.js'], {
    cwd: new URL('../backend/', import.meta.url).pathname,
    env: { ...process.env, PORT: String(port), CRON_SECRET: secret },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i += 1) {
    try { await fetch(`${base}/api/health`); break; } catch { await sleep(250); }
  }

  const call = (headers) => fetch(`${base}/api/cron/retention`, { method: 'POST', headers });

  check('no header at all is refused', (await call({})).status === 401);
  check('the wrong secret is refused',
    (await call({ authorization: 'Bearer not-the-secret' })).status === 401);
  check('a bare secret without the Bearer word is refused',
    (await call({ authorization: secret })).status === 401);
  // Same length, one character different — the comparison is timing-safe, and
  // a length-only check would let this through.
  check('a near miss of the same length is refused',
    (await call({ authorization: `Bearer ${secret.slice(0, -1)}X` })).status === 401);

  const ok = await call({ authorization: `Bearer ${secret}` });
  check('the scheduler itself gets through', ok.status === 200, String(ok.status));
  const body = await ok.json();
  check('…and is told what was swept', body.ok === true && typeof body.swept === 'object');

  child.kill();
}

section('The written policy and the code are the same list');
{
  const described = describePolicy();
  check('every rule is published', described.length === POLICY.length);
  check('…each with what it holds and why',
    described.every((r) => r.holds && r.why && r.keeps));

  // docs/DATA.md is generated from POLICY. If somebody edits the prose
  // instead of the list, this is what notices.
  const doc = await import('node:fs').then((fs) => fs.readFileSync(
    new URL('../docs/DATA.md', import.meta.url), 'utf8'));
  const missing = described.filter((r) => !doc.includes(r.holds));
  check('…and docs/DATA.md describes the same rules',
    missing.length === 0, missing.map((r) => r.key).join(', '));
}

scrub();
done('retention');
