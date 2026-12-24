// Changing your own password.
//
// The route exists because a serverless deployment has no shell, so
// `reset-password.js` is out of reach and a forgotten password meant
// somebody with database access. What makes it safe to expose is the
// current password: a session alone must not be enough to lock the real
// owner out, or a stolen cookie becomes a permanent takeover.
//
// The other half is the clean-up. Changing a password usually means somebody
// else may have had it, so every other session goes — but not the one doing
// the asking.
import { check, section, done, signIn, anon, sql, num, resetData } from './lib.mjs';

resetData();
const API = process.env.API ?? 'http://127.0.0.1:4100';
const PW = 'correct horse battery';
const hashOf = (email) => sql(`SELECT password_hash FROM users WHERE email='${email}'`);

// A throwaway account, so a failed run cannot lock the shared fixtures out.
const operator = await signIn('boss@virtualoffice.ph');
const made = await operator.post('/api/platform/users', {
  email: 'pw@test.ph', display_name: 'Password Tester',
  business_id: sql(`SELECT id FROM businesses WHERE code='BIZ_ELEC'`), role: 'owner',
});
let password = made.body?.password;
check('a test account exists to change the password of',
  typeof password === 'string', `${made.status}`);

section('It needs a session of its own');
{
  const out = await anon('/api/auth/password', {
    method: 'POST',
    body: JSON.stringify({ current_password: password, new_password: 'whatever-long' }),
  });
  check('signed out, it is 401', out.status === 401, String(out.status));
}

section('The current password is what stops a stolen cookie');
{
  const them = await signIn('pw@test.ph', password);
  const before = hashOf('pw@test.ph');

  const guess = await them.post('/api/auth/password',
    { current_password: 'not-the-password', new_password: 'a-brand-new-one' });
  check('a wrong current password is refused', guess.status === 403, String(guess.status));
  check('…saying which one was wrong, not just "no"',
    /current password/i.test(guess.body?.error ?? ''), guess.body?.error ?? '');
  check('…and the password did not change', hashOf('pw@test.ph') === before);

  const none = await them.post('/api/auth/password', { new_password: 'a-brand-new-one' });
  check('leaving it out is refused too', none.status === 400, String(none.status));
  check('…and still nothing changed', hashOf('pw@test.ph') === before);
}

section('The rules are hashPassword()\u2019s, in one place');
{
  const them = await signIn('pw@test.ph', password);
  const before = hashOf('pw@test.ph');

  const short = await them.post('/api/auth/password',
    { current_password: password, new_password: 'admin123' });
  check('a password under ten characters is refused', short.status === 400,
    String(short.status));
  check('…in the same words create-user.js would use',
    /at least 10 characters/.test(short.body?.error ?? ''), short.body?.error ?? '');

  const same = await them.post('/api/auth/password',
    { current_password: password, new_password: password });
  check('setting the one you already have is refused', same.status === 400,
    String(same.status));
  check('…and none of that changed the row', hashOf('pw@test.ph') === before);
}

section('A change takes, and the old password stops working');
{
  const them = await signIn('pw@test.ph', password);
  const before = hashOf('pw@test.ph');
  const next = 'a-much-better-password-9f2b';

  const ok = await them.post('/api/auth/password',
    { current_password: password, new_password: next });
  check('the change is accepted', ok.status === 200,
    `${ok.status} ${ok.body?.error ?? ''}`);
  check('…the stored hash really moved', hashOf('pw@test.ph') !== before);
  check('…and it is a scrypt hash, not the password in clear',
    hashOf('pw@test.ph').startsWith('scrypt$')
      && !hashOf('pw@test.ph').includes(next));

  check('the new password signs in',
    await signIn('pw@test.ph', next).then(() => true, () => false));
  check('…and the old one no longer does',
    await signIn('pw@test.ph', password).then(() => false, () => true));
  password = next;
}

section('Every other session goes; the one that asked stays');
{
  const userId = sql(`SELECT id FROM users WHERE email='pw@test.ph'`);
  sql(`DELETE FROM sessions WHERE user_id='${userId}'`);

  // Three places signed in as them: a phone, a laptop, and whoever else.
  const phone = await signIn('pw@test.ph', password);
  const laptop = await signIn('pw@test.ph', password);
  const other = await signIn('pw@test.ph', password);
  check('three sessions are open',
    num(`SELECT count(*) FROM sessions WHERE user_id='${userId}'`) === 3,
    sql(`SELECT count(*) FROM sessions WHERE user_id='${userId}'`));

  const next = 'changed-from-the-laptop-77';
  const ok = await laptop.post('/api/auth/password',
    { current_password: password, new_password: next });
  check('the laptop changes it', ok.status === 200, String(ok.status));
  check('…and only its own session is left',
    num(`SELECT count(*) FROM sessions WHERE user_id='${userId}'`) === 1,
    sql(`SELECT count(*) FROM sessions WHERE user_id='${userId}'`));
  check('the laptop is still signed in — it would read as a failure otherwise',
    (await laptop('/api/state')).status === 200);
  check('…the phone is turned out', (await phone('/api/state')).status === 401);
  check('…and so is the other one', (await other('/api/state')).status === 401);
  password = next;
}

section('It is every account\u2019s, not only the operator\u2019s');
{
  const them = await signIn('rhea@elecfix.ph', PW);
  const ok = await them.post('/api/auth/password',
    { current_password: PW, new_password: 'rheas-own-new-password' });
  check('a tenant owner can change their own', ok.status === 200, String(ok.status));
  // Put the fixture back, or every later suite fails to sign in.
  const back = await signIn('rhea@elecfix.ph', 'rheas-own-new-password');
  const restored = await back.post('/api/auth/password',
    { current_password: 'rheas-own-new-password', new_password: PW });
  check('…and back again, leaving the fixtures as they were',
    restored.status === 200 && await signIn('rhea@elecfix.ph', PW).then(() => true, () => false));

  const operator2 = await signIn('boss@virtualoffice.ph', PW);
  const opOk = await operator2.post('/api/auth/password',
    { current_password: PW, new_password: 'operators-own-new-password' });
  check('the platform operator can too — the account that most needs it',
    opOk.status === 200, String(opOk.status));
  const opBack = await signIn('boss@virtualoffice.ph', 'operators-own-new-password');
  await opBack.post('/api/auth/password',
    { current_password: 'operators-own-new-password', new_password: PW });
  check('…and back', await signIn('boss@virtualoffice.ph', PW).then(() => true, () => false));
}

section('You cannot change anybody else\u2019s');
{
  // There is no route that takes a user id at all — the only account this
  // can touch is whoever the cookie resolves to. Proven by changing one and
  // checking the other did not move.
  const rheaBefore = hashOf('rhea@elecfix.ph');
  const them = await signIn('pw@test.ph', password);
  await them.post('/api/auth/password',
    { current_password: password, new_password: 'yet-another-password-1' });
  check('changing one account leaves the others alone',
    hashOf('rhea@elecfix.ph') === rheaBefore);
}

sql(`DELETE FROM user_businesses WHERE user_id IN
       (SELECT id FROM users WHERE email='pw@test.ph');
     DELETE FROM users WHERE email='pw@test.ph';`);
done('password');
