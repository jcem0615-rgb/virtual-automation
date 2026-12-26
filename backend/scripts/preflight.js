#!/usr/bin/env node
// What is missing before this deployment can be used for real.
//
// Run it against a live stack. Nothing here changes anything: it reads the
// configuration and the database and prints what would stop a real seller
// getting a real message out, in the order it would stop them.
//
//   docker compose exec backend node scripts/preflight.js
import { q, closePool, describeSsl } from '../db.js';
import { credentialsKeyIsSet, REQUIRED_CREDENTIALS, decryptCredentials,
         missingCredentials } from '../secrets.js';
import { authorizable } from '../oauth.js';
import { describeSenders } from '../senders.js';
import { BUSINESS_TYPES } from '../business-lines.js';

const RED = '\x1b[31m'; const YEL = '\x1b[33m'; const GRN = '\x1b[32m';
const DIM = '\x1b[2m'; const OFF = '\x1b[0m';

let stops = 0;
let warns = 0;
const stop = (what, fix) => { stops += 1; console.log(`${RED}✗${OFF} ${what}\n  ${DIM}${fix}${OFF}`); };
const warn = (what, fix) => { warns += 1; console.log(`${YEL}!${OFF} ${what}\n  ${DIM}${fix}${OFF}`); };
const good = (what) => console.log(`${GRN}✓${OFF} ${what}`);

const url = (name) => process.env[name] ?? '';

console.log('\nVirtual Office — preflight\n');

// ---------------------------------------------------------------- secrets
console.log('Secrets');
if (!credentialsKeyIsSet()) {
  stop('CREDENTIALS_KEY is not set',
    'Without it no shop can be connected. 32 bytes, base64 or hex: '
    + 'openssl rand -base64 32 — and keep it, or every seller reconnects.');
} else good('CREDENTIALS_KEY is set');

if (!process.env.INTERNAL_TOKEN || process.env.INTERNAL_TOKEN === 'dev-internal-token') {
  stop('INTERNAL_TOKEN is the development default',
    'Anyone who can reach /api/internal/* can file approvals and read '
    + 'credentials with it. Set it to something random.');
} else good('INTERNAL_TOKEN has been changed from the default');

// The retention policy only runs if something runs it. A host with a live
// process has the hourly timer; a serverless one has only the schedule, and
// the schedule needs this secret or the route refuses it.
const serverless = process.env.SERVERLESS === 'true' || Boolean(process.env.VERCEL);
if (serverless && !process.env.CRON_SECRET) {
  warn('CRON_SECRET is not set, so the scheduled retention sweep will not run',
    'Nothing on this host holds a timer, so vercel.json\'s schedule is the only '
    + 'thing that applies the policy — and /api/cron/retention refuses without '
    + 'this rather than running for anyone who finds the URL. Set it to '
    + 'something random (16+ characters). Identity documents on undecided '
    + 'reset requests are what stop expiring without it.');
} else if (serverless) {
  good('CRON_SECRET is set, so the scheduled retention sweep can run');
}

if (process.env.COOKIE_SECURE === 'false' || !process.env.COOKIE_SECURE) {
  warn('COOKIE_SECURE is off',
    'Fine over http on your own machine. Over the internet the session '
    + 'cookie travels in the clear — docker-compose.prod.yml turns it on.');
} else good('the session cookie is Secure');

// ---------------------------------------------------------------- database
console.log('\nDatabase');
{
  const host = (() => {
    try { return new URL(process.env.DATABASE_URL ?? '').hostname; } catch { return ''; }
  })();
  const nearby = !host || ['localhost', '127.0.0.1', '::1'].includes(host) || !host.includes('.');
  const posture = describeSsl();
  if (posture.startsWith('off')) {
    if (nearby) good(`TLS is off, and ${host || 'that socket'} is on this machine`);
    else stop(`the database is at ${host} and TLS is ${posture}`,
      'The password and every row cross a network in the clear. '
      + 'DATABASE_SSL=verify, or no-verify if it signs its own certificate.');
  } else if (posture.includes('NOT verified')) {
    warn(`TLS is on but the certificate is not checked (${host})`,
      'Encrypted, so nobody reads it in passing, but nothing proves the '
      + 'database on the other end is the right one. Give its root as '
      + 'DATABASE_CA_CERT and set DATABASE_SSL=verify to close that.');
  } else good(`TLS ${posture}`);

  // A transaction-mode pooler hands out a different backend per statement,
  // so LISTEN has nowhere to live and the dashboard never updates itself.
  if (/pooler|pgbouncer/i.test(host) || /[?&]pgbouncer=true/i.test(process.env.DATABASE_URL ?? '')) {
    stop(`DATABASE_URL looks like a connection pooler (${host})`,
      'LISTEN/NOTIFY needs a session that stays put, and a transaction-mode '
      + 'pooler does not give one — the queue would only update on reload. '
      + 'Use the direct connection.');
  }
  const { rows: [lag] } = await q('SELECT now() AS now');
  good(`reachable, and its clock reads ${lag.now.toISOString()}`);
}

// ------------------------------------------------------------- the floors
console.log('\nFloors and people');
const { rows: counts } = await q(`
  SELECT (SELECT count(*) FROM users)::int AS users,
         (SELECT count(*) FROM users WHERE is_platform_owner)::int AS operators,
         (SELECT count(*) FROM businesses WHERE is_active)::int AS floors,
         (SELECT count(*) FROM agents WHERE removed_at IS NULL)::int AS desks`);
const c = counts[0];
if (!c.users) {
  stop('there are no accounts, so nobody can sign in',
    'node scripts/create-user.js --email you@example.com --name "You" '
    + '--business <CODE> --role owner');
} else good(`${c.users} account${c.users === 1 ? '' : 's'}, ${c.floors} open floor`
  + `${c.floors === 1 ? '' : 's'}, ${c.desks} desks`);
if (!c.operators) {
  warn('no platform operator',
    'Optional. It watches every floor and can read none of them: '
    + 'create-user.js --platform-owner');
}

const { rows: types } = await q(
  `SELECT business_type, count(*)::int AS n FROM businesses WHERE is_active
    GROUP BY business_type ORDER BY business_type`);
for (const t of types) {
  if (!BUSINESS_TYPES.includes(t.business_type)) {
    warn(`${t.n} floor(s) are of an unknown trade "${t.business_type}"`,
      'Their desks fall back to the plain names and the universal skills.');
  }
}

// ----------------------------------------------------- who answers buyers
// Not a fault either way, but it is the one setting that changes what reaches
// a customer without anybody reading it, so nobody should have to go looking
// for it. Printed loudly in both directions.
console.log('\nAnswering buyers');
const { rows: answering } = await q(
  `SELECT b.code, r.channel, r.max_in_a_row,
          array_length(r.escalate_words, 1) AS words
     FROM reply_rules r JOIN businesses b ON b.id = r.business_id AND b.is_active
    WHERE r.auto_reply ORDER BY b.code, r.channel`);
if (!answering.length) {
  good('every reply waits for a human — answering by itself is off everywhere');
} else {
  for (const row of answering) {
    warn(`${row.code}/${row.channel}: the desk answers buyers without a person`,
      `Held for a human after ${row.max_in_a_row} unread answers in a thread, on any of `
      + `${row.words} escalate words, and on any reply that promises something. `
      + 'Pausing that floor\'s CRM desk stops it.');
  }
}

// --------------------------------------------------------- the marketplaces
console.log('\nConnecting a shop');
for (const platform of ['shopee', 'lazada', 'tiktok', 'facebook', 'instagram']) {
  if (authorizable(platform)) good(`${platform}: a seller can authorise it from the dashboard`);
  else {
    warn(`${platform}: no app credentials, so the dashboard falls back to pasting keys`,
      `Set this platform's app id and secret to get the proper connect flow.`);
  }
}
if (!url('OAUTH_REDIRECT_BASE') && !url('PUBLIC_URL')) {
  stop('OAUTH_REDIRECT_BASE is not set',
    'The marketplace redirect must land on the dashboard\'s own origin or '
    + 'it arrives signed out. Set it to your https:// dashboard URL.');
} else {
  const base = url('OAUTH_REDIRECT_BASE') || url('PUBLIC_URL');
  if (!/^https:\/\//.test(base)) {
    warn(`the connect redirect points at ${base}`,
      'A marketplace will usually refuse a redirect that is not https.');
  } else good(`the connect redirect lands on ${base}`);
}

// Accounts that are connected but missing a key the sender needs.
const { rows: accounts } = await q(
  `SELECT a.id, a.platform, a.label, a.credentials, b.code
     FROM platform_accounts a JOIN businesses b ON b.id = a.business_id
    WHERE b.is_active ORDER BY b.code, a.platform`);
if (!accounts.length) {
  warn('no shop or page is connected yet',
    'Nothing can go out until at least one is. Market → Connect.');
}
for (const account of accounts) {
  let creds = {};
  try { creds = decryptCredentials(account.credentials) ?? {}; } catch {
    stop(`${account.code}/${account.label}: credentials will not decrypt`,
      'CREDENTIALS_KEY has changed since this was connected. Reconnect it.');
    continue;
  }
  const missing = missingCredentials(account.platform, creds);
  if (missing.length) {
    stop(`${account.code}/${account.label} (${account.platform}) is missing ${missing.join(', ')}`,
      `Reconnect it; ${account.platform} needs ${REQUIRED_CREDENTIALS[account.platform].join(', ')}.`);
  } else good(`${account.code}/${account.label} (${account.platform}) has its keys`);
}

// ------------------------------------------------------------- the workflows
console.log('\nAutomation');
//
// Three of these have a sender in the backend's own process behind them now
// (senders.js), so leaving them unset is a reduced deployment rather than a
// broken one — and saying "never goes out" about a Facebook page that is
// about to be posted to would be a lie. What the senders do not cover is
// named on each line, because that part really is lost.
const hooks = {
  N8N_RETRY_WEBHOOK_URL: ['a rejected draft is revised', 'a rejected draft is never revised'],
  N8N_LIVE_WEBHOOK_URL: ['a live basket gets pinned and the room watched',
    'a live basket is never pinned and no room is watched'],
  N8N_MARKETING_WEBHOOK_URL: ['the Marketing desk can draft a promo',
    'nothing happens when you ask Marketing to write a post'],
};
for (const [name, [works, broken]] of Object.entries(hooks)) {
  if (url(name)) good(`${name} is set — ${works}`);
  else stop(`${name} is not set, so ${broken}`,
    'docker-compose.yml sets all seven; a deployment that overrides the '
    + 'environment has to set them too.');
}

// The three the in-process senders stand in for.
const covered = {
  N8N_DISPATCH_WEBHOOK_URL: ['an approved reply goes out',
    'Meta DMs, marketplace chat and email go out from this process instead.'],
  N8N_POST_SYNC_WEBHOOK_URL: ['an approved post reaches its pages',
    'Facebook, Instagram and TikTok are posted from this process instead.'],
  N8N_CHAT_WEBHOOK_URL: ['an approved inbox reply reaches the buyer',
    'every chat channel is answered from this process instead \u2014 Messenger, '
    + 'Instagram DMs, Shopee, Lazada, TikTok Shop and email.'],
  N8N_PRODUCT_SYNC_WEBHOOK_URL: ['an approved listing reaches its shops',
    'Shopee, Lazada and TikTok Shop listings are created and edited from this '
    + 'process instead.'],
};
for (const [name, [works, instead]] of Object.entries(covered)) {
  if (url(name)) good(`${name} is set — ${works}`);
  else warn(`${name} is not set`, instead);
}
good(`without a workflow, this process can send: ${describeSenders()}`);
// Hiding and delisting never go to the workflow, set or not: its own
// One Item Per Account node reads the accounts out of `account_ids`, which a
// hide does not carry, and then decides create-or-update from the listing
// without ever reading the action the backend sent. So it cannot take a hide
// at all and would re-push a delisted listing rather than remove it.
good('hiding a listing and taking one down always happen in this process — '
  + 'the product sync workflow has no branch for either. A delist deletes the '
  + 'listing and hiding keeps it, on all three marketplaces; a shown product '
  + 'goes back through review on TikTok and Lazada before buyers see it.');
// Unconditional now: a hide or a delist is signed in this process on every
// deployment, so there is no configuration in which these signers are unused.
warn('the marketplace signers have never been accepted by the real platforms',
  'They are the same signers the workflows use, checked against those '
  + 'platforms\u2019 own SDKs and pinned by tests, but nobody here has live '
  + 'seller keys. Watch the first send on a new shop: a signing mistake '
  + 'comes back as error_sign or IncompleteSignature in last_error.');

const reachable = async (name) => {
  const target = url(name);
  if (!target) return null;
  try {
    const res = await fetch(target, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: '{}', signal: AbortSignal.timeout(4000),
    });
    return res.status;
  } catch (err) { return err.message; }
};
const dispatch = await reachable('N8N_DISPATCH_WEBHOOK_URL');
if (dispatch === 404) {
  stop('n8n answers the dispatch webhook with 404',
    'The workflows are imported but not activated, or not imported at all: '
    + 'docker compose exec n8n n8n import:workflow --separate --input=/workflows '
    + 'then activate each one in the editor.');
} else if (typeof dispatch === 'string') {
  stop(`n8n is not reachable (${dispatch})`,
    'The backend cannot hand an approved draft to anything.');
} else if (dispatch !== null) good(`n8n answers the dispatch webhook (${dispatch})`);

// ------------------------------------------------------------- the photos
// Every platform fetches a picture itself, from its own servers, while it
// builds the listing or the post. A path is no use to any of them.
console.log('\nPhotos');
const { rows: relative } = await q(
  `SELECT count(*)::int AS n FROM products p
    WHERE EXISTS (SELECT 1 FROM jsonb_array_elements_text(p.images) u(url)
                   WHERE u.url NOT LIKE 'http%')`);
if (!url('PUBLIC_URL') && !url('OAUTH_REDIRECT_BASE')) {
  stop('PUBLIC_URL is not set, so an uploaded photo is only a path',
    'Shopee, Lazada, TikTok Shop and Facebook all fetch the image over HTTP. '
    + 'Set it to the address the dashboard is reachable at.');
} else good('an uploaded photo gets a full address');
if (relative[0].n) {
  warn(`${relative[0].n} product${relative[0].n === 1 ? ' has a photo' : 's have photos'}`
    + ' saved as a path, not a URL',
    'Those were uploaded before PUBLIC_URL was set. Re-upload them, or the '
    + 'senders will refuse the copy and say why.');
} else good('every product photo is a full address');

// ------------------------------------------------------------------ live
console.log('\nLive selling');
if (!url('LIVE_CHECKOUT_BASE')) {
  warn('LIVE_CHECKOUT_BASE is not set',
    'A claim in a live room will be recorded unanswered rather than sent a '
    + 'checkout link. Fine until you actually go live.');
} else good('a claimer has somewhere to pay');
if (!url('LIVE_REPLY_WEBHOOK_URL')) {
  warn('LIVE_REPLY_WEBHOOK_URL is not set',
    'The desk\'s approved line has nowhere to be posted, so the claimer is '
    + 'told nothing. No open API writes into a live room; this is your own '
    + 'plumbing.');
} else good('the desk\'s line has somewhere to go');

// --------------------------------------------------------------------- end
console.log('');
if (stops) {
  console.log(`${RED}${stops} thing${stops === 1 ? '' : 's'} would stop this working.${OFF}`
    + (warns ? ` ${warns} worth knowing about.` : ''));
} else if (warns) {
  console.log(`${GRN}Nothing is broken.${OFF} ${warns} thing${warns === 1 ? '' : 's'} worth knowing about.`);
} else {
  console.log(`${GRN}Ready.${OFF}`);
}
console.log('');
await closePool();
process.exit(stops ? 1 : 0);
