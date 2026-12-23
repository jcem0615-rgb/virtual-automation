// The gate.
//
// "Nothing reaches a customer unread" is the promise this application makes,
// and the gate is where it is kept: an approval row moving PENDING →
// APPROVED, once, under a guarded UPDATE. Everything else here — the desks,
// the senders, the workflows — is plumbing around that one transition.
//
// So these are the tests that would matter most if they were the only ones
// left: a draft reaches nobody until somebody says so, two reviewers cannot
// both win, and a paused desk stops the lot.
import { check, section, done, signIn, anon, internal, sql, num,
         bizId, deskId, resetData } from './lib.mjs';

resetData();
const elec = bizId('BIZ_ELEC');
const owner = await signIn('rhea@elecfix.ph');
const reviewer = await signIn('review@elecfix.ph');
const sales = deskId('BIZ_ELEC', 'Sales');

const fileDraft = (agentId = sales, payload = {}) => internal.post('/api/internal/approvals', {
  business_id: elec,
  agent_id: agentId,
  payload: {
    type: 'sales_reply', title: 'Quote for a breaker',
    draft: 'Opo, PHP 1,200 po.', channel: 'email', recipient: 'buyer@example.ph',
    source: { lead_id: 'L1' }, ...payload,
  },
});

section('Nothing is dispatched without the row moving');
{
  const filed = await fileDraft();
  check('a desk files a draft', filed.status < 300, String(filed.status));
  const id = filed.body?.approval?.id ?? filed.body?.id;
  check('…which is PENDING', sql(`SELECT status FROM approvals WHERE id='${id}'`) === 'PENDING');
  check('…and the desk is AWAITING_APPROVAL',
    sql(`SELECT status FROM agents WHERE id='${sales}'`) === 'AWAITING_APPROVAL');
  check('…and nothing has been sent',
    num(`SELECT count(*) FROM messages`) === 0);

  const ok = await owner.post(`/api/approvals/${id}/approve`);
  check('the owner approves', ok.status === 200, String(ok.status));
  check('…and the row is APPROVED',
    sql(`SELECT status FROM approvals WHERE id='${id}'`) === 'APPROVED');
  check('…naming who did it',
    sql(`SELECT resolved_by FROM approvals WHERE id='${id}'`) === 'rhea@elecfix.ph');
  check('…and the log records it',
    num(`SELECT count(*) FROM action_logs WHERE action='APPROVE_TASK'`) === 1);
}

section('Two reviewers cannot both win');
{
  const filed = await fileDraft();
  const id = filed.body?.approval?.id ?? filed.body?.id;
  // Both clicks leave at the same moment; the guarded UPDATE decides.
  const [a, b] = await Promise.all([
    owner.post(`/api/approvals/${id}/approve`),
    reviewer.post(`/api/approvals/${id}/approve`),
  ]);
  const wins = [a, b].filter((r) => r.status === 200).length;
  check('exactly one click wins', wins === 1, `${a.status} and ${b.status}`);
  check('…and the loser is told, not silently ignored',
    [a, b].some((r) => r.status >= 400 && /already|pending|not/i.test(r.body?.error ?? '')),
    [a.body?.error, b.body?.error].filter(Boolean).join(' | '));
  check('…and only one APPROVE_TASK is in the log',
    num(`SELECT count(*) FROM action_logs WHERE action='APPROVE_TASK'`) === 2);

  // The same row cannot then be rejected: it is no longer PENDING.
  const late = await owner.post(`/api/approvals/${id}/reject`, { feedback: 'too late' });
  check('a resolved row cannot be turned down afterwards', late.status >= 400,
    String(late.status));
}

section('Rejecting sends it back, and settles the desk');
{
  const filed = await fileDraft();
  const id = filed.body?.approval?.id ?? filed.body?.id;
  const no = await owner.post(`/api/approvals/${id}/reject`,
    { feedback: 'Too expensive, quote 1,000.', remember: false });
  check('a reviewer turns it down', no.status === 200, String(no.status));
  check('…the row is REJECTED',
    sql(`SELECT status FROM approvals WHERE id='${id}'`) === 'REJECTED');
  check('…the reason is kept on the row',
    sql(`SELECT feedback FROM approvals WHERE id='${id}'`).includes('1,000'));
  check('…and the desk is not left WORKING',
    sql(`SELECT status FROM agents WHERE id='${sales}'`) !== 'WORKING',
    sql(`SELECT status FROM agents WHERE id='${sales}'`));
}

section('A reviewer may approve, but not pause');
{
  const filed = await fileDraft();
  const id = filed.body?.approval?.id ?? filed.body?.id;
  const ok = await reviewer.post(`/api/approvals/${id}/approve`);
  check('a reviewer can approve', ok.status === 200, String(ok.status));

  const pause = await reviewer.post(`/api/agents/${sales}/kill`);
  check('a reviewer cannot pause a desk', pause.status === 403, String(pause.status));
  check('…and the desk is still not paused',
    sql(`SELECT status FROM agents WHERE id='${sales}'`) !== 'PAUSED');
}

section('PAUSED always wins');
{
  const paused = await owner.post(`/api/agents/${sales}/kill`);
  check('an owner pauses the desk', paused.status === 200, String(paused.status));
  check('…and it is PAUSED',
    sql(`SELECT status FROM agents WHERE id='${sales}'`) === 'PAUSED');

  const checkout = await internal.post('/api/internal/agents/checkout',
    { business_id: elec, department: 'Sales' });
  check('checkout on a paused desk is 423, which aborts the n8n run',
    checkout.status === 423, String(checkout.status));

  // Filing is refused outright rather than queued, so there is no draft
  // sitting behind a paused desk waiting to surprise somebody.
  const filed = await fileDraft();
  check('filing a draft against a paused desk is refused', filed.status === 423,
    String(filed.status));
  check('…nothing was written for later',
    num(`SELECT count(*) FROM approvals WHERE status='PENDING'`) === 0);
  check('…and it is still PAUSED',
    sql(`SELECT status FROM agents WHERE id='${sales}'`) === 'PAUSED');

  // Approving work filed BEFORE the pause must not wake the desk either —
  // that is the side effect `settleAgent()` exists to refuse.
  await owner.post(`/api/agents/${sales}/kill`, { resume: true });
  const earlier = await fileDraft();
  const id = earlier.body?.approval?.id ?? earlier.body?.id;
  await owner.post(`/api/agents/${sales}/kill`);
  check('a desk paused while holding a draft is PAUSED',
    sql(`SELECT status FROM agents WHERE id='${sales}'`) === 'PAUSED');
  await owner.post(`/api/approvals/${id}/approve`);
  check('…and approving that draft does not move it off PAUSED',
    sql(`SELECT status FROM agents WHERE id='${sales}'`) === 'PAUSED',
    sql(`SELECT status FROM agents WHERE id='${sales}'`));

  const resumed = await owner.post(`/api/agents/${sales}/kill`, { resume: true });
  check('the owner resumes it', resumed.status === 200);
  check('…and it is back to a working state',
    sql(`SELECT status FROM agents WHERE id='${sales}'`) !== 'PAUSED',
    sql(`SELECT status FROM agents WHERE id='${sales}'`));
}

section('The internal door needs its token');
{
  const noToken = await anon('/api/internal/approvals', {
    method: 'POST', body: JSON.stringify({ business_id: elec, agent_id: sales }),
  });
  check('/api/internal/* without the token is refused',
    noToken.status === 401 || noToken.status === 403, String(noToken.status));

  const wrong = await fetch(`${process.env.API ?? 'http://127.0.0.1:4100'}/api/internal/approvals`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-internal-token': 'wrong' },
    body: JSON.stringify({ business_id: elec, agent_id: sales }),
  });
  check('…and a wrong token is too', wrong.status === 401 || wrong.status === 403,
    String(wrong.status));

  // A browser session is NOT a way in to the internal routes.
  const asOwner = await owner.post('/api/internal/approvals',
    { business_id: elec, agent_id: sales });
  check('a signed-in session cannot use the internal door either',
    asOwner.status === 401 || asOwner.status === 403, String(asOwner.status));
}

section('Everything under /api needs a session');
{
  check('the queue does', (await anon('/api/state')).status === 401);
  check('the agents do', (await anon('/api/agents')).status === 401);
  check('health does not, or nothing could watch it',
    (await anon('/api/health')).status === 200);
}

done('gate');
