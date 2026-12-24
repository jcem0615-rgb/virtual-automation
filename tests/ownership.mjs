// One operator, who opens every floor and puts every person on one.
//
// The shape of this platform is one person deciding who gets a floor, and
// three things hold it up: an index that permits exactly one operator, two
// routes behind `requirePlatformOwner` that are the only way an account or a
// membership is ever created, and the operator holding no membership
// anywhere — which is what makes "sees activity, never content" true rather
// than merely intended.
//
// That last one is the test worth having. It is easy to write a portal that
// promises not to show tenant content and then adds a draft field to a
// response six months later, so the check here is on the actual payloads.
import { check, section, done, signIn, sql, num, bizId, resetData,
         invited } from './lib.mjs';

let invitedPassword = null;

// Clean up at the START, not only at the end: a suite that crashed halfway
// through last time must still be able to run. Tidying only on the way out
// means one bad run poisons every run after it.
const scrub = () => sql(`
  DELETE FROM user_businesses WHERE business_id IN
    (SELECT id FROM businesses WHERE code IN ('BIZ_TEST','BIZ_FEW'));
  DELETE FROM user_businesses WHERE user_id IN
    (SELECT id FROM users WHERE email IN
      ('newowner@test.ph','offswitch@test.ph','sneak@x.ph','usurper@x.ph','stranded@test.ph',
       'blankname@test.ph','spaces@test.ph','named@test.ph','realowner@test.ph','sneaky@test.ph','smallfloor@test.ph','testfloor@test.ph'));
  DELETE FROM users WHERE email IN
    ('newowner@test.ph','offswitch@test.ph','sneak@x.ph','usurper@x.ph','stranded@test.ph',
     'blankname@test.ph','spaces@test.ph','named@test.ph','realowner@test.ph');
  DELETE FROM businesses WHERE code IN ('BIZ_TEST','BIZ_FEW');`);
scrub();
resetData();
const elec = bizId('BIZ_ELEC');
const operator = await signIn('boss@virtualoffice.ph');
const owner = await signIn('rhea@elecfix.ph');
const reviewer = await signIn('review@elecfix.ph');

section('There is exactly one operator, and no route makes a second');
{
  check('the database holds one',
    num(`SELECT count(*) FROM users WHERE is_platform_owner`) === 1);

  // A partial unique index, not a convention.
  // A partial unique index, not a convention: the insert is attempted for
  // real and the database is what says no.
  sql(`DO $$ BEGIN
      INSERT INTO users (email, display_name, password_hash, is_platform_owner)
      VALUES ('usurper@x.ph','U','x',true);
    EXCEPTION WHEN unique_violation THEN NULL;
    END $$;`);
  check('the database itself refuses a second, by index',
    num(`SELECT count(*) FROM users WHERE is_platform_owner`) === 1,
    `${num(`SELECT count(*) FROM users WHERE is_platform_owner`)} operator(s)`);
  check('…and the usurper row was not written at all',
    num(`SELECT count(*) FROM users WHERE email='usurper@x.ph'`) === 0);

  // The invite route must ignore the flag even when it is asked for it.
  const sneaky = await operator.post('/api/platform/users', {
    email: 'sneak@x.ph', display_name: 'Sneak', business_id: elec, role: 'owner',
    is_platform_owner: true,
  });
  check('the invite route creates the account', sneaky.status < 300,
    `${sneaky.status} ${sneaky.body?.error ?? ''}`);
  check('…and ignores an is_platform_owner in the body',
    num(`SELECT count(*) FROM users WHERE is_platform_owner`) === 1);
  check('…returning the generated password exactly once',
    typeof sneaky.body?.password === 'string' && sneaky.body.password.length > 10,
    Object.keys(sneaky.body ?? {}).join(','));
  check('…which was generated, not taken from the request',
    sneaky.body?.password !== undefined && !JSON.stringify(sneaky.body?.user ?? {})
      .includes(sneaky.body.password));
  sql(`DELETE FROM user_businesses WHERE user_id =
         (SELECT id FROM users WHERE email='sneak@x.ph');
       DELETE FROM users WHERE email='sneak@x.ph';`);
}

section('An invited account always has a name to print');
{
  // The portal's form posts display_name as an empty string when nobody
  // typed one. `??` does not catch that, so accounts used to arrive blank
  // and the business profile printed an empty "Owner".
  const blank = await operator.post('/api/platform/users', {
    email: 'blankname@test.ph', display_name: '', business_id: elec, role: 'reviewer',
  });
  check('an account created with an empty name is accepted', blank.status < 300,
    String(blank.status));
  check('…and falls back to the email name rather than being blank',
    sql(`SELECT display_name FROM users WHERE email='blankname@test.ph'`) === 'blankname',
    `"${sql(`SELECT display_name FROM users WHERE email='blankname@test.ph'`)}"`);

  const spaces = await operator.post('/api/platform/users', {
    email: 'spaces@test.ph', display_name: '   ', business_id: elec, role: 'reviewer',
  });
  check('whitespace is treated as blank too', spaces.status < 300);
  check('…same fallback',
    sql(`SELECT display_name FROM users WHERE email='spaces@test.ph'`) === 'spaces');

  const named = await operator.post('/api/platform/users', {
    email: 'named@test.ph', display_name: 'Jenny Lim', business_id: elec, role: 'reviewer',
  });
  check('a real name is kept as typed', named.status < 300
    && sql(`SELECT display_name FROM users WHERE email='named@test.ph'`) === 'Jenny Lim');

  // The reason it matters: ownersOf() feeds the floor's profile card.
  const owner2 = await operator.post('/api/platform/users', {
    email: 'realowner@test.ph', display_name: '', business_id: elec, role: 'owner',
  });
  check('an owner invited with no name still prints something on the floor',
    owner2.status < 300
      && sql(`SELECT display_name FROM users WHERE email='realowner@test.ph'`).length > 0,
    `"${sql(`SELECT display_name FROM users WHERE email='realowner@test.ph'`)}"`);

  sql(`DELETE FROM user_businesses WHERE user_id IN (SELECT id FROM users
         WHERE email IN ('blankname@test.ph','spaces@test.ph','named@test.ph','realowner@test.ph'));
       DELETE FROM users WHERE email IN
         ('blankname@test.ph','spaces@test.ph','named@test.ph','realowner@test.ph');`);
}

section('Only the operator opens a floor');
{
  const byOwner = await owner.post('/api/businesses',
    { code: 'BIZ_NEW', name: 'Sneaky Shop', line: 'general',
      owner_email: 'sneaky@test.ph' });
  check('an owner cannot open another office', byOwner.status === 403,
    String(byOwner.status));
  check('…and is told who to ask, rather than getting a bare 404',
    /operator|ask/i.test(byOwner.body?.error ?? ''), byOwner.body?.error ?? '');

  const byOperator = await operator.post('/api/platform/businesses',
    { code: 'BIZ_TEST', name: 'Test Floor', line: 'general',
      owner_email: 'testfloor@test.ph', owner_name: 'Test Owner' });
  check('the operator opens one', byOperator.status < 300,
    `${byOperator.status} ${byOperator.body?.error ?? ''}`);
  const made = bizId('BIZ_TEST');
  check('…with its desks', num(`SELECT count(*) FROM agents WHERE business_id='${made}'`) === 11,
    sql(`SELECT count(*) FROM agents WHERE business_id='${made}'`));
  check('…and the owner it was opened with, because a floor nobody can sign '
      + 'in to is no use to anyone',
    num(`SELECT count(*) FROM user_businesses WHERE business_id='${made}'`) === 1);
  check('…whose password is temporary from the start',
    sql(`SELECT must_change_password FROM users WHERE email='testfloor@test.ph'`) === 't');
  check('…and a subscription row',
    num(`SELECT count(*) FROM subscriptions WHERE business_id='${made}'`) === 1);
}

section('A floor can be opened with only the desks it asked for');
{
  const r = await operator.post('/api/platform/businesses', {
    code: 'BIZ_FEW', name: 'Small Floor', line: 'general',
    departments: ['Sales', 'CRM', 'Admin'],
    owner_email: 'smallfloor@test.ph',
  });
  check('it opens', r.status < 300, `${r.status} ${r.body?.error ?? ''}`);
  const few = bizId('BIZ_FEW');
  check('three desks are on the floor',
    num(`SELECT count(*) FROM agents WHERE business_id='${few}' AND removed_at IS NULL`) === 3);
  check('…and the rest are removed, not missing — so they can come back',
    num(`SELECT count(*) FROM agents WHERE business_id='${few}'`) === 11,
    `${num(`SELECT count(*) FROM agents WHERE business_id='${few}'`)} rows in all`);
  check('…with their skills already provisioned',
    num(`SELECT count(*) FROM agent_skills s JOIN agents a ON a.id = s.agent_id
          WHERE a.business_id='${few}' AND a.removed_at IS NOT NULL`) > 0);
}

section('The operator is the only way a person gets on a floor');
{
  const invite = await operator.post('/api/platform/users', {
    email: 'newowner@test.ph', display_name: 'New Owner',
    business_id: bizId('BIZ_TEST'), role: 'owner',
  });
  check('the operator invites somebody', invite.status < 300, String(invite.status));
  invitedPassword = invite.body?.password;
  check('…and the password comes back once, to be handed over',
    typeof invitedPassword === 'string' && invitedPassword.length > 10);
  check('…and the membership is written',
    num(`SELECT count(*) FROM user_businesses ub JOIN users u ON u.id = ub.user_id
          WHERE u.email='newowner@test.ph'`) === 1);

  const ghost = sql('SELECT gen_random_uuid()');
  const nowhere = await operator.post('/api/platform/users', {
    email: 'stranded@test.ph', display_name: 'Stranded', business_id: ghost, role: 'owner',
  });
  check('inviting onto a floor that does not exist is 404', nowhere.status === 404,
    String(nowhere.status));
  check('…and no account was created and stranded',
    num(`SELECT count(*) FROM users WHERE email='stranded@test.ph'`) === 0);

  const byOwner = await owner.post('/api/platform/users',
    { email: 'x@x.ph', display_name: 'X', business_id: elec, role: 'reviewer' });
  check('an owner cannot invite anybody', byOwner.status === 403, String(byOwner.status));
}

section('Taking access away, and a live session going with it');
{
  const victim = sql(`SELECT id FROM users WHERE email='newowner@test.ph'`);
  const floor = bizId('BIZ_TEST');

  // A real sign-in, not a hand-written row: the point of the rule is that a
  // cookie which worked a second ago stops working, and only a real session
  // can show that.
  // A handed-over password is temporary, so the real first act is to set
  // one's own; `invited()` does exactly that and hands back a live caller.
  const them = await signIn('newowner@test.ph', invitedPassword);
  const settled = await them.post('/api/auth/password',
    { current_password: invitedPassword, new_password: 'newowners-own-password' });
  check('the invited owner sets their own password first', settled.status === 200,
    String(settled.status));
  invitedPassword = 'newowners-own-password';
  const live = await signIn('newowner@test.ph', invitedPassword);
  check('…and can then read their floor', (await live('/api/state')).status === 200);

  // All three of these routes go through `endAccess()`, and a *role change*
  // is one of them — so changing somebody owner → reviewer signs them out
  // too. That is right (their scope changed) and it is easy to break by
  // tidying the shared call out of the role branch, so it gets its own test.
  const beforeDemote = num(`SELECT count(*) FROM sessions WHERE user_id='${victim}'`);
  check('their session is really in the table', beforeDemote > 0, `${beforeDemote}`);
  const demote = await operator.put(`/api/platform/users/${victim}/access/${floor}`,
    { role: 'reviewer' });
  check('the operator changes a role', demote.status < 300, String(demote.status));
  check('…in place, not as a second grant',
    num(`SELECT count(*) FROM user_businesses WHERE user_id='${victim}'`) === 1);
  check('…and it is the new role',
    sql(`SELECT role FROM user_businesses WHERE user_id='${victim}'`) === 'reviewer');
  check('…a role change signs them out too, because their scope changed',
    num(`SELECT count(*) FROM sessions WHERE user_id='${victim}'`) === 0,
    `${beforeDemote} before, ${num(`SELECT count(*) FROM sessions WHERE user_id='${victim}'`)} after`);
  check('…so the cookie they were holding is turned away',
    (await live('/api/state')).status === 401);

  // Sign in afresh, so the revoke is tested against a live session of its own
  // rather than one the role change already took.
  const again = await signIn('newowner@test.ph', invitedPassword);
  check('they sign in again as a reviewer', (await again('/api/state')).status === 200);
  const beforeRevoke = num(`SELECT count(*) FROM sessions WHERE user_id='${victim}'`);
  const revoke = await operator.del(`/api/platform/users/${victim}/access/${floor}`);
  check('the operator takes them off the floor', revoke.status < 300, String(revoke.status));
  check('…the grant is gone',
    num(`SELECT count(*) FROM user_businesses WHERE user_id='${victim}'`) === 0);
  check('…their session was deleted',
    beforeRevoke > 0
      && num(`SELECT count(*) FROM sessions WHERE user_id='${victim}'`) === 0,
    `${beforeRevoke} before, ${num(`SELECT count(*) FROM sessions WHERE user_id='${victim}'`)} after`);
  check('…and the cookie they still hold is turned away',
    (await again('/api/state')).status === 401);
  check('…and signing in again gets them no floor at all',
    await signIn('newowner@test.ph', invitedPassword)
      .then(async (c) => ((await c('/api/state')).body?.agents ?? []).length === 0,
            () => true));
}

section('Switching a whole account off is wider, and keeps the grants');
{
  const floor = bizId('BIZ_TEST');
  const { call: them, password: theirPassword } = await invited(operator,
    { email: 'offswitch@test.ph', display_name: 'Off', business_id: floor, role: 'owner' });
  const made = { body: { password: theirPassword } };
  const off = sql(`SELECT id FROM users WHERE email='offswitch@test.ph'`);
  check('they can sign in first', (await them('/api/state')).status === 200);

  const deactivate = await operator.patch(`/api/platform/users/${off}`,
    { is_active: false });
  check('the operator switches the account off', deactivate.status < 300,
    String(deactivate.status));
  check('…the account is inactive',
    sql(`SELECT is_active FROM users WHERE id='${off}'`) === 'f');
  check('…its grants are kept, for when it comes back',
    num(`SELECT count(*) FROM user_businesses WHERE user_id='${off}'`) === 1);
  check('…their live cookie is turned away',
    (await them('/api/state')).status === 401);
  check('…and they cannot sign in again either',
    await signIn('offswitch@test.ph', made.body.password).then(() => false, () => true));

  const back = await operator.patch(`/api/platform/users/${off}`, { is_active: true });
  check('switching it back on works', back.status < 300);
  check('…and they can sign in again, with the same grant',
    await signIn('offswitch@test.ph', made.body.password).then(() => true, () => false));
}

section('The operator cannot switch themselves off');
{
  const self = sql(`SELECT id FROM users WHERE is_platform_owner`);
  const r = await operator.patch(`/api/platform/users/${self}`, { is_active: false });
  check('it is refused', r.status >= 400, String(r.status));
  check('…and they are still active, or the deployment locks itself out',
    sql(`SELECT is_active FROM users WHERE id='${self}'`) === 't');
}

section('The operator sees activity, never content');
{
  // Put real content on a floor, then read every platform payload and prove
  // none of it comes back.
  const sales = sql(`SELECT id FROM agents WHERE business_id='${elec}'
                      AND department='Sales' AND removed_at IS NULL`);
  const secret = 'SECRET-DRAFT-TEXT-sentinel';
  sql(`INSERT INTO approvals (business_id, agent_id, status, payload_json, feedback)
       VALUES ('${elec}','${sales}','REJECTED',
               '{"type":"sales_reply","title":"${secret}","draft":"${secret}",
                 "recipient":"buyer@example.ph"}'::jsonb, '${secret}')`);

  const payloads = [];
  for (const path of ['/api/platform/overview', '/api/platform/users']) {
    const r = await operator(path);
    if (r.status === 200) payloads.push([path, JSON.stringify(r.body)]);
  }
  check('the operator can read their portal', payloads.length > 0,
    payloads.map(([p]) => p).join(', '));
  for (const [path, text] of payloads) {
    check(`${path} carries no draft, title, recipient or feedback`,
      !text.includes(secret), text.includes(secret) ? 'LEAKED' : 'clean');
  }

  // And the tenant routes return nothing for them, because they hold no
  // membership — not because the handler filters them out.
  const state = await operator('/api/state');
  check('a tenant read returns nothing for the operator',
    state.status !== 200 || (state.body?.agents ?? []).length === 0,
    `${state.status}, ${(state.body?.agents ?? []).length} desks`);
  check('…and they hold no membership anywhere, which is why',
    num(`SELECT count(*) FROM user_businesses WHERE user_id =
          (SELECT id FROM users WHERE is_platform_owner)`) === 0);
}

section('Nobody else reaches the portal');
{
  for (const [who, call] of [['an owner', owner], ['a reviewer', reviewer]]) {
    check(`${who} cannot read the overview`,
      (await call('/api/platform/overview')).status === 403);
    check(`${who} cannot list accounts there`,
      (await call('/api/platform/users')).status === 403);
  }
}

// Leave the floors as we found them.
scrub();
sql('DELETE FROM approvals;');

done('ownership');
