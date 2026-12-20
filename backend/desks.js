// A desk doing a job, without n8n.
//
// The shape is lifted straight from workflow_sales_lead.json, because that
// workflow is the specification and this has to behave identically:
//
//   claim the desk  ->  build a prompt from its skills and its memory
//                   ->  ask the model
//                   ->  file the draft for a human
//                   ->  and on any failure, hand the desk back
//
// What it does NOT do is matter as much. It does not send anything. It files
// a PENDING row through the same `fileDraft()` the n8n route uses, so there
// is still exactly one gate and the promise behind it is unchanged. A desk
// that drafts in-process is the same desk; only the thing holding the pen
// moved inside.
//
// The last step is the one worth being strict about. A desk left WORKING on
// a job nobody is coming back for is worse than no automation at all — that
// is why the marketing workflow has a `Let The Desk Go` node — so every exit
// from here, including a model that timed out or wrote nothing, releases.

import { HttpError } from './db.js';
import { complete, modelConfigured, describeModel } from './model.js';

export { modelConfigured, describeModel };

/** What a desk is told it is, before it is told what to do. */
function systemPrompt(agent, skills, memory, business) {
  const lines = [
    `You are ${agent.name}, the ${agent.role_title ?? agent.department} `
      + `at ${business?.name ?? 'a Philippine business'}.`,
    'Write in warm, professional English. Prices are in Philippine pesos (PHP).',
    'Be concrete. Never invent a price, a date or a stock level you were not given.',
  ];

  if (skills?.length) {
    lines.push('', 'This desk is responsible for:');
    for (const s of skills) lines.push(`- ${s.name}: ${s.summary}`);
  }

  // Memory is what this desk has learnt on this floor — including the
  // corrections a reviewer wrote when they turned a draft down. Putting it
  // after the skills is deliberate: a correction should win over a general
  // description of the job.
  if (memory?.length) {
    lines.push('', 'What you have learnt working here, which overrides the general guidance above:');
    for (const m of memory) lines.push(`- (${m.kind}) ${m.subject}: ${m.body}`);
  }

  lines.push(
    '',
    'A human reviews everything you write before it reaches anyone, so write '
    + 'the finished thing rather than a note about it. Output only the text itself.',
  );
  return lines.join('\n');
}

/**
 * Run one job on one desk.
 *
 * `ctx` carries the server's own claimDesk / fileDraft / releaseDesk, so this
 * file never touches the database directly and cannot grow a second way to
 * move an agent or file an approval.
 *
 * `build(agent)` returns `{ task, user, payload }` — the line that goes in
 * the activity log, the prompt, and everything about the approval except the
 * draft, which is filled in here.
 */
export async function runDesk(ctx, { department, businessId = null, businessCode = null, build }) {
  const { claimDesk, fileDraft, releaseDesk, business } = ctx;

  if (!modelConfigured()) {
    throw new HttpError(503,
      'no model is configured, so no desk can draft anything: set MODEL_BASE_URL '
      + 'and MODEL_NAME (or point OLLAMA_URL at a local Ollama)');
  }

  const shaped = build({ department });
  const claim = await claimDesk({
    department, businessId, businessCode,
    message: shaped.task ?? 'Working',
    actor: 'desk',
  });

  if (claim.notFound) throw new HttpError(404, `this floor has no ${department} desk`);
  // The same refusal claimDesk() hands a workflow, in the same words: a floor
  // the operator suspended or its owner closed is shut to the in-process
  // runner too, or "there is no n8n here" would quietly become a way round it.
  if (claim.shut) throw new HttpError(423, claim.shut.error);
  if (claim.paused) throw new HttpError(423, `the ${department} desk is paused`);

  const { agent, skills, memory } = claim;

  // From here the desk is WORKING and every path has to put it back.
  try {
    const job = build(agent);
    const draft = await complete({
      system: systemPrompt(agent, skills, memory, business),
      user: job.user,
      maxTokens: job.maxTokens,
    });

    const filed = await fileDraft({
      agentId: agent.id,
      payload: { ...job.payload, draft },
      actor: 'desk',
    });
    if (!filed.approval) {
      // The desk was paused or the floor suspended between claiming and
      // filing. fileDraft already refused; release so it is not stranded.
      await releaseDesk(agent.id, 'the floor changed mid-job');
      throw new HttpError(423, 'the desk could not file: it was stopped mid-job');
    }
    return { agent, approval: filed.approval, draft };
  } catch (err) {
    // Whatever went wrong, the desk does not keep the job. A desk left
    // WORKING on something nobody is coming back for is the failure this
    // whole file exists to avoid.
    await releaseDesk(agent.id, 'nothing came of that job').catch(() => {});
    throw err instanceof HttpError
      ? err
      : new HttpError(502, `the desk could not finish: ${err.message}`);
  }
}
