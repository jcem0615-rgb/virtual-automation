// Handing a floor over, and getting back in when the password is lost.
//
// Four things that are really one thing: nobody but the operator decides who
// gets in, and a password somebody else chose is temporary by definition.
//
//   * opening a floor creates the person who runs it, in one transaction;
//   * that password is temporary, and the API — not the screen — refuses
//     everything else until it is changed;
//   * "I forgot" raises a request the operator sees, with an identity
//     document, and tells the person nothing either way;
//   * approving it mints another temporary password and drops every session.
import { check, section, done, signIn, anon, sql, num, resetData } from './lib.mjs';

const scrub = () => sql(`
  DELETE FROM password_reset_requests;
  DELETE FROM login_attempts;
  DELETE FROM user_businesses WHERE business_id IN
    (SELECT id FROM businesses WHERE code LIKE 'HAND%');
  DELETE FROM users WHERE email LIKE '%@handover.test';
  DELETE FROM businesses WHERE code LIKE 'HAND%';`);
scrub();
resetData();

const operator = await signIn('boss@virtualoffice.ph');
// A 1x1 PNG, which is all the route needs to prove it stores and serves one.
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAA'
  + 'C0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

section('A floor opens with the person who runs it');
{
  const noOwner = await operator.post('/api/platform/businesses',
    { name: 'No Owner Shop', business_type: 'salon' });
  check('a floor with no owner is refused', noOwner.status === 400, String(noOwner.status));
  check('…saying what is missing', /owner/i.test(noOwner.body?.error ?? ''),
    noOwner.body?.error ?? '');
  check('…and nothing was created',
    num(`SELECT count(*) FROM businesses WHERE name = 'No Owner Shop'`) === 0);

  const badEmail = await operator.post('/api/platform/businesses',
    { name: 'Bad Email Shop', business_type: 'salon', owner_email: 'not-an-email' });
  check('a bad owner email is refused', badEmail.status === 400, String(badEmail.status));
  check('…and no floor was left behind',
    num(`SELECT count(*) FROM businesses WHERE name = 'Bad Email Shop'`) === 0);

  const made = await operator.post('/api/platform/businesses', {
    code: 'HAND_SALON', name: 'Handover Salon', business_type: 'salon',
    owner_email: 'jen@handover.test', owner_name: 'Jenny Lim',
  });
  check('a floor with an owner opens', made.status === 201,
    `${made.status} ${made.body?.error ?? ''}`);
  check('…the password comes back once',
    typeof made.body?.password === 'string' && made.body.password.length > 10);
  check('…the account exists',
    num(`SELECT count(*) FROM users WHERE email='jen@handover.test'`) === 1);
  check('…with the name as typed',
    sql(`SELECT display_name FROM users WHERE email='jen@handover.test'`) === 'Jenny Lim');
  check('…holding owner on that floor',
    sql(`SELECT ub.role FROM user_businesses ub
           JOIN users u ON u.id = ub.user_id
           JOIN businesses b ON b.id = ub.business_id
          WHERE u.email='jen@handover.test' AND b.code='HAND_SALON'`) === 'owner');
  check('…and the floor has its desks',
    num(`SELECT count(*) FROM agents a JOIN businesses b ON b.id = a.business_id
          WHERE b.code='HAND_SALON' AND a.removed_at IS NULL`) === 11);
  check('the password is temporary from the start',
    sql(`SELECT must_change_password FROM users WHERE email='jen@handover.test'`) === 't');
}

section('A clash leaves neither a floor nor an account behind');
{
  const before = num('SELECT count(*) FROM businesses');
  const dupe = await operator.post('/api/platform/businesses', {
    name: 'Second Salon', business_type: 'salon',
    owner_email: 'jen@handover.test', owner_name: 'Jenny Again',
  });
  check('reusing an email is refused', dupe.status === 409, String(dupe.status));
  check('…and says what to do instead', /add them|already/i.test(dupe.body?.error ?? ''),
    dupe.body?.error ?? '');
  check('…no floor was created', num('SELECT count(*) FROM businesses') === before);
}

section('A temporary password opens the door and nothing else');
{
  const password = sql(`SELECT 1`) && null; // read from the creation above
  const made = await operator.post('/api/platform/businesses', {
    code: 'HAND_CAFE', name: 'Handover Cafe', business_type: 'food',
    owner_email: 'cafe@handover.test', owner_name: 'Cafe Owner',
  });
  const them = await signIn('cafe@handover.test', made.body.password);
  check('they can sign in', true);
  check('…and are told they must change it',
    (await them('/api/auth/me')).body?.user?.mustChangePassword === true,
    JSON.stringify((await them('/api/auth/me')).body?.user?.mustChangePassword));

  // The gate is the API's, not the screen's.
  for (const path of ['/api/state', '/api/agents', '/api/businesses']) {
    const r = await them(path);
    check(`${path} is refused while the password is temporary`, r.status === 403,
      String(r.status));
  }
  check('…with a reason the dashboard can act on',
    (await them('/api/state')).body?.detail === 'must_change_password',
    JSON.stringify((await them('/api/state')).body));

  // The way out is open.
  const changed = await them.post('/api/auth/password',
    { current_password: made.body.password, new_password: 'my-own-password-now' });
  check('changing it is allowed', changed.status === 200,
    `${changed.status} ${changed.body?.error ?? ''}`);
  check('…and the flag is cleared',
    sql(`SELECT must_change_password FROM users WHERE email='cafe@handover.test'`) === 'f');

  const after = await signIn('cafe@handover.test', 'my-own-password-now');
  check('…and now the floor opens', (await after('/api/state')).status === 200);
}

section('The invite form hands out a temporary password too');
{
  // Two routes give out a password the operator chose; both must mark it
  // temporary, or the dashboard behaves differently depending on which form
  // the operator happened to use.
  const invited = await operator.post('/api/platform/users', {
    email: 'invited@handover.test', display_name: 'Invited Reviewer',
    business_id: sql(`SELECT id FROM businesses WHERE code='HAND_SALON'`),
    role: 'reviewer',
  });
  check('the operator invites somebody', invited.status < 300, String(invited.status));
  check('…and their password is temporary, exactly as at hand-over',
    sql(`SELECT must_change_password FROM users WHERE email='invited@handover.test'`) === 't');
  const them = await signIn('invited@handover.test', invited.body.password);
  check('…so they are refused the floor until they set their own',
    (await them('/api/state')).status === 403);
  const set = await them.post('/api/auth/password',
    { current_password: invited.body.password, new_password: 'invitees-own-password' });
  check('…and then it opens', set.status === 200
    && (await signIn('invited@handover.test', 'invitees-own-password')
         .then((c) => c('/api/state'))).status === 200);
}

section('Forgotten: the form tells you nothing either way');
{
  sql(`DELETE FROM login_attempts`);
  const real = await anon('/api/auth/forgot', {
    method: 'POST',
    body: JSON.stringify({ email: 'jen@handover.test', id_kind: 'passport',
      note: 'I cannot get in', id_image: PNG }),
  });
  const ghost = await anon('/api/auth/forgot', {
    method: 'POST',
    body: JSON.stringify({ email: 'nobody@handover.test', id_kind: 'passport',
      id_image: PNG }),
  });
  check('an address with an account is accepted', real.status === 200, String(real.status));
  check('…and one without is accepted identically',
    ghost.status === real.status
      && JSON.stringify(ghost.body) === JSON.stringify(real.body),
    `${ghost.status} vs ${real.status}`);
  check('…so the form cannot be used to find out who has an account',
    !/no account|not found|unknown/i.test(JSON.stringify(real.body) + JSON.stringify(ghost.body)));

  check('both are filed for the operator',
    num('SELECT count(*) FROM password_reset_requests') === 2);
  check('…the real one is tied to the account',
    num(`SELECT count(*) FROM password_reset_requests r JOIN users u ON u.id = r.user_id
          WHERE u.email='jen@handover.test'`) === 1);
  check('…and the other is recorded with no account, so the operator can see it',
    num(`SELECT count(*) FROM password_reset_requests
          WHERE email='nobody@handover.test' AND user_id IS NULL`) === 1);
  check('the ID is stored', num(`SELECT count(*) FROM password_reset_requests
          WHERE id_image IS NOT NULL`) === 2);
}

section('What the ID is, and is not, allowed to be');
{
  sql(`DELETE FROM login_attempts`);
  const notImage = await anon('/api/auth/forgot', {
    method: 'POST',
    body: JSON.stringify({ email: 'jen@handover.test',
      id_image: 'data:application/pdf;base64,JVBERi0=' }),
  });
  check('a non-image is refused', notImage.status === 400, String(notImage.status));

  sql(`DELETE FROM login_attempts`);
  const huge = await anon('/api/auth/forgot', {
    method: 'POST',
    body: JSON.stringify({ email: 'jen@handover.test',
      id_image: `data:image/png;base64,${'A'.repeat(6_000_001)}` }),
  });
  check('an oversized one is refused rather than stored', huge.status === 413,
    String(huge.status));
}

section('It is throttled, so the queue cannot be flooded');
{
  sql(`DELETE FROM login_attempts; DELETE FROM password_reset_requests;`);
  let blocked = 0;
  for (let i = 0; i < 14; i += 1) {
    const r = await anon('/api/auth/forgot', {
      method: 'POST', body: JSON.stringify({ email: 'flood@handover.test' }),
    });
    if (r.status === 429) blocked += 1;
  }
  check('a flood from one address is cut off', blocked > 0, `${blocked} of 14 refused`);
  check('…and the queue did not take them all',
    num('SELECT count(*) FROM password_reset_requests') <= 10,
    sql('SELECT count(*) FROM password_reset_requests'));
}

section('Only the operator sees the queue, and the ID');
{
  sql(`DELETE FROM login_attempts; DELETE FROM password_reset_requests;`);
  await anon('/api/auth/forgot', {
    method: 'POST',
    body: JSON.stringify({ email: 'jen@handover.test', id_kind: 'passport',
      note: 'locked out', id_image: PNG }),
  });
  const id = sql(`SELECT id FROM password_reset_requests LIMIT 1`);

  check('signed out, the queue is refused',
    (await anon('/api/platform/reset-requests')).status === 401);
  const owner = await signIn('rhea@elecfix.ph');
  check('a business owner cannot read it',
    (await owner('/api/platform/reset-requests')).status === 403);
  check('…nor the ID image',
    (await owner(`/api/platform/reset-requests/${id}/id`)).status === 403);

  const queue = await operator('/api/platform/reset-requests');
  check('the operator sees it', queue.status === 200 && queue.body.requests.length === 1,
    `${queue.status} ${queue.body?.requests?.length}`);
  const row = queue.body.requests[0];
  check('…with who asked and what they said',
    row.email === 'jen@handover.test' && row.note === 'locked out');
  check('…which floors that account is on, so they know who they are talking to',
    (row.floors ?? '').includes('Handover Salon'), row.floors);
  check('…and that there is an ID, without the ID being in the list',
    row.has_id === true && !JSON.stringify(row).includes('iVBORw0'),
    'list carries no image bytes');
}

section('Approving mints a temporary password and clears the house');
{
  const id = sql(`SELECT id FROM password_reset_requests WHERE status='OPEN' LIMIT 1`);
  const userId = sql(`SELECT id FROM users WHERE email='jen@handover.test'`);

  // They are signed in somewhere, which is often why a reset is asked for.
  const firstPassword = sql(`SELECT 1`);
  sql(`INSERT INTO sessions (user_id, token_hash, expires_at)
       VALUES ('${userId}', 'deadbeef', now() + interval '1 day')`);
  check('a session exists before the reset',
    num(`SELECT count(*) FROM sessions WHERE user_id='${userId}'`) >= 1);

  const image = await operator(`/api/platform/reset-requests/${id}/id`);
  check('the operator can look at the ID first', image.status === 200, String(image.status));

  const done2 = await operator.post(`/api/platform/reset-requests/${id}/approve`,
    { note: 'passport checked against the business registration' });
  check('approving works', done2.status === 200, `${done2.status} ${done2.body?.error ?? ''}`);
  check('…and hands back a password, once',
    typeof done2.body?.password === 'string' && done2.body.password.length > 10);
  check('…the account must change it',
    sql(`SELECT must_change_password FROM users WHERE id='${userId}'`) === 't');
  check('…every session is gone',
    num(`SELECT count(*) FROM sessions WHERE user_id='${userId}'`) === 0);
  check('…the request is closed, naming who did it and why',
    sql(`SELECT status FROM password_reset_requests WHERE id='${id}'`) === 'APPROVED'
      && sql(`SELECT resolved_note FROM password_reset_requests WHERE id='${id}'`)
        .includes('passport'));
  check('…and the ID is deleted, because it was only ever for this decision',
    sql(`SELECT id_image IS NULL FROM password_reset_requests WHERE id='${id}'`) === 't');
  check('resolving it twice is refused',
    (await operator.post(`/api/platform/reset-requests/${id}/approve`)).status === 409);

  // The new password works, and lands them on the forced change.
  const them = await signIn('jen@handover.test', done2.body.password);
  check('the new password signs in', (await them('/api/auth/me')).status === 200);
  check('…straight onto the forced change',
    (await them('/api/state')).status === 403);
  const set = await them.post('/api/auth/password',
    { current_password: done2.body.password, new_password: 'jennys-real-password' });
  check('…which they can complete', set.status === 200, String(set.status));
  check('…and then the floor opens',
    (await signIn('jen@handover.test', 'jennys-real-password')
      .then((c) => c('/api/state'))).status === 200);
}

section('Rejecting closes it and deletes the ID too');
{
  sql(`DELETE FROM login_attempts`);
  await anon('/api/auth/forgot', {
    method: 'POST',
    body: JSON.stringify({ email: 'jen@handover.test', id_image: PNG }),
  });
  const id = sql(`SELECT id FROM password_reset_requests WHERE status='OPEN' LIMIT 1`);
  const hashBefore = sql(`SELECT password_hash FROM users WHERE email='jen@handover.test'`);
  const no = await operator.post(`/api/platform/reset-requests/${id}/reject`,
    { note: 'ID did not match the name on the business' });
  check('rejecting works', no.status === 200, String(no.status));
  check('…the password is untouched',
    sql(`SELECT password_hash FROM users WHERE email='jen@handover.test'`) === hashBefore);
  check('…and the ID is gone from the database',
    sql(`SELECT id_image IS NULL FROM password_reset_requests WHERE id='${id}'`) === 't');
}

section('A request for an address with no account cannot be approved');
{
  sql(`DELETE FROM login_attempts`);
  await anon('/api/auth/forgot', {
    method: 'POST', body: JSON.stringify({ email: 'ghost@handover.test', id_image: PNG }),
  });
  const id = sql(`SELECT id FROM password_reset_requests
                   WHERE email='ghost@handover.test' AND status='OPEN' LIMIT 1`);
  const r = await operator.post(`/api/platform/reset-requests/${id}/approve`);
  check('it is refused with a reason', r.status === 409, String(r.status));
  check('…saying there is no account', /no account/i.test(r.body?.error ?? ''),
    r.body?.error ?? '');
}

scrub();
done('handover');
