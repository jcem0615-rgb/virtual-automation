// Standing a deployment up where there is no shell.
//
// On a laptop or a container you run two commands: `npm run migrate` to apply
// the schema, and `scripts/create-user.js` to make the first account, because
// there is no sign-up page and nobody can sign in until somebody does. A
// serverless host gives you neither a shell nor a one-off job, so without this
// a deployment can be perfectly healthy and permanently unusable — an empty
// database behind a login form nobody has an account for.
//
// This is that, once, over HTTP. What makes it safe to exist is not the token
// on its own but what the route refuses:
//
//   * it lives under /api/internal/*, so it already needs x-internal-token;
//   * it refuses while INTERNAL_TOKEN is unset or still the development
//     default, because a guard everybody knows the value of is not a guard;
//   * and it refuses the moment the deployment has a single account.
//
// That last one is the real lock, and it is deliberately about state rather
// than a flag somebody has to remember to turn off. The route is not
// "disabled after use": it is impossible after use. A token that leaks next
// year cannot use it to mint an account, because by then there is one.
//
// It can also never be a way *in* to an existing deployment: there is no
// branch here that touches a user, a business or a row that already exists.
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, q } from './db.js';
import { createUser, grantBusiness, setPlatformOwner } from './auth.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SQL_DIR = path.resolve(here, '..', 'database');

const ROLES = ['owner', 'reviewer'];

async function applySql(file) {
  const sql = await readFile(path.join(SQL_DIR, file), 'utf8');
  const started = Date.now();
  // One call with the whole file, through the simple query protocol — the
  // same reason scripts/migrate.js does it this way: it is what lets the
  // dollar-quoted function bodies in schema.sql survive intact.
  await pool.query(sql);
  return { file, ms: Date.now() - started };
}

async function schemaIsThere() {
  const { rows } = await q("SELECT to_regclass('public.users') IS NOT NULL AS ready");
  return rows[0].ready;
}

export function registerSetup(app, ctx) {
  const { wrap, HttpError, tx, logAction } = ctx;

  app.post('/api/internal/setup', wrap(async (req, res) => {
    const token = process.env.INTERNAL_TOKEN ?? '';
    if (!token || token === 'dev-internal-token') {
      throw new HttpError(403,
        'INTERNAL_TOKEN is unset or still the development default, '
        + 'so this route is not guarded by anything. Set it and redeploy.');
    }

    // Before anything is written: has this deployment already been stood up?
    // The schema may not exist yet, in which case there is certainly nobody.
    const ready = await schemaIsThere();
    if (ready) {
      const { rows } = await q('SELECT count(*)::int AS n FROM users');
      if (rows[0].n) {
        throw new HttpError(409,
          `this deployment already has ${rows[0].n} account`
          + `${rows[0].n === 1 ? '' : 's'}, so there is nothing to set up. `
          + 'Use scripts/create-user.js or scripts/reset-password.js against '
          + 'the database for anything further.');
      }
    }

    const body = req.body ?? {};
    const email = String(body.email ?? '').trim().toLowerCase();
    const role = body.role ?? 'owner';
    const platformOwner = body.platform_owner === true;
    const wantSeed = body.seed === true;
    const codes = []
      .concat(body.business_code ?? body.business ?? [])
      .map((c) => String(c).trim())
      .filter(Boolean);

    if (!email) throw new HttpError(400, 'email is required');
    if (!ROLES.includes(role)) throw new HttpError(400, `role must be one of ${ROLES.join(', ')}`);

    const applied = [];
    if (!ready) applied.push(await applySql('schema.sql'));
    if (wantSeed) applied.push(await applySql('seed.sql'));

    // Generated, never taken from the request: a password that arrived in a
    // request body has already been written to somebody's shell history and
    // somebody's proxy log. This one is in the response and nowhere else.
    const password = crypto.randomBytes(12).toString('base64url');

    let user;
    try {
      user = await createUser({ email, password, displayName: body.name });
    } catch (err) {
      if (err.code === '23505') throw new HttpError(409, `an account already exists for ${email}`);
      throw err;
    }

    if (platformOwner) await setPlatformOwner(user.id, true);

    // A platform operator is a member of no floor — watching every business is
    // not the same as being able to read one — so it is given access only when
    // a business is named outright.
    const { rows: businesses } = codes.length
      ? await q(
          `SELECT id, code, name FROM businesses
            WHERE code = ANY($1::text[]) OR id::text = ANY($1::text[])
            ORDER BY name`,
          [codes],
        )
      : platformOwner
      ? { rows: [] }
      : await q('SELECT id, code, name FROM businesses ORDER BY name');

    for (const business of businesses) {
      await grantBusiness(user.id, business.id, role);
      await tx((client) => logAction(client, {
        businessId: business.id,
        action: 'DEPLOYMENT_SETUP',
        actor: 'setup',
        actorUserId: user.id,
        detail: { email: user.email, role, schema_applied: applied.map((a) => a.file) },
      }));
    }

    res.status(201).json({
      ok: true,
      applied,
      user: {
        id: user.id,
        email: user.email,
        name: user.display_name,
        role: platformOwner ? 'platform operator' : role,
        access: businesses.map((b) => b.code),
      },
      // Said once. There is no route that will say it again, by design —
      // a forgotten password is scripts/reset-password.js against the database.
      password,
      note: businesses.length || platformOwner
        ? 'Store the password now. This route cannot run again: it refuses once an account exists.'
        : 'The account exists but can see no floors yet — no business matched. '
          + 'Open one from the dashboard, or re-run with seed: true on a fresh database.',
    });
  }));
}
