// The inbox, and the one exception to the gate.
//
// Auto-reply is the only path in this application where something reaches a
// customer without a person reading it, so `screenReply()` is the most
// consequential function in the codebase. Each of its holds gets a test, and
// each one asserts the same two things: the reply did NOT go out, and the
// draft was filed exactly as it would have been anyway — the switch adds a
// fast lane, it must never remove the queue.
import { check, section, done, signIn, internal, sql, num,
         bizId, deskId, resetData } from './lib.mjs';

resetData();
const elec = bizId('BIZ_ELEC');
const owner = await signIn('rhea@elecfix.ph');
const reviewer = await signIn('review@elecfix.ph');
const crm = deskId('BIZ_ELEC', 'CRM');
const account = sql(`INSERT INTO platform_accounts
    (business_id, platform, label, external_id, credentials)
  VALUES ('${elec}','shopee','Shop A','sp-1','x') RETURNING id`);

let seq = 0;
const inbound = (body, name = 'Marites') => internal.post('/api/internal/conversations', {
  business_id: elec, account_id: account, channel: 'shopee_chat',
  external_id: `t${++seq}`, buyer_name: name, buyer_handle: `h${seq}`, body,
});
const draft = (conversationId, payload) =>
  internal.post(`/api/internal/conversations/${conversationId}/draft`, {
    agent_id: crm, draft: 'Opo, meron po.', confident: true, ...payload,
  });
const outbound = () => num(`SELECT count(*) FROM messages WHERE direction='OUT'`);
// Rules are keyed (business_id, channel) and patched by their own id.
const ruleId = (channel) => sql(`SELECT id FROM reply_rules
  WHERE business_id='${elec}' AND channel='${channel}'`);
const setRule = (channel, patch) =>
  owner.patch(`/api/reply-rules/${ruleId(channel)}`, patch);
// The words a channel ships with, so a test that replaces them can put them back.
const defaultWords = sql(`SELECT array_to_string(escalate_words, ',')
  FROM reply_rules WHERE business_id='${elec}' AND channel='shopee_chat'`).split(',');

section('A message arrives and becomes a thread');
{
  const r = await inbound('Magkano po ang breaker?');
  check('it is filed', r.status < 300, String(r.status));
  check('…as a conversation', num(`SELECT count(*) FROM conversations`) === 1);
  check('…with the message on it', num(`SELECT count(*) FROM messages`) === 1);
  check('…marked unread', num(`SELECT unread FROM conversations`) === 1);
  check('…and the owner can see it in the inbox',
    ((await owner('/api/inbox')).body?.conversations ?? []).length === 1);
}

section('With the switch off, every reply waits — which is the default');
{
  check('auto-reply is off on every channel out of the box',
    num(`SELECT count(*) FROM reply_rules WHERE business_id='${elec}' AND auto_reply`) === 0);

  const c = sql(`SELECT id FROM conversations LIMIT 1`);
  const d = await draft(c);
  check('the desk files a reply', d.status < 300, String(d.status));
  check('…it was NOT sent', (d.body?.auto ?? false) === false, JSON.stringify(d.body?.auto));
  check('…nothing went out', outbound() === 0);
  check('…it is PENDING for a person',
    num(`SELECT count(*) FROM approvals WHERE status='PENDING'`) === 1);
  check('…and the thread says it is waiting on an approval',
    sql(`SELECT status FROM conversations WHERE id='${c}'`) === 'AWAITING_APPROVAL');
}

section('Only an owner may turn the switch on, and it is logged');
{
  const byReviewer = await reviewer.patch(`/api/reply-rules/${ruleId('shopee_chat')}`,
    { auto_reply: true });
  check('a reviewer cannot', byReviewer.status === 403, String(byReviewer.status));

  const byOwner = await setRule('shopee_chat', { auto_reply: true });
  check('an owner can', byOwner.status < 300,
    `${byOwner.status} ${byOwner.body?.error ?? ''}`);
  check('…and it goes in the log with their email',
    num(`SELECT count(*) FROM action_logs WHERE action='AUTO_REPLY_ENABLED'
          AND actor='rhea@elecfix.ph'`) === 1);
  check('…for that channel only',
    num(`SELECT count(*) FROM reply_rules WHERE business_id='${elec}' AND auto_reply`) === 1);
}

section('On, and the desk sure of itself, a plain reply goes');
{
  sql(`DELETE FROM approvals; DELETE FROM messages WHERE direction='OUT';`);
  const r = await inbound('May stock pa po ba?');
  const c = r.body?.conversation?.id ?? sql(`SELECT id FROM conversations
     ORDER BY created_at DESC LIMIT 1`);
  const d = await draft(c, { draft: 'Opo, meron pa po kaming stock.' });
  check('the desk answers by itself', d.body?.auto === true, JSON.stringify(d.body));
  check('…one message went out', outbound() === 1);
  check('…through the same approval row a person would have used',
    num(`SELECT count(*) FROM approvals WHERE status='APPROVED'`) === 1);
  check('…with resolved_by = auto, so the row says whose decision it was',
    sql(`SELECT resolved_by FROM approvals WHERE status='APPROVED'`) === 'auto');
  check('…and no user is named on it',
    sql(`SELECT resolved_by_user_id IS NULL FROM approvals
          WHERE status='APPROVED'`) === 't');
  check('…the message is marked as sent without a person',
    sql(`SELECT sent_automatically FROM messages WHERE direction='OUT'`) === 't');
}

const held = async (label, { message, draftText, extra = {} }) => {
  sql(`DELETE FROM approvals; DELETE FROM messages WHERE direction='OUT';`);
  const r = await inbound(message ?? 'May stock po?');
  const c = r.body?.conversation?.id ?? sql(`SELECT id FROM conversations
     ORDER BY created_at DESC LIMIT 1`);
  const d = await draft(c, { draft: draftText ?? 'Opo, meron po.', ...extra });
  check(label, d.body?.auto === false && outbound() === 0,
    `auto=${d.body?.auto}, out=${outbound()}`);
  check('…and the draft is filed for a person exactly as before',
    num(`SELECT count(*) FROM approvals WHERE status='PENDING'`) === 1,
    d.body?.why ?? '');
  return d;
};

section('Every hold in screenReply(), one at a time');
{
  await held('a desk that says needs_human is held',
    { extra: { needs_human: true } });
  await held('a desk that says confident: false is held',
    { extra: { confident: false } });
  await held('a workflow that reports NEITHER is held — no verdict is not a yes',
    { extra: { confident: undefined, needs_human: undefined } });
  await held('a buyer who says "refund" gets a person',
    { message: 'I want a refund po, ang pangit ng item' });
  await held('a buyer who asks if they are talking to a bot gets a person',
    { message: 'Are you a bot po?' });
  await held('…and the Tagalog words count too',
    { message: 'Reklamo po ako, palitan niyo ito' });
  await held('a draft that promises something is held',
    { draftText: 'Opo, I guarantee delivery tomorrow po.' });
  await held('…a discount promise too',
    { draftText: 'Sige po, 20% discount for you po.' });
}

section('A word matches whole, so "bot" does not fire on "bother"');
{
  sql(`DELETE FROM approvals; DELETE FROM messages WHERE direction='OUT';`);
  const r = await inbound('Sorry to bother you po, magkano?');
  const c = r.body?.conversation?.id ?? sql(`SELECT id FROM conversations
     ORDER BY created_at DESC LIMIT 1`);
  const d = await draft(c, { draft: 'Walang anuman po, PHP 1,200.' });
  check('"bother" does not trip the "bot" rule', d.body?.auto === true,
    JSON.stringify(d.body));
}

section('An owner can add their own escalate words');
{
  const set = await setRule('shopee_chat',
    { auto_reply: true, escalate_words: [...defaultWords, 'kuryente', 'sunog'] });
  check('the owner sets them', set.status < 300, String(set.status));
  await held('…and a buyer using one gets a person',
    { message: 'May amoy sunog po yung breaker' });
  // Put the shipped list back, or every later test runs against a changed rule.
  await setRule('shopee_chat', { auto_reply: true, escalate_words: defaultWords });
}

section('max_in_a_row counts the unread run, and a person resets it');
{
  sql(`DELETE FROM approvals; DELETE FROM messages;`);
  await setRule('shopee_chat', { auto_reply: true, max_in_a_row: 2 });

  const r = await inbound('Tanong 1 po');
  const c = r.body?.conversation?.id ?? sql(`SELECT id FROM conversations
     ORDER BY created_at DESC LIMIT 1`);
  const d1 = await draft(c, { draft: 'Sagot 1 po.' });
  check('the first answer goes', d1.body?.auto === true, JSON.stringify(d1.body?.why));
  const d2 = await draft(c, { draft: 'Sagot 2 po.' });
  check('the second goes', d2.body?.auto === true, JSON.stringify(d2.body?.why));
  const d3 = await draft(c, { draft: 'Sagot 3 po.' });
  check('the third is held, because two unread answers are already behind it',
    d3.body?.auto === false, JSON.stringify(d3.body?.why));
  check('…and it waits in the queue',
    num(`SELECT count(*) FROM approvals WHERE status='PENDING'`) === 1);

  // A reply a person approved resets the run.
  const pending = sql(`SELECT id FROM approvals WHERE status='PENDING' LIMIT 1`);
  await owner.post(`/api/approvals/${pending}/approve`);
  const d4 = await draft(c, { draft: 'Sagot 4 po.' });
  check('after a person approves one, the desk may answer again',
    d4.body?.auto === true, JSON.stringify(d4.body?.why));
}

section('An outbound message says who let it out, and whether it left');
{
  // The run above left four outbound lines: three the desk sent by itself and
  // one a person approved. The column must tell them apart, because that run
  // is exactly what max_in_a_row counts back over.
  const auto = num(`SELECT count(*) FROM messages
     WHERE direction='OUT' AND sent_automatically`);
  const byPerson = num(`SELECT count(*) FROM messages
     WHERE direction='OUT' AND NOT sent_automatically`);
  check('the automatic ones are marked so', auto === 3, `${auto} automatic`);
  check('…and the one a person approved is not', byPerson === 1, `${byPerson} by a person`);

  // These test credentials are deliberately not decryptable, so the platform
  // call fails — and a send that did not happen must not read as sent.
  check('a send that failed is recorded unsent rather than sent',
    num(`SELECT count(*) FROM messages WHERE direction='OUT' AND sent_at IS NOT NULL`) === 0,
    'sent_at is NULL on all four');
}

section('A paused desk is the stop button, and it wins over the switch');
{
  sql(`DELETE FROM approvals;`);
  const sentBefore = outbound();
  await owner.post(`/api/agents/${crm}/kill`);
  const r = await inbound('Tanong habang paused');
  const c = r.body?.conversation?.id ?? sql(`SELECT id FROM conversations
     ORDER BY created_at DESC LIMIT 1`);
  const d = await draft(c);
  check('drafting is refused with 423', d.status === 423, String(d.status));
  check('…nothing was sent', outbound() === sentBefore,
    `${sentBefore} before, ${outbound()} after`);
  check('…and nothing was filed for later either',
    num(`SELECT count(*) FROM approvals`) === 0);
  await owner.post(`/api/agents/${crm}/kill`, { resume: true });
}

section('A suspended floor wins too');
{
  const operator = await signIn('boss@virtualoffice.ph');
  await operator.patch(`/api/platform/businesses/${elec}`, { is_active: false });
  const r = await internal.post(`/api/internal/conversations/${
    sql(`SELECT id FROM conversations LIMIT 1`)}/draft`,
    { agent_id: crm, draft: 'Hello', confident: true });
  check('drafting on a suspended floor is 423', r.status === 423, String(r.status));
  await operator.patch(`/api/platform/businesses/${elec}`, { is_active: true });
}

done('workflow');
