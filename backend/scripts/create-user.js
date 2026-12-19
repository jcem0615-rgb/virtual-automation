#!/usr/bin/env node
// Create a dashboard account and give it access to one or more businesses.
// There is no sign-up page: accounts are made here, by whoever runs the stack.
//
//   docker compose exec backend node scripts/create-user.js \
//     --email you@example.com --name "Your Name" --business BIZ_ELEC --role owner
//
// Leave --password out and a strong one is generated and printed once.
import { parseArgs } from 'node:util';
import crypto from 'node:crypto';
import { q, closePool } from '../db.js';
import { createUser, grantBusiness, setPlatformOwner } from '../auth.js';

const { values } = parseArgs({
  options: {
    email: { type: 'string' },
    name: { type: 'string' },
    password: { type: 'string' },
    business: { type: 'string', multiple: true },
    role: { type: 'string', default: 'reviewer' },
    'platform-owner': { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
});

function usage(message) {
  if (message) console.error('\n  ' + message);
  console.error(`
  Usage: node scripts/create-user.js --email <email> [options]

    --email     <email>        required
    --name      <display name> defaults to the part before the @
    --password  <password>     at least 10 characters; generated if omitted
    --business  <code|uuid>    repeatable; required unless --platform-owner.
                               --business NONE for no access at all, or
                               --business ALL for every existing floor
    --role      owner|reviewer defaults to reviewer
    --platform-owner           runs the deployment: can open and watch
                               businesses, but is a member of none of them
`);
  process.exit(message ? 1 : 0);
}

if (values.help) usage();
if (!values.email) usage('--email is required.');
if (!['owner', 'reviewer'].includes(values.role)) usage('--role must be owner or reviewer.');
// Naming the floors is not optional any more. Left out, this used to grant the
// role on *every* business that existed — so one forgotten flag turned a new
// reviewer into an owner of every floor on the deployment, silently, and the
// only sign of it was a longer list in the portal. ALL still does that, but
// only when somebody types it.
if (!values.business?.length && !values['platform-owner']) {
  usage('--business is required: a code, NONE for no access, or ALL for every floor.');
}

const password = values.password ?? crypto.randomBytes(12).toString('base64url');
const generated = !values.password;

try {
  // There is exactly one platform operator. Refuse early with the name of the
  // current one rather than letting the unique index throw.
  if (values['platform-owner']) {
    const { rows } = await q('SELECT email FROM users WHERE is_platform_owner');
    if (rows.length) {
      console.error(`
  ${rows[0].email} is already the platform operator, and there is only ever one.

  To move it to someone else:
      node scripts/transfer-owner.js --to <their email>
`);
      process.exit(1);
    }
  }

  const user = await createUser({
    email: values.email,
    password,
    displayName: values.name,
  });

  if (values['platform-owner']) await setPlatformOwner(user.id, true);

  // Resolve the business codes (or uuids) the account should see. A platform
  // operator defaults to none: watching every floor is not the same as being
  // able to read one.
  const only = values.business?.length === 1 ? values.business[0].toUpperCase() : null;
  const noAccess = only === 'NONE';
  const everyFloor = only === 'ALL';
  const { rows: businesses } = noAccess || (values['platform-owner'] && !values.business?.length)
    ? { rows: [] }
    : everyFloor
    ? await q('SELECT id, code, name FROM businesses ORDER BY name')
    : await q(
        `SELECT id, code, name FROM businesses
          WHERE code = ANY($1::text[])
             OR id::text = ANY($1::text[])
          ORDER BY name`,
        [values.business],
      );

  if (!businesses.length && !values['platform-owner'] && !noAccess) {
    console.error('\n  No businesses matched. The account exists but can see nothing yet.');
  }
  for (const business of businesses) {
    await grantBusiness(user.id, business.id, values.role);
  }

  console.log(`
  Account created.

    email     ${user.email}
    name      ${user.display_name}
    role      ${values['platform-owner'] ? 'platform operator' : values.role}
    access    ${businesses.map((b) => b.code).join(', ') || '(no business floors)'}
${generated ? `    password  ${password}\n\n  Store that password now — it is not shown again.` : ''}
`);
} catch (err) {
  if (err.code === '23505') {
    console.error(`\n  An account already exists for ${values.email}.\n`);
  } else {
    console.error('\n  ' + (err.message ?? err) + '\n');
  }
  process.exitCode = 1;
} finally {
  await closePool();
}
