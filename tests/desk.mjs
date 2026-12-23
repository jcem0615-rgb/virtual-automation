// A desk drafting with no n8n, in the backend's own process.
//
// What keeps this from being a second system is that it owns none of the
// steps: it calls the same `claimDesk`, `fileDraft` and `releaseDesk` the
// internal routes call. So the tests here are mostly about that — one way to
// reach WORKING, one way a PENDING row appears, one gate — plus the debt the
// runner owes: **every exit releases the desk**, because one left WORKING on
// a job nobody is coming back for is worse than no automation at all.
import { check, section, done, signIn, sql, num, bizId, deskId,
         resetData } from './lib.mjs';
import { start, stop, reset, behaviour, calls } from './mocks.mjs';

await start();
resetData();
const elec = bizId('BIZ_ELEC');
const owner = await signIn('rhea@elecfix.ph');
const reviewer = await signIn('review@elecfix.ph');
const sales = deskId('BIZ_ELEC', 'Sales');
const status = () => sql(`SELECT status FROM agents WHERE id='${sales}'`);

section('A desk drafts, and it is the same desk');
{
  reset();
  const r = await owner.post(`/api/agents/${sales}/ask`,
    { brief: 'Quote a 20A breaker for a walk-in customer.' });
  check('the desk takes the job', r.status < 300,
    `${r.status} ${r.body?.error ?? ''}`);
  check('…it asked the model',
    calls.some((c) => c.path.endsWith('/chat/completions')),
    calls.map((c) => c.path).join(', '));
  check('…and filed a PENDING draft, like any other desk',
    num(`SELECT count(*) FROM approvals WHERE agent_id='${sales}'
          AND status='PENDING'`) === 1);
  check('…with what the model actually wrote',
    sql(`SELECT payload_json->>'draft' FROM approvals
          WHERE agent_id='${sales}' LIMIT 1`).includes('meron po'),
    sql(`SELECT payload_json->>'draft' FROM approvals
          WHERE agent_id='${sales}' LIMIT 1`).slice(0, 50));
  check('…nothing was sent', num(`SELECT count(*) FROM messages`) === 0);
  check('…and the desk is waiting on a person, not left WORKING',
    status() === 'AWAITING_APPROVAL', status());
}

section('Every exit releases the desk');
{
  // A model that returns nothing.
  sql(`DELETE FROM approvals;`);
  sql(`UPDATE agents SET status='IDLE' WHERE id='${sales}'`);
  reset();
  behaviour.modelEmpty = true;
  const empty = await owner.post(`/api/agents/${sales}/ask`, { brief: 'Say nothing.' });
  check('an empty completion is an error, not a blank card in the queue',
    empty.status >= 400, String(empty.status));
  check('…nothing was filed', num(`SELECT count(*) FROM approvals`) === 0);
  check('…and the desk was let go rather than stranded on WORKING',
    status() !== 'WORKING', status());
  behaviour.modelEmpty = false;

  // A model that falls over.
  sql(`UPDATE agents SET status='IDLE' WHERE id='${sales}'`);
  reset();
  behaviour.modelFail = true;
  const failed = await owner.post(`/api/agents/${sales}/ask`, { brief: 'Fall over.' });
  check('a model that fails is reported', failed.status >= 400, String(failed.status));
  check('…and the desk is free again', status() !== 'WORKING', status());
  behaviour.modelFail = false;
}

section('The same gates apply, because it is the same claimDesk');
{
  sql(`UPDATE agents SET status='IDLE' WHERE id='${sales}'`);
  await owner.post(`/api/agents/${sales}/kill`);
  const paused = await owner.post(`/api/agents/${sales}/ask`, { brief: 'Anything.' });
  check('a paused desk refuses with 423', paused.status === 423, String(paused.status));
  check('…and is still paused', status() === 'PAUSED', status());
  await owner.post(`/api/agents/${sales}/kill`, { resume: true });

  // A suspended floor leaves `businessIds` altogether, so `assertInScope`
  // turns the desk into a 404 before the runner is ever reached — the floor
  // is shut to the in-process path as firmly as to n8n, just one step
  // earlier and without confirming the business exists.
  const operator = await signIn('boss@virtualoffice.ph');
  await operator.patch(`/api/platform/businesses/${elec}`, { is_active: false });
  const shut = await owner.post(`/api/agents/${sales}/ask`, { brief: 'Anything.' });
  check('a suspended floor is shut to the in-process runner too, as a 404 — '
      + '"there is no n8n here" is not a way round it',
    shut.status === 404, String(shut.status));
  check('…and nothing was drafted',
    num(`SELECT count(*) FROM approvals WHERE agent_id='${sales}'
          AND created_at > now() - interval '3 seconds'`) === 0);
  await operator.patch(`/api/platform/businesses/${elec}`, { is_active: true });
  sql(`UPDATE agents SET status='IDLE' WHERE id='${sales}'`);
}

section('A desk on another floor, and one taken off, are both 404');
{
  const theirs = deskId('BIZ_ITSOL', 'Sales');
  check('another floor\u2019s desk is 404',
    (await owner.post(`/api/agents/${theirs}/ask`, { brief: 'x' })).status === 404);

  const marketing = deskId('BIZ_ELEC', 'Marketing');
  sql(`UPDATE agents SET removed_at = now() WHERE id='${marketing}'`);
  check('a desk taken off the floor is 404',
    (await owner.post(`/api/agents/${marketing}/ask`, { brief: 'x' })).status === 404);
  sql(`UPDATE agents SET removed_at = NULL WHERE id='${marketing}'`);
}

section('What it drafts still goes through the one gate');
{
  sql(`DELETE FROM approvals;`);
  sql(`UPDATE agents SET status='IDLE' WHERE id='${sales}'`);
  reset();
  await owner.post(`/api/agents/${sales}/ask`, { brief: 'Quote a breaker.' });
  const id = sql(`SELECT id FROM approvals WHERE status='PENDING' LIMIT 1`);
  check('a reviewer can approve what the in-process desk wrote',
    (await reviewer.post(`/api/approvals/${id}/approve`)).status === 200);
  check('…and it is the same row, resolved the same way',
    sql(`SELECT status FROM approvals WHERE id='${id}'`) === 'APPROVED');
  check('…named by the person, not by the runner',
    sql(`SELECT resolved_by FROM approvals WHERE id='${id}'`) === 'review@elecfix.ph',
    sql(`SELECT resolved_by FROM approvals WHERE id='${id}'`));
}

section('A brief is required, and bounded');
{
  sql(`UPDATE agents SET status='IDLE' WHERE id='${sales}'`);
  check('an empty brief is refused',
    (await owner.post(`/api/agents/${sales}/ask`, { brief: '  ' })).status === 400);
  check('…and a huge one is too',
    (await owner.post(`/api/agents/${sales}/ask`,
      { brief: 'x'.repeat(5000) })).status === 400);
  check('…and neither left the desk WORKING', status() !== 'WORKING', status());
}

stop();
done('desk');
