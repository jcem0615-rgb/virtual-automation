// The people on the other end, one row each.
//
// The inbox lists threads, which is the right thing when you are working
// through what came in today. This is the other question a shop floor asks:
// who is this person, what have we already told them, and whose are they.
//
// It lives inside the Inbox tab rather than taking a tab of its own, because
// it is the same work seen from the other end — and because the phone already
// carries seven tabs and an eighth earns its place by being a different job,
// which this is not.
//
// The messages are shown as one run across every thread. A buyer who asks a
// price on Shopee and chases it on Messenger has had one conversation as far
// as they are concerned; reading it as two is how a floor answers a question
// it already answered.
import { useCallback, useEffect, useState } from 'react';
import { api, Unauthorized } from './../api.js';

const CHANNEL_LABEL = {
  shopee_chat: 'Shopee chat',
  lazada_chat: 'Lazada chat',
  tiktok_dm: 'TikTok DM',
  meta_dm: 'Messenger',
  instagram_dm: 'Instagram DM',
  email: 'Email',
};

const when = (value) => (value
  ? new Date(value).toLocaleString('en-PH', {
    timeZone: 'Asia/Manila', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit',
  })
  : null);

const money = (amount, currency) => `${currency ?? 'PHP'} ${Number(amount ?? 0)
  .toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default function CustomersView({ businessId, agents, isOwner, refreshKey, onSignedOut }) {
  const [list, setList] = useState([]);
  const [openId, setOpenId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [search, setSearch] = useState('');
  const [onlyUnassigned, setOnlyUnassigned] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    try {
      const result = await api.customers(businessId, {
        desk: onlyUnassigned ? 'none' : undefined,
        q: search.trim() || undefined,
      });
      setList(result.customers ?? []);
      setError(null);
    } catch (err) {
      if (err instanceof Unauthorized) return onSignedOut();
      setError(err.message);
    }
  }, [businessId, onlyUnassigned, search, onSignedOut]);

  useEffect(() => { load(); }, [load, refreshKey]);

  const open = async (id) => {
    setOpenId(id);
    setDetail(null);
    try {
      setDetail(await api.customer(id));
    } catch (err) {
      if (err instanceof Unauthorized) return onSignedOut();
      setError(err.message);
    }
  };

  const setDesk = async (agentId) => {
    setBusy(true);
    setError(null);
    try {
      const result = agentId
        ? await api.assignCustomer(openId, agentId)
        : await api.unassignCustomer(openId);
      setDetail((d) => (d ? { ...d, customer: result.customer } : d));
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  // Only desks that are actually on the floor can be given anybody; the
  // route refuses a removed one, and offering it here would be a promise the
  // server breaks.
  const desks = (agents ?? []).filter((a) => !a.removed_at);

  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 px-4 py-2.5">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Find a customer"
          className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-100 outline-none focus:border-sky-500"
        />
        <button
          type="button"
          onClick={() => setOnlyUnassigned((v) => !v)}
          className={`rounded-full border px-2.5 py-1 text-[11px] ${
            onlyUnassigned
              ? 'border-amber-700 bg-amber-950 text-amber-300'
              : 'border-slate-700 text-slate-400 hover:bg-slate-800'
          }`}
        >
          Nobody handling
        </button>
      </div>

      {error && <p className="px-4 py-2 text-sm text-red-300">{error}</p>}

      <div className="grid gap-0 lg:grid-cols-[minmax(0,260px)_minmax(0,1fr)]">
        <ul className="max-h-[32rem] divide-y divide-slate-800 overflow-y-auto border-b border-slate-800 lg:border-b-0 lg:border-r">
          {list.length === 0 && (
            <li className="px-4 py-6 text-sm text-slate-500">
              {search || onlyUnassigned
                ? 'Nobody matches that.'
                : 'No customers yet. One appears the first time a buyer writes.'}
            </li>
          )}
          {list.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                onClick={() => open(c.id)}
                className={`block w-full px-4 py-2.5 text-left hover:bg-slate-800/60 ${
                  openId === c.id ? 'bg-slate-800/80' : ''
                }`}
              >
                <span className="flex items-baseline justify-between gap-2">
                  <span className="truncate text-sm text-slate-100">{c.name}</span>
                  {c.unread > 0 && (
                    <span className="shrink-0 rounded-full bg-sky-950 px-1.5 text-[10px] text-sky-300">
                      {c.unread}
                    </span>
                  )}
                </span>
                <span className="mt-0.5 block truncate text-[11px] text-slate-500">
                  {c.threads} thread{c.threads === 1 ? '' : 's'} · {c.messages} message
                  {c.messages === 1 ? '' : 's'}
                  {c.account_label ? ` · ${c.account_label}` : ''}
                </span>
                <span className="mt-0.5 block truncate text-[11px]">
                  {c.desk_department
                    ? <span className="text-emerald-300/90">{c.desk_name} · {c.desk_department}</span>
                    : <span className="text-slate-600">nobody handling</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>

        <div className="min-w-0 px-4 py-3">
          {!openId && (
            <p className="text-sm text-slate-500">
              Pick somebody to see every thread they have, their messages in one
              run, and the orders that look like theirs.
            </p>
          )}
          {openId && !detail && <p className="text-sm text-slate-500">Reading…</p>}

          {detail && (
            <div className="space-y-4">
              <div>
                <h3 className="text-base font-semibold text-slate-100">
                  {detail.customer.name}
                </h3>
                <p className="mt-0.5 font-mono text-[11px] text-slate-500">
                  {/* The platform's own id where there is one, which is what
                      actually identifies them; a name-only match says so. */}
                  {detail.customer.identity.startsWith('h:')
                    ? `${detail.customer.account_platform ?? 'platform'} id `
                      + detail.customer.identity.slice(2)
                    : 'matched on name only — this buyer has no platform id'}
                  {detail.customer.account_label ? ` · ${detail.customer.account_label}` : ''}
                </p>
                <p className="mt-0.5 text-[11px] text-slate-500">
                  First heard from {when(detail.customer.first_seen_at)} · last
                  {' '}{when(detail.customer.last_seen_at)}
                </p>
              </div>

              {/* Whose customer this is. A note of intent, not routing: the
                  CRM desk still answers the inbox, and a reply still goes
                  through the gate. Said on screen so nobody reads more into
                  it than it means. */}
              <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
                <p className="text-xs text-slate-400">Handled by</p>
                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                  {detail.customer.desk_department ? (
                    <span className="rounded-full border border-emerald-900 bg-emerald-950 px-2 py-0.5 text-xs text-emerald-300">
                      {detail.customer.desk_name} · {detail.customer.desk_department}
                    </span>
                  ) : (
                    <span className="text-xs text-slate-500">nobody yet</span>
                  )}
                  {isOwner && (
                    <>
                      <select
                        disabled={busy}
                        value={detail.customer.agent_id ?? ''}
                        onChange={(e) => setDesk(e.target.value || null)}
                        className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-100 disabled:opacity-50"
                      >
                        <option value="">— nobody —</option>
                        {desks.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name} · {a.department}
                          </option>
                        ))}
                      </select>
                      {detail.customer.assigned_by_email && (
                        <span className="text-[11px] text-slate-600">
                          set by {detail.customer.assigned_by_email}
                        </span>
                      )}
                    </>
                  )}
                </div>
                <p className="mt-1.5 text-[11px] text-slate-600">
                  A note of who looks after them. It does not route anything — the
                  CRM desk still answers the inbox, and every reply still waits
                  for approval.
                </p>
              </div>

              <div>
                <p className="text-xs text-slate-400">
                  {detail.threads.length} thread{detail.threads.length === 1 ? '' : 's'}
                </p>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {detail.threads.map((t) => (
                    <span
                      key={t.id}
                      className="rounded-full border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-300"
                    >
                      {CHANNEL_LABEL[t.channel] ?? t.channel}
                      {t.account_label ? ` · ${t.account_label}` : ''} · {t.messages}
                    </span>
                  ))}
                </div>
              </div>

              <div>
                <p className="text-xs text-slate-400">Everything said, in order</p>
                <ol className="mt-1.5 max-h-80 space-y-2 overflow-y-auto pr-1">
                  {detail.messages.length === 0 && (
                    <li className="text-xs text-slate-500">Nothing yet.</li>
                  )}
                  {detail.messages.map((m) => (
                    <li
                      key={m.id}
                      className={`rounded-lg border p-2 text-xs ${
                        m.direction === 'IN'
                          ? 'border-slate-800 bg-slate-950 text-slate-200'
                          : 'border-sky-900/60 bg-sky-950/40 text-sky-100'
                      }`}
                    >
                      <p className="whitespace-pre-wrap">{m.body}</p>
                      <p className="mt-1 text-[10px] text-slate-500">
                        {m.direction === 'IN' ? 'them' : 'us'} ·
                        {' '}{CHANNEL_LABEL[m.channel] ?? m.channel}
                        {' '}· {when(m.created_at)}
                        {/* Who let it out. The one thing a seller needs to be
                            able to tell apart at a glance. */}
                        {m.direction === 'OUT' && (m.sent_automatically
                          ? <span className="text-amber-300/90"> · sent by the desk itself</span>
                          : m.resolved_by
                            ? <span className="text-slate-400"> · approved by {m.resolved_by}</span>
                            : null)}
                        {m.direction === 'OUT' && !m.sent_at && (
                          <span className="text-red-300/90"> · not sent</span>
                        )}
                      </p>
                    </li>
                  ))}
                </ol>
              </div>

              {detail.orders.length > 0 && (
                <div>
                  <p className="text-xs text-slate-400">Orders</p>
                  <ul className="mt-1.5 space-y-1">
                    {detail.orders.map((o) => (
                      <li key={o.id} className="flex flex-wrap items-baseline gap-2 text-xs">
                        <span className="font-mono text-slate-300">
                          {o.order_no ?? o.external_id}
                        </span>
                        <span className="text-slate-400">{o.status}</span>
                        <span className="text-slate-300">{money(o.total, o.currency)}</span>
                        <span className="text-slate-600">{when(o.placed_at)}</span>
                        {/* An order carries a name and no platform id, so the
                            ones we are only guessing at say so. */}
                        {!o.linked_by_thread && (
                          <span className="text-[10px] text-amber-300/80">
                            matched on name
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                  <p className="mt-1 text-[10px] text-slate-600">{detail.orders_note}</p>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
