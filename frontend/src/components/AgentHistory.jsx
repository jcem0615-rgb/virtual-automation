// What a desk has actually done.
//
// The floor shows what each desk is doing now — sitting, working, waiting on
// somebody. This is the other half: what it has produced, what people decided
// about it, and who it was for. On a floor where eleven desks draft work that
// a person signs off, "is this desk any good" is a fair question, and until
// now the only way to answer it was to scroll the whole office's log.
//
// Two sources, because neither alone is the story. The drafts are the work;
// the events are everything else that happened to the desk — paused, resumed,
// released, taken off the floor. The tally above them is counted over
// everything in the database, not over the page below, so a busy desk's
// figures are its real figures rather than its most recent few.
//
// Loaded only when somebody opens it: most times a desk is clicked it is to
// approve what is in front of them, and a second request for history nobody
// asked to see is a request wasted on every click.
import { useEffect, useState } from 'react';
import { api, Unauthorized } from './../api.js';

const when = (value) => (value
  ? new Date(value).toLocaleString('en-PH', {
    timeZone: 'Asia/Manila', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit',
  })
  : null);

const STATUS_STYLE = {
  PENDING: 'border-amber-900 bg-amber-950 text-amber-300',
  APPROVED: 'border-emerald-900 bg-emerald-950 text-emerald-300',
  REJECTED: 'border-red-900 bg-red-950 text-red-300',
};

export default function AgentHistory({ agentId, agentName, onSignedOut }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState(null);
  const [people, setPeople] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => { setOpen(false); setData(null); setPeople(null); }, [agentId]);

  useEffect(() => {
    if (!open || data) return;
    let alive = true;
    Promise.all([api.agentHistory(agentId), api.agentCustomers(agentId)])
      .then(([history, customers]) => {
        if (!alive) return;
        setData(history);
        setPeople(customers);
      })
      .catch((err) => {
        if (err instanceof Unauthorized) return onSignedOut?.();
        if (alive) setError(err.message);
      });
    return () => { alive = false; };
  }, [open, data, agentId, onSignedOut]);

  const first = (agentName ?? 'this desk').split(' ')[0];
  const tally = data?.tally;

  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="font-mono text-xs uppercase tracking-wide text-slate-500 hover:text-slate-300"
      >
        {open ? '▾' : '▸'} {first}&rsquo;s record
      </button>

      {open && (
        <div className="mt-2 space-y-3">
          {error && <p className="text-xs text-red-300">{error}</p>}
          {!data && !error && <p className="text-xs text-slate-500">Reading…</p>}

          {tally && (
            <>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs sm:grid-cols-4">
                {[
                  ['Filed', tally.filed, 'text-slate-200'],
                  ['Approved', tally.approved, 'text-emerald-300'],
                  ['Sent back', tally.rejected, tally.rejected ? 'text-red-300' : 'text-slate-300'],
                  ['Waiting', tally.waiting, tally.waiting ? 'text-amber-300' : 'text-slate-300'],
                ].map(([label, value, tone]) => (
                  <div key={label}>
                    <dt className="text-slate-500">{label}</dt>
                    <dd className={`tabular-nums ${tone}`}>{value}</dd>
                  </div>
                ))}
              </dl>
              {tally.sent_by_itself > 0 && (
                /* Worth its own line rather than a column: these are the ones
                   that reached a buyer with nobody reading them first. */
                <p className="text-[11px] text-amber-300/90">
                  {tally.sent_by_itself} went out without anybody reading it first,
                  under the floor&rsquo;s auto-reply rule.
                </p>
              )}
              {tally.filed === 0 && (
                <p className="text-xs text-slate-500">
                  {first} has not been asked to draft anything yet.
                </p>
              )}
            </>
          )}

          {people && (people.assigned.length > 0 || people.worked.length > 0) && (
            <div className="space-y-2">
              {/* Two lists, kept apart on purpose: who this desk was given,
                  and who it has actually worked for. A desk can have plenty
                  of one and none of the other, and merging them would make
                  "its customers" mean neither. */}
              {people.assigned.length > 0 && (
                <div>
                  <p className="text-xs text-slate-400">
                    Looks after {people.assigned.length}
                  </p>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {people.assigned.map((c) => (
                      <span key={c.id} className="rounded-full border border-emerald-900 bg-emerald-950 px-2 py-0.5 text-[11px] text-emerald-300">
                        {c.name}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {people.worked.length > 0 && (
                <div>
                  <p className="text-xs text-slate-400">Has drafted for</p>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {people.worked.map((c) => (
                      <span key={c.id} className="rounded-full border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-300">
                        {c.name} · {c.drafts}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {data?.drafts?.length > 0 && (
            <div>
              <p className="text-xs text-slate-400">What it has written</p>
              <ul className="mt-1.5 max-h-64 space-y-1.5 overflow-y-auto pr-1">
                {data.drafts.map((d) => (
                  <li key={d.id} className="rounded-lg border border-slate-800 bg-slate-950 p-2">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="min-w-0 truncate text-xs text-slate-200">
                        {d.title ?? d.kind}
                      </span>
                      <span className={`shrink-0 rounded-full border px-1.5 text-[10px] ${
                        STATUS_STYLE[d.status] ?? 'border-slate-700 text-slate-400'
                      }`}>
                        {d.status === 'REJECTED' ? 'sent back' : d.status.toLowerCase()}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[10px] text-slate-500">
                      {when(d.created_at)}
                      {d.customer_name && ` · for ${d.customer_name}`}
                      {d.resolved_by && ` · ${d.resolved_by === 'auto'
                        ? 'sent by the desk itself' : `by ${d.resolved_by}`}`}
                    </p>
                    {/* The reason a draft was turned down is the most useful
                        line here: it is what the desk was taught. */}
                    {d.feedback && (
                      <p className="mt-1 text-[11px] text-red-300/90">“{d.feedback}”</p>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {data?.events?.length > 0 && (
            <div>
              <p className="text-xs text-slate-400">What happened to it</p>
              <ul className="mt-1.5 max-h-40 space-y-1 overflow-y-auto pr-1">
                {data.events.map((e) => (
                  <li key={e.id} className="flex flex-wrap items-baseline gap-2 text-[11px]">
                    <span className="font-mono text-slate-400">{e.action}</span>
                    <span className="text-slate-500">{e.actor}</span>
                    <span className="text-slate-600">{when(e.created_at)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
