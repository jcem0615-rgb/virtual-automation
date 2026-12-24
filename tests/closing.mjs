// Closing an office, and the word "close" staying honest.
//
// The button says close, not delete, and the only thing making that true is
// that `closed_at` is a column. So the test that earns its place here is the
// row census: count everything the floor owns before and after, and again
// after it is reopened. A change that turned this into a real DELETE would
// sail past a test that only checked the floor had gone from the dashboard —
// which is exactly the test somebody would naturally write.
import { check, section, done, signIn, sql, num, bizId, deskId,
         resetData, internal, invited } from './lib.mjs';

const scrub = () => sql(`
  DELETE FROM user_businesses WHERE business_id IN
    (SELECT id FROM businesses WHERE code = 'BIZ_SHUT');
  DELETE FROM users WHERE email IN ('shutowner@test.ph','shutfloor@test.ph');
  DELETE FROM businesses WHERE code = 'BIZ_SHUT';`);
scrub();
resetData();

const operator = await signIn('boss@virtualoffice.ph');
const made = await operator.post('/api/platform/businesses',
  { code: 'BIZ_SHUT', name: 'Closing Shop', line: 'general',
    owner_email: 'shutfloor@test.ph', owner_name: 'Shut Floor Owner' });
const floor = bizId('BIZ_SHUT');
// A handed-over password is temporary, so the owner sets their own before
// anything else — which is what a real person does on their first visit.
const handed = await invited(operator, {
  email: 'shutowner@test.ph', display_name: 'Shut Owner',
  business_id: floor, role: 'owner',
});
const ownerPassword = handed.password;
const owner = handed.call;
const crm = sql(`SELECT id FROM agents WHERE business_id='${floor}'
                  AND department='CRM' AND removed_at IS NULL`);

// Give the floor a history worth not losing.
const account = sql(`INSERT INTO platform_accounts
    (business_id, platform, label, external_id, credentials)
  VALUES ('${floor}','shopee','Shop','sp-1','x') RETURNING id`);
const product = sql(`INSERT INTO products (business_id, sku, name, price, stock)
  VALUES ('${floor}','SKU-1','A breaker',1200,5) RETURNING id`);
sql(`INSERT INTO orders (business_id, account_id, external_id, order_no,
       buyer_name, total, status)
     VALUES ('${floor}','${account}','sp-ord-1','ORD-1','Marites',1200,'PAID')`);
sql(`INSERT INTO conversations (business_id, account_id, channel, external_id,
       buyer_name, status, last_message_at)
     VALUES ('${floor}','${account}','shopee_chat','t1','Marites','OPEN', now())`);
sql(`INSERT INTO messages (conversation_id, business_id, direction, body)
     SELECT id, business_id, 'IN', 'May stock pa po?' FROM conversations
      WHERE business_id='${floor}'`);
sql(`INSERT INTO business_notes (business_id, kind, subject, body, author)
     VALUES ('${floor}','note','Supplier','Pipe goes up in March','rhea')`);

const census = () => ({
  orders: num(`SELECT count(*) FROM orders WHERE business_id='${floor}'`),
  messages: num(`SELECT count(*) FROM messages WHERE business_id='${floor}'`),
  conversations: num(`SELECT count(*) FROM conversations WHERE business_id='${floor}'`),
  products: num(`SELECT count(*) FROM products WHERE business_id='${floor}'`),
  notes: num(`SELECT count(*) FROM business_notes WHERE business_id='${floor}'`),
  agents: num(`SELECT count(*) FROM agents WHERE business_id='${floor}'`),
  accounts: num(`SELECT count(*) FROM platform_accounts WHERE business_id='${floor}'`),
});
const before = census();

section('The floor is open and working');
{
  check('the owner reads it', (await owner('/api/state')).status === 200);
  check('…and it has a history', before.orders === 1 && before.messages === 1
    && before.notes === 1 && before.agents === 11, JSON.stringify(before));
  check('…its subscription is on trial',
    sql(`SELECT status FROM subscriptions WHERE business_id='${floor}'`) === 'TRIAL',
    sql(`SELECT status FROM subscriptions WHERE business_id='${floor}'`));
}

section('Closing takes the exact name, and the route checks it');
{
  const noConfirm = await owner.post(`/api/businesses/${floor}/close`,
    { reason: 'closed' });
  check('no confirmation is refused', noConfirm.status >= 400, String(noConfirm.status));

  const wrong = await owner.post(`/api/businesses/${floor}/close`,
    { reason: 'closed', confirm: 'Closing Shoppe' });
  check('the wrong name is refused by the route, not only the dialog',
    wrong.status >= 400, String(wrong.status));
  check('…and the floor is still open',
    sql(`SELECT closed_at IS NULL FROM businesses WHERE id='${floor}'`) === 't');

  const badReason = await owner.post(`/api/businesses/${floor}/close`,
    { reason: 'destroyed', confirm: 'Closing Shop' });
  check('an unknown reason is refused', badReason.status >= 400, String(badReason.status));
}

section('Pausing shuts the floor and remembers what the billing was');
{
  const paused = await owner.post(`/api/businesses/${floor}/close`,
    { reason: 'paused', confirm: 'Closing Shop' });
  check('the owner pauses', paused.status === 200,
    `${paused.status} ${paused.body?.error ?? ''}`);
  check('…the floor is closed', sql(`SELECT closed_at IS NOT NULL FROM businesses
          WHERE id='${floor}'`) === 't');
  check('…recorded as paused',
    sql(`SELECT closed_reason FROM businesses WHERE id='${floor}'`) === 'paused');
  check('…naming who did it',
    sql(`SELECT u.email FROM businesses b JOIN users u ON u.id = b.closed_by
          WHERE b.id='${floor}'`) === 'shutowner@test.ph');
  check('…the subscription is PAUSED',
    sql(`SELECT status FROM subscriptions WHERE business_id='${floor}'`) === 'PAUSED');
  check('…and what it was is remembered, so resuming is exact rather than a guess',
    sql(`SELECT paused_from FROM subscriptions WHERE business_id='${floor}'`) === 'TRIAL',
    sql(`SELECT paused_from FROM subscriptions WHERE business_id='${floor}'`));
  check('…is_active is untouched — that is the operator\’s lever, not the owner\’s',
    sql(`SELECT is_active FROM businesses WHERE id='${floor}'`) === 't');
}

section('A closed floor is gone for everyone on it, at once');
{
  check('the owner\’s cookie no longer reaches it',
    (await owner('/api/state')).status === 401
      || ((await owner('/api/state')).body?.agents ?? []).length === 0,
    String((await owner('/api/state')).status));
  check('…and signing in again shows no floor',
    await signIn('shutowner@test.ph', ownerPassword)
      .then(async (c) => ((await c('/api/state')).body?.agents ?? []).length === 0,
            () => true));

  // n8n is stopped too, with words it can act on rather than a bare error.
  const checkout = await internal.post('/api/internal/agents/checkout',
    { business_id: floor, department: 'CRM' });
  check('n8n checkout is 423', checkout.status === 423, String(checkout.status));
  check('…saying CLOSED, not SUSPENDED — two different people did two things',
    checkout.body?.status === 'CLOSED', JSON.stringify(checkout.body));

  const draft = await internal.post('/api/internal/approvals',
    { business_id: floor, agent_id: crm,
      payload: { type: 'sales_reply', title: 't', draft: 'd' } });
  check('…and filing a draft is refused the same way', draft.status === 423,
    String(draft.status));
}

section('Nothing was deleted');
{
  const after = census();
  for (const key of Object.keys(before)) {
    check(`every ${key} row is still there`, after[key] === before[key],
      `${before[key]} → ${after[key]}`);
  }
}

section('Only the operator opens it again');
{
  const reopened = await operator.post(`/api/platform/businesses/${floor}/restore`);
  check('the operator restores it', reopened.status < 300,
    `${reopened.status} ${reopened.body?.error ?? ''}`);
  check('…closed_at is cleared',
    sql(`SELECT closed_at IS NULL FROM businesses WHERE id='${floor}'`) === 't');
  check('…the subscription goes back to exactly what it was, not a guess at ACTIVE',
    sql(`SELECT status FROM subscriptions WHERE business_id='${floor}'`) === 'TRIAL',
    sql(`SELECT status FROM subscriptions WHERE business_id='${floor}'`));

  const back = await signIn('shutowner@test.ph', ownerPassword);
  check('the owner has their floor back',
    ((await back('/api/state')).body?.agents ?? []).length === 11);

  const after = census();
  check('…and it is the same floor, with its history, not an empty one wearing its name',
    JSON.stringify(after) === JSON.stringify(before), JSON.stringify(after));
}

section('Closing for good is CANCELLED, and still deletes nothing');
{
  const shut = await owner.post(`/api/businesses/${floor}/close`,
    { reason: 'closed', confirm: 'Closing Shop' })
    .catch(() => ({ status: 0 }));
  // The owner's old cookie died with the first close; use a fresh one.
  const fresh = await signIn('shutowner@test.ph', ownerPassword);
  const done2 = shut.status === 200 ? shut
    : await fresh.post(`/api/businesses/${floor}/close`,
        { reason: 'closed', confirm: 'Closing Shop' });
  check('the owner closes for good', done2.status === 200,
    `${done2.status} ${done2.body?.error ?? ''}`);
  check('…the subscription is CANCELLED',
    sql(`SELECT status FROM subscriptions WHERE business_id='${floor}'`) === 'CANCELLED');
  check('…and the rows are all still there',
    JSON.stringify(census()) === JSON.stringify(before));
}

section('Suspension is the operator\’s separate lever');
{
  await operator.post(`/api/platform/businesses/${floor}/restore`);
  const off = await operator.patch(`/api/platform/businesses/${floor}`,
    { is_active: false });
  check('the operator suspends a floor', off.status < 300, String(off.status));
  const checkout = await internal.post('/api/internal/agents/checkout',
    { business_id: floor, department: 'CRM' });
  check('n8n is stopped', checkout.status === 423, String(checkout.status));
  check('…and told SUSPENDED this time, not CLOSED',
    checkout.body?.status === 'SUSPENDED', JSON.stringify(checkout.body));
  check('…and closed_at is still clear, because this is the other column',
    sql(`SELECT closed_at IS NULL FROM businesses WHERE id='${floor}'`) === 't');
  await operator.patch(`/api/platform/businesses/${floor}`, { is_active: true });
}

section('Releasing a desk stays open even on a shut floor');
{
  // Blocking it would strand a desk in WORKING with nobody able to free it.
  sql(`UPDATE agents SET status='WORKING' WHERE id='${crm}'`);
  await operator.patch(`/api/platform/businesses/${floor}`, { is_active: false });
  const release = await internal.post(`/api/internal/agents/${crm}/release`);
  check('release is allowed', release.status < 300, String(release.status));
  check('…and the desk is free rather than stuck',
    sql(`SELECT status FROM agents WHERE id='${crm}'`) === 'IDLE',
    sql(`SELECT status FROM agents WHERE id='${crm}'`));
  await operator.patch(`/api/platform/businesses/${floor}`, { is_active: true });
}

scrub();
done('closing');
