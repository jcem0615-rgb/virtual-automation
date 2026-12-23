// Who may do what, and who may see what.
//
// Two separate promises and they fail differently. **Roles** decide what a
// person on a floor may do — a reviewer approves but does not pause. **Scope**
// decides which floors exist for them at all, and the interesting part is that
// a floor they are not on answers **404 rather than 403**: 403 would confirm
// the business exists, which turns every route into a way of enumerating the
// platform's tenants.
import { check, section, done, signIn, sql, num, bizId, deskId,
         resetData } from './lib.mjs';

resetData();
const elec = bizId('BIZ_ELEC');
const itsol = bizId('BIZ_ITSOL');
const owner = await signIn('rhea@elecfix.ph');
const reviewer = await signIn('review@elecfix.ph');
const stranger = await signIn('jonas@itsol.ph');   // owner of the OTHER floor
const sales = deskId('BIZ_ELEC', 'Sales');
const theirSales = deskId('BIZ_ITSOL', 'Sales');

section('A reviewer does the reviewing and nothing else');
{
  check('a reviewer reads the floor',
    (await reviewer('/api/state')).status === 200);
  check('…cannot pause a desk',
    (await reviewer.post(`/api/agents/${sales}/kill`)).status === 403);
  check('…cannot take a desk off the floor',
    (await reviewer.del(`/api/agents/${sales}`)).status === 403);
  check('…cannot toggle a skill',
    (await reviewer.patch(`/api/agents/${sales}/skills/messenger_replies`,
      { enabled: false })).status === 403);
  check('…cannot read what the office pays',
    (await reviewer('/api/subscription?business_id=' + elec)).status === 403);
  check('…and cannot close the office',
    (await reviewer.post(`/api/businesses/${elec}/close`,
      { reason: 'closed', confirm: 'Elecfix Electrical Services' })).status === 403);
}

section('An owner may do those');
{
  check('an owner pauses', (await owner.post(`/api/agents/${sales}/kill`)).status === 200);
  await owner.post(`/api/agents/${sales}/kill`, { resume: true });
  const skill = await owner.patch(`/api/agents/${sales}/skills/lead_qualification`,
    { enabled: false });
  check('an owner toggles a skill', skill.status === 200,
    `${skill.status} ${skill.body?.error ?? ''}`);
  await owner.patch(`/api/agents/${sales}/skills/lead_qualification`, { enabled: true });
  check('an owner reads the subscription',
    (await owner('/api/subscription?business_id=' + elec)).status === 200);
}

section('Another floor is 404, not 403 — it must not confirm what exists');
{
  const probes = [
    ['the desk',          `/api/agents/${theirSales}/history`],
    ['its customers',     `/api/agents/${theirSales}/customers`],
    ['the subscription',  `/api/subscription?business_id=${itsol}`],
  ];
  for (const [what, path] of probes) {
    const r = await owner(path);
    check(`${what} answers 404`, r.status === 404, String(r.status));
  }

  // And a made-up uuid answers the same as a real one somebody else owns,
  // which is the whole point — the two must be indistinguishable.
  const ghost = sql('SELECT gen_random_uuid()');
  const real = await owner(`/api/subscription?business_id=${itsol}`);
  const fake = await owner(`/api/subscription?business_id=${ghost}`);
  check('a real floor you cannot see looks exactly like one that does not exist',
    real.status === fake.status, `${real.status} vs ${fake.status}`);
}

section('A write cannot reach another tenant\u2019s row');
{
  const pause = await owner.post(`/api/agents/${theirSales}/kill`);
  check('pausing another floor\u2019s desk is refused', pause.status >= 400,
    String(pause.status));
  check('…and that desk was not touched',
    sql(`SELECT status FROM agents WHERE id='${theirSales}'`) !== 'PAUSED',
    sql(`SELECT status FROM agents WHERE id='${theirSales}'`));

  const remove = await owner.del(`/api/agents/${theirSales}`);
  check('removing it is refused', remove.status >= 400, String(remove.status));
  check('…and it is still on their floor',
    sql(`SELECT removed_at IS NULL FROM agents WHERE id='${theirSales}'`) === 't');
}

section('Reads are scoped, not filtered on the way out');
{
  const mine = await owner('/api/state');
  const ids = (mine.body?.agents ?? []).map((a) => a.business_id);
  check('the floor\u2019s state carries only this floor\u2019s desks',
    ids.length > 0 && ids.every((id) => id === elec),
    `${ids.length} desks, ${new Set(ids).size} business(es)`);

  const theirs = await stranger('/api/state');
  const theirIds = (theirs.body?.agents ?? []).map((a) => a.business_id);
  check('the other owner sees only theirs',
    theirIds.length > 0 && theirIds.every((id) => id === itsol));
  check('…and the two sets do not overlap',
    !theirIds.some((id) => ids.includes(id)));
}

section('A desk taken off the floor is not deleted');
{
  const marketing = deskId('BIZ_ELEC', 'Marketing');
  const before = num(`SELECT count(*) FROM agents WHERE business_id='${elec}'`);
  const gone = await owner.del(`/api/agents/${marketing}`);
  check('an owner takes a desk off', gone.status === 200,
    `${gone.status} ${gone.body?.error ?? ''}`);
  check('…the row is still there',
    num(`SELECT count(*) FROM agents WHERE business_id='${elec}'`) === before);
  check('…marked removed rather than dropped',
    sql(`SELECT removed_at IS NOT NULL FROM agents WHERE id='${marketing}'`) === 't');
  check('…and it is not in the floor\u2019s agents any more',
    !((await owner('/api/agents')).body?.agents ?? []).some((a) => a.id === marketing));

  const back = await owner.post('/api/agents',
    { business_id: elec, department: 'Marketing' });
  check('putting it back works', back.status < 300,
    `${back.status} ${back.body?.error ?? ''}`);
  check('…and it is the same row, not a new one',
    sql(`SELECT removed_at IS NULL FROM agents WHERE id='${marketing}'`) === 't',
    `same id: ${num(`SELECT count(*) FROM agents WHERE id='${marketing}'`) === 1}`);
  check('…with its skills still on it',
    num(`SELECT count(*) FROM agent_skills WHERE agent_id='${marketing}'`) > 0);
}

section('A desk mid-job is not taken off');
{
  const crm = deskId('BIZ_ELEC', 'CRM');
  sql(`UPDATE agents SET status='WORKING' WHERE id='${crm}'`);
  const busy = await owner.del(`/api/agents/${crm}`);
  check('a desk that is WORKING is refused', busy.status >= 400, String(busy.status));
  check('…with a reason that says why',
    /work|busy|job|draft|pending/i.test(busy.body?.error ?? ''), busy.body?.error ?? '');
  sql(`UPDATE agents SET status='IDLE' WHERE id='${crm}'`);
}

done('owner');
