// What a desk remembers between jobs.
//
// Memory is safe to have for exactly one reason: it is read into a prompt and
// never sent. So the tests that matter are the two things holding it up —
// that it is **bounded**, so a prompt cannot grow until the model stops
// reading the end of it, and that it is **gated like working**, so a desk
// that may not work may not learn either.
//
// Plus the upsert, which is what keeps the cap spent on distinct things.
import { check, section, done, signIn, internal, sql, num,
         bizId, deskId, resetData } from './lib.mjs';

resetData();
const elec = bizId('BIZ_ELEC');
const owner = await signIn('rhea@elecfix.ph');
const reviewer = await signIn('review@elecfix.ph');
const sales = deskId('BIZ_ELEC', 'Sales');
const crm = deskId('BIZ_ELEC', 'CRM');

const teach = (agentId, body) =>
  internal.post(`/api/internal/agents/${agentId}/memory`, body);

section('A desk is taught, and remembers');
{
  const r = await teach(sales, { kind: 'fact', subject: 'Delivery',
    body: 'We deliver within Metro Manila only.' });
  check('n8n teaches the desk', r.status < 300, `${r.status} ${r.body?.error ?? ''}`);
  check('…and the row is there', num(`SELECT count(*) FROM agent_memory
          WHERE agent_id='${sales}'`) === 1);
  check('…with its kind', sql(`SELECT kind FROM agent_memory
          WHERE agent_id='${sales}'`) === 'fact');

  const all = ['fact', 'preference', 'correction'];
  for (const kind of all) {
    const k = await teach(sales, { kind, subject: `S-${kind}`, body: 'x' });
    check(`a ${kind} is accepted`, k.status < 300, String(k.status));
  }
  const junk = await teach(sales, { kind: 'gossip', subject: 'S', body: 'x' });
  check('an unknown kind is refused', junk.status === 400, String(junk.status));
}

section('Writing is an upsert on the subject, so the newest telling wins');
{
  await teach(sales, { kind: 'fact', subject: 'Price', body: 'A breaker is 1200.' });
  await teach(sales, { kind: 'fact', subject: 'price', body: 'A breaker is 1400.' });
  check('the same subject in a different case is one row, not two',
    num(`SELECT count(*) FROM agent_memory WHERE agent_id='${sales}'
          AND lower(subject)='price'`) === 1);
  check('…and the newest telling is what is kept, which is what you want '
      + 'when a price changes',
    sql(`SELECT body FROM agent_memory WHERE agent_id='${sales}'
          AND lower(subject)='price'`).includes('1400'));
}

section('Checkout hands the desk its memory beside its skills');
{
  const out = await internal.post('/api/internal/agents/checkout',
    { business_id: elec, department: 'Sales' });
  check('checkout works', out.status < 300, String(out.status));
  check('…and carries the memory', Array.isArray(out.body?.memory)
    && out.body.memory.length > 0, `${(out.body?.memory ?? []).length} rows`);
  check('…and the skills', Array.isArray(out.body?.skills)
    && out.body.skills.length > 0, `${(out.body?.skills ?? []).length} skills`);
  check('…the desk is WORKING',
    sql(`SELECT status FROM agents WHERE id='${sales}'`) === 'WORKING');
  await internal.post(`/api/internal/agents/${sales}/release`);
}

section('It is bounded, and nothing is deleted to make room');
{
  sql(`DELETE FROM agent_memory WHERE agent_id='${crm}'`);
  const limit = 40;  // MEMORY_LIMIT in memory.js
  for (let i = 0; i < limit + 8; i += 1) {
    await teach(crm, { kind: 'fact', subject: `Thing ${i}`, body: `Fact ${i}` });
  }
  const stored = num(`SELECT count(*) FROM agent_memory WHERE agent_id='${crm}'`);
  check('every row is stored', stored === limit + 8, `${stored} rows`);

  const out = await internal.post('/api/internal/agents/checkout',
    { business_id: elec, department: 'CRM' });
  const handed = (out.body?.memory ?? []).length;
  check('…but checkout hands over at most the cap', handed <= limit,
    `${handed} handed of ${stored} stored, cap ${limit}`);
  check('…and the ones past the cap are still on the server, not thrown away',
    num(`SELECT count(*) FROM agent_memory WHERE agent_id='${crm}'`) === stored);
  await internal.post(`/api/internal/agents/${crm}/release`);
}

section('Pinned rows are read first');
{
  sql(`UPDATE agent_memory SET pinned = true WHERE agent_id='${crm}'
        AND subject = 'Thing 0'`);
  const out = await internal.post('/api/internal/agents/checkout',
    { business_id: elec, department: 'CRM' });
  const subjects = (out.body?.memory ?? []).map((m) => m.subject);
  check('a pinned row is in what the desk is handed, however old it is',
    subjects.includes('Thing 0'), subjects.slice(0, 4).join(', '));
  await internal.post(`/api/internal/agents/${crm}/release`);
}

section('Learning is gated exactly like working');
{
  await owner.post(`/api/agents/${sales}/kill`);
  const before = num(`SELECT count(*) FROM agent_memory WHERE agent_id='${sales}'`);
  const paused = await teach(sales, { kind: 'fact', subject: 'While paused',
    body: 'Should not be learnt.' });
  check('a paused desk may not learn', paused.status === 423, String(paused.status));
  check('…and nothing was written',
    num(`SELECT count(*) FROM agent_memory WHERE agent_id='${sales}'`) === before);
  await owner.post(`/api/agents/${sales}/kill`, { resume: true });

  const operator = await signIn('boss@virtualoffice.ph');
  await operator.patch(`/api/platform/businesses/${elec}`, { is_active: false });
  const suspended = await teach(sales, { kind: 'fact', subject: 'While suspended',
    body: 'Nor this.' });
  check('a suspended floor may not learn either', suspended.status === 423,
    String(suspended.status));
  check('…and nothing was written then either',
    num(`SELECT count(*) FROM agent_memory WHERE agent_id='${sales}'`) === before);
  await operator.patch(`/api/platform/businesses/${elec}`, { is_active: true });
}

section('Teaching from the dashboard, and forgetting as an owner');
{
  const taught = await owner.post('/api/memory', { business_id: elec,
    agent_id: sales, kind: 'preference',
    subject: 'Tone', body: 'Always use po and opo.' });
  check('a person on the floor can teach a desk', taught.status < 300,
    `${taught.status} ${taught.body?.error ?? ''}`);

  const row = sql(`SELECT id FROM agent_memory WHERE agent_id='${sales}'
                    AND subject='Tone'`);
  const byReviewer = await reviewer.del(`/api/memory/${row}`);
  check('a reviewer cannot forget one', byReviewer.status === 403,
    String(byReviewer.status));
  check('…and it is still there',
    num(`SELECT count(*) FROM agent_memory WHERE id='${row}'`) === 1);

  const byOwner = await owner.del(`/api/memory/${row}`);
  check('an owner can, because it changes every future draft', byOwner.status < 300,
    String(byOwner.status));
  check('…and it is gone', num(`SELECT count(*) FROM agent_memory WHERE id='${row}'`) === 0);
}

section('A no is worth more than one revision');
{
  sql(`DELETE FROM agent_memory WHERE agent_id='${sales}'`);
  const filed = await internal.post('/api/internal/approvals', {
    business_id: elec, agent_id: sales,
    payload: { type: 'sales_reply', title: 'A quote', draft: 'PHP 2,000 po.',
               channel: 'email', recipient: 'b@x.ph', source: {} },
  });
  const id = filed.body?.approval?.id ?? filed.body?.id;
  await owner.post(`/api/approvals/${id}/reject`,
    { feedback: 'We never quote above 1,500 for a breaker.' });
  check('the reason is written to the desk as a correction',
    num(`SELECT count(*) FROM agent_memory WHERE agent_id='${sales}'
          AND kind='correction'`) === 1,
    sql(`SELECT body FROM agent_memory WHERE agent_id='${sales}' LIMIT 1`));

  // …unless the reviewer says this one was a one-off.
  sql(`DELETE FROM agent_memory WHERE agent_id='${sales}'`);
  const second = await internal.post('/api/internal/approvals', {
    business_id: elec, agent_id: sales,
    payload: { type: 'sales_reply', title: 'Another', draft: 'x',
               channel: 'email', recipient: 'b@x.ph', source: {} },
  });
  const id2 = second.body?.approval?.id ?? second.body?.id;
  await owner.post(`/api/approvals/${id2}/reject`,
    { feedback: 'Wrong customer, my mistake.', remember: false });
  check('unticking "remember this" leaves the desk untaught',
    num(`SELECT count(*) FROM agent_memory WHERE agent_id='${sales}'`) === 0);
}

section('Memory is scoped to the floor it was learnt on');
{
  const theirSales = deskId('BIZ_ITSOL', 'Sales');
  await teach(theirSales, { kind: 'fact', subject: 'Theirs',
    body: 'Something about the other business.' });
  const mine = await owner(`/api/memory?business_id=${elec}`);
  const text = JSON.stringify(mine.body ?? {});
  check('the other floor\u2019s memory is not in this floor\u2019s panel',
    !text.includes('Something about the other business'),
    text.includes('Something about the other business') ? 'LEAKED' : 'clean');

  const theirRow = sql(`SELECT id FROM agent_memory WHERE agent_id='${theirSales}'`);
  check('…and it cannot be forgotten from here',
    (await owner.del(`/api/memory/${theirRow}`)).status === 404);
  sql(`DELETE FROM agent_memory WHERE agent_id='${theirSales}'`);
}

done('memory');
