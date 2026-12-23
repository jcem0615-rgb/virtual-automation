// A customer, their whole history, and whose they are.
//
// Three things were asked for and they lean on one idea: the person on the
// other end is a row, not a name repeated on unrelated threads. So the tests
// that matter most are about identity — two threads from one buyer becoming
// one history, and two different buyers NOT becoming one — because every
// other promise here is built on getting that right. A merge that is too
// eager shows one customer another customer's messages, which is the worst
// thing this feature could do.
import { check, section, done, signIn, internal, sql, num,
         bizId, deskId, resetData } from './lib.mjs';

resetData();
const elec = bizId('BIZ_ELEC');
const owner = await signIn('rhea@elecfix.ph');
const reviewer = await signIn('review@elecfix.ph');
const crm = deskId('BIZ_ELEC', 'CRM');
const sales = deskId('BIZ_ELEC', 'Sales');

// Two shops of its own, so the suite does not lean on another's fixtures.
const shop = sql(`INSERT INTO platform_accounts
    (business_id, platform, label, external_id, credentials)
  VALUES ('${elec}','shopee','Shop A','sp-cust','x') RETURNING id`);
const page = sql(`INSERT INTO platform_accounts
    (business_id, platform, label, external_id, credentials)
  VALUES ('${elec}','facebook','Elecfix Page','fb-cust','x') RETURNING id`);

const inbound = (body) => internal.post('/api/internal/conversations', body);

// ------------------------------------------------------------------------
section('One buyer writing twice is one customer');
{
  const a = await inbound({ business_id: elec, account_id: shop, channel: 'shopee_chat',
    external_id: 'sp-1', buyer_name: 'Marites Cruz', buyer_handle: '90901',
    body: 'Magkano po ang breaker?' });
  check('the first message is filed', a.status < 300, String(a.status));
  const b = await inbound({ business_id: elec, account_id: shop, channel: 'shopee_chat',
    external_id: 'sp-2', buyer_name: 'Marites C.', buyer_handle: '90901',
    body: 'Pwede po bang COD?' });
  check('…and a second thread from the same handle', b.status < 300);

  const n = sql(`select count(*)::int from customers where business_id='${elec}'`);
  check('they are one customer, not two', n === '1', `${n} customers`);
  check('…holding both threads',
    sql(`select count(*)::int from conversations c
          join customers cu on cu.id = c.customer_id`) === '2');
  check('…identified by the platform id, not the name',
    sql(`select identity from customers`) === 'h:90901');
  check('…and the newest spelling of their name wins',
    sql(`select name from customers`) === 'Marites C.');
}

// ------------------------------------------------------------------------
section('A different buyer is NOT merged into them');
{
  // Same shop, different handle: a different person who must stay apart.
  await inbound({ business_id: elec, account_id: shop, channel: 'shopee_chat',
    external_id: 'sp-3', buyer_name: 'Marites Cruz', buyer_handle: '70707',
    body: 'Different person, same name.' });
  check('a different handle is a different customer',
    sql(`select count(*)::int from customers`) === '2');

  // The same handle string on a DIFFERENT shop is also a different person:
  // a handle is only unique within the account that issued it.
  await inbound({ business_id: elec, account_id: page, channel: 'meta_dm',
    external_id: 'fb-1', buyer_name: 'Someone Else', buyer_handle: '90901',
    body: 'Same number, other platform.' });
  check('…and so is the same handle on another shop',
    sql(`select count(*)::int from customers`) === '3',
    sql(`select string_agg(identity||'@'||coalesce(acc.label,'-'), ', ')
           from customers cu left join platform_accounts acc on acc.id = cu.account_id`));

  // No handle at all: identity falls back to the name, case-folded.
  await inbound({ business_id: elec, account_id: shop, channel: 'shopee_chat',
    external_id: 'sp-4', buyer_name: 'Walk In', body: 'No handle here.' });
  await inbound({ business_id: elec, account_id: shop, channel: 'shopee_chat',
    external_id: 'sp-5', buyer_name: 'walk in', body: 'Nor here.' });
  check('a buyer with no handle falls back to their name, case ignored',
    sql(`select count(*)::int from customers`) === '4');
  check('…and that is marked as a name match, so it cannot collide with a handle',
    sql(`select count(*)::int from customers where identity = 'n:walk in'`) === '1');
}

// ------------------------------------------------------------------------
console.log('\nThe customer\'s history reads as one story');
let marites = null;
{
  marites = sql(`select id from customers where identity='h:90901'
                  and account_id='${shop}'`);
  const seen = await owner(`/api/customers/${marites}`);
  check('their page comes back', seen.status === 200, String(seen.status));
  check('…with both threads on it', (seen.body?.threads ?? []).length === 2);
  check('…and the messages of both, in one run',
    (seen.body?.messages ?? []).length === 2
    && seen.body.messages[0].body.includes('Magkano'),
    (seen.body?.messages ?? []).map((m) => m.body.slice(0, 12)).join(' | '));
  check('…each saying which thread and channel it came from',
    (seen.body?.messages ?? []).every((m) => m.conversation_id && m.channel));
  check('…and nobody is handling them yet',
    seen.body?.customer?.agent_id === null);

  const list = await owner(`/api/customers?business_id=${elec}`);
  check('the floor lists its customers', (list.body?.customers ?? []).length === 4,
    String((list.body?.customers ?? []).length));
  check('…with a thread and message count on each',
    (list.body?.customers ?? []).some((c) => c.threads === 2 && c.messages === 2));
  check('…and can be narrowed to the ones nobody has',
    ((await owner(`/api/customers?business_id=${elec}&desk=none`)).body?.customers ?? [])
      .length === 4);
}

// ------------------------------------------------------------------------
section('A customer belongs to another floor, so it is 404 not 403');
{
  const itsol = sql(`select id from businesses where code='BIZ_ITSOL'`);
  const theirs = sql(`insert into customers (business_id, identity, name)
                      values ('${itsol}','h:zzz','Not Yours') returning id`);
  const peek = await owner(`/api/customers/${theirs}`);
  check('reading it answers 404', peek.status === 404, String(peek.status));
  check('…which cannot be used to learn that it exists',
    (peek.body?.error ?? '').toLowerCase().includes('not found'),
    peek.body?.error ?? '');
  sql(`delete from customers where id='${theirs}'`);
}

// ------------------------------------------------------------------------
console.log('\nGiving a customer to a desk is the owner\'s call');
{
  const asReviewer = await reviewer(`/api/customers/${marites}/desk`, {
    method: 'PUT', body: JSON.stringify({ agent_id: crm }) });
  check('a reviewer cannot assign', asReviewer.status === 403, String(asReviewer.status));

  const offFloor = sql(`select id from agents where business_id='${elec}'
                         and department='Marketing'`);
  sql(`update agents set removed_at = now() where id='${offFloor}'`);
  const gone = await owner(`/api/customers/${marites}/desk`, {
    method: 'PUT', body: JSON.stringify({ agent_id: offFloor }) });
  check('a desk that is off the floor is refused', gone.status === 404, String(gone.status));
  sql(`update agents set removed_at = null where id='${offFloor}'`);

  const other = sql(`select id from agents where business_id
                     = (select id from businesses where code='BIZ_ITSOL') limit 1`);
  const wrongFloor = await owner(`/api/customers/${marites}/desk`, {
    method: 'PUT', body: JSON.stringify({ agent_id: other }) });
  check('…and so is a desk on another floor', wrongFloor.status === 404);

  const given = await owner(`/api/customers/${marites}/desk`, {
    method: 'PUT', body: JSON.stringify({ agent_id: crm }) });
  check('the owner assigns them', given.status === 200,
    `${given.status} ${given.body?.error ?? ''}`);
  check('…and the page says which desk, by its name on this floor',
    given.body?.customer?.desk_department === 'CRM'
    && Boolean(given.body?.customer?.desk_name),
    `${given.body?.customer?.desk_department} / ${given.body?.customer?.desk_name}`);
  check('…naming who decided it',
    given.body?.customer?.assigned_by_email === 'rhea@elecfix.ph');
  check('…and the floor\'s log records it',
    sql(`select count(*)::int from action_logs
          where action='CUSTOMER_ASSIGNED' and business_id='${elec}'`) === '1');

  check('the unassigned filter now shows one fewer',
    ((await owner(`/api/customers?business_id=${elec}&desk=none`)).body?.customers ?? [])
      .length === 3);

  const dropped = await owner(`/api/customers/${marites}/desk`, { method: 'DELETE' });
  check('taking them back off works', dropped.status === 200);
  check('…and doing it twice says so rather than pretending',
    (await owner(`/api/customers/${marites}/desk`, { method: 'DELETE' })).status === 409);
  await owner(`/api/customers/${marites}/desk`, {
    method: 'PUT', body: JSON.stringify({ agent_id: crm }) });
}

// ------------------------------------------------------------------------
console.log('\nA desk\'s customers: the given and the worked are kept apart');
{
  // The CRM desk drafts a reply to Marites, which is what "worked" means.
  const thread = sql(`select c.id from conversations c
                       where c.customer_id='${marites}' order by c.created_at limit 1`);
  await owner(`/api/inbox/${thread}/reply`, {
    method: 'POST', body: JSON.stringify({ draft: 'Opo, meron po.' }) });

  const mine = await owner(`/api/agents/${crm}/customers`);
  check('the CRM desk has them as assigned',
    (mine.body?.assigned ?? []).some((c) => c.id === marites));
  check('…and as worked, because it drafted for them',
    (mine.body?.worked ?? []).some((c) => c.id === marites),
    JSON.stringify((mine.body?.worked ?? []).map((c) => c.name)));
  check('…with how many drafts and when the last one was',
    (mine.body?.worked ?? [])[0]?.drafts === 1
    && Boolean((mine.body?.worked ?? [])[0]?.last_draft_at));

  const salesDesk = await owner(`/api/agents/${sales}/customers`);
  check('a desk that was given nobody has an empty assigned list',
    (salesDesk.body?.assigned ?? []).length === 0);
  check('…and an empty worked list, rather than everybody',
    (salesDesk.body?.worked ?? []).length === 0,
    JSON.stringify((salesDesk.body?.worked ?? []).map((c) => c.name)));

  // The two lists are genuinely different: give Sales a customer it has
  // never worked for, and it must appear in one list and not the other.
  const quiet = sql(`select id from customers where identity='n:walk in'`);
  await owner(`/api/customers/${quiet}/desk`, {
    method: 'PUT', body: JSON.stringify({ agent_id: sales }) });
  const after = await owner(`/api/agents/${sales}/customers`);
  check('a customer given to a desk that never worked for them is assigned only',
    (after.body?.assigned ?? []).length === 1 && (after.body?.worked ?? []).length === 0,
    `assigned ${(after.body?.assigned ?? []).length}, worked ${(after.body?.worked ?? []).length}`);
}

// ------------------------------------------------------------------------
console.log('\nA desk\'s own history');
{
  const h = await owner(`/api/agents/${crm}/history`);
  check('the history comes back', h.status === 200, String(h.status));
  check('…naming the desk', h.body?.agent?.department === 'CRM');
  check('…with the draft it filed', (h.body?.drafts ?? []).length === 1,
    JSON.stringify((h.body?.drafts ?? []).map((d) => d.kind)));
  check('…saying which customer it was for',
    (h.body?.drafts ?? [])[0]?.customer_name === 'Marites C.',
    (h.body?.drafts ?? [])[0]?.customer_name ?? '-');
  check('…and a tally counted over everything, not just this page',
    h.body?.tally?.filed === 1 && h.body?.tally?.waiting === 1
    && h.body?.tally?.approved === 0,
    JSON.stringify(h.body?.tally));
  check('…plus the events that happened to the desk',
    Array.isArray(h.body?.events) && h.body.events.length > 0,
    String((h.body?.events ?? []).length));

  const reviewerSees = await reviewer(`/api/agents/${crm}/history`);
  check('a reviewer on the floor may read it too', reviewerSees.status === 200);

  // Another floor's desk is 404, like everything else tenant-scoped.
  const theirs = sql(`select id from agents where business_id
                      = (select id from businesses where code='BIZ_ITSOL') limit 1`);
  check('another floor\'s desk is 404',
    (await owner(`/api/agents/${theirs}/history`)).status === 404);
  check('…and so is its customer list',
    (await owner(`/api/agents/${theirs}/customers`)).status === 404);
}

// ------------------------------------------------------------------------
section('The tally counts what happened, not what is on screen');
{
  const pending = sql(`select id from approvals where agent_id='${crm}' limit 1`);
  await owner(`/api/approvals/${pending}/reject`, {
    method: 'POST', body: JSON.stringify({ feedback: 'too short', remember: false }) });
  const h = await owner(`/api/agents/${crm}/history`);
  check('a rejection moves the tally',
    h.body?.tally?.rejected === 1 && h.body?.tally?.waiting === 0,
    JSON.stringify(h.body?.tally));
  check('…and the draft carries the reason it was turned down',
    (h.body?.drafts ?? [])[0]?.feedback === 'too short',
    (h.body?.drafts ?? [])[0]?.feedback ?? '-');
}

done('customers');
