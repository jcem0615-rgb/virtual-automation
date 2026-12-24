// The platform operator's floor: every business this deployment runs, how busy
// each one is, and the controls to open a new one.
//
// What is deliberately NOT here: draft text, approval payloads, feedback,
// customer names. The API never sends them to this view. Running the platform
// means watching the lights, not reading your customers' mail.
import { useCallback, useEffect, useState } from 'react';
import { api, Unauthorized } from './api.js';
import NewOfficeDialog from './components/NewOfficeDialog.jsx';
import PasswordDialog from './components/PasswordDialog.jsx';

const TYPE_LABEL = {
  electrical: 'Electrical',
  it_services: 'IT services',
  retail: 'Retail',
  food: 'Food & beverage',
  construction: 'Construction',
  logistics: 'Logistics',
  professional_services: 'Professional services',
  general: 'General',
};

const DESK_COLOUR = {
  IDLE: 'bg-slate-600',
  WORKING: 'bg-cyan-400',
  AWAITING_APPROVAL: 'bg-amber-400',
  PAUSED: 'bg-red-500',
};

const since = (value) => {
  if (!value) return 'never';
  const minutes = Math.round((Date.now() - new Date(value).getTime()) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
};

function Tile({ label, value, tone = 'text-stone-100' }) {
  return (
    <div className="rounded-xl border border-[#2a2622] bg-[#141110] px-4 py-3">
      <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-stone-500">{label}</p>
      <p className={`mt-1 text-2xl font-semibold tabular-nums ${tone}`}>{value}</p>
    </div>
  );
}

/** Nine dots in the shape of the floor: activity, with no content attached. */
function DeskGrid({ desks }) {
  return (
    <div className="grid w-fit grid-cols-3 gap-1.5" aria-hidden="true">
      {desks.map((desk, i) => (
        <span
          key={desk.department + i}
          title={`${desk.department}: ${desk.status.toLowerCase().replace('_', ' ')}`}
          className={`h-2.5 w-2.5 rounded-sm ${DESK_COLOUR[desk.status] ?? 'bg-slate-700'}`}
        />
      ))}
    </div>
  );
}

const SUB_STATUSES = ['TRIAL', 'ACTIVE', 'PAST_DUE', 'CANCELLED'];
const SUB_TONE = {
  TRIAL: 'text-sky-300', ACTIVE: 'text-emerald-300',
  PAST_DUE: 'text-amber-300', CANCELLED: 'text-stone-500',
};

/**
 * One floor's bill, set here and read by its owner.
 *
 * Nothing in the app acts on these figures. Suspending a floor is the button
 * below this row, pressed deliberately — a date passing must not cut a
 * seller off in the middle of a conversation with a buyer.
 */
function BillingRow({ business, onSaved }) {
  const sub = business.subscription;
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const start = () => {
    setForm({
      plan: sub?.plan ?? 'starter',
      status: sub?.status ?? 'TRIAL',
      monthly_price: String(sub?.monthly_price ?? 0),
      renews_on: sub?.renews_on ? String(sub.renews_on).slice(0, 10) : '',
      note: sub?.note ?? '',
    });
    setError(null);
    setOpen(true);
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.platform.setSubscription(business.id, {
        plan: form.plan.trim() || 'starter',
        status: form.status,
        monthly_price: Number(form.monthly_price) || 0,
        renews_on: form.renews_on || null,
        note: form.note.trim(),
      });
      setOpen(false);
      await onSaved();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const money = (n) => `${business.currency} ${Number(n ?? 0).toLocaleString('en-PH', {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  })}`;

  return (
    <div className="mt-3 border-t border-[#211d1a] pt-3">
      {!open ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-stone-400">
            {sub ? (
              <>
                <span className="text-stone-200">{money(sub.monthly_price)}</span>
                <span className="text-stone-500"> / month · {sub.plan} · </span>
                <span className={SUB_TONE[sub.status] ?? 'text-stone-400'}>
                  {sub.status.replace('_', ' ').toLowerCase()}
                </span>
                {sub.renews_on && (
                  <span className="text-stone-500">
                    {' '}· due {String(sub.renews_on).slice(0, 10)}
                  </span>
                )}
              </>
            ) : (
              <span className="text-stone-500">no subscription recorded</span>
            )}
          </span>
          <button
            onClick={start}
            className="rounded-lg border border-[#3a332c] px-2.5 py-1 text-[11px] text-stone-300 hover:bg-[#1b1613]"
          >
            Billing
          </button>
        </div>
      ) : (
        <div className="grid gap-2">
          {error && <p className="text-xs text-red-300">{error}</p>}
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="text-[11px] text-stone-500">
              Plan
              <input
                value={form.plan}
                onChange={(e) => setForm({ ...form, plan: e.target.value })}
                className="mt-1 w-full rounded-lg border border-[#3a332c] bg-[#0d0b0a] px-2 py-1.5 text-sm text-stone-100 outline-none focus:border-[#c9a227]"
              />
            </label>
            <label className="text-[11px] text-stone-500">
              Status
              <select
                value={form.status}
                onChange={(e) => setForm({ ...form, status: e.target.value })}
                className="mt-1 w-full rounded-lg border border-[#3a332c] bg-[#0d0b0a] px-2 py-1.5 text-sm text-stone-100 outline-none focus:border-[#c9a227]"
              >
                {SUB_STATUSES.map((x) => (
                  <option key={x} value={x}>{x.replace('_', ' ').toLowerCase()}</option>
                ))}
              </select>
            </label>
            <label className="text-[11px] text-stone-500">
              Monthly price ({business.currency})
              <input
                type="number" min="0" step="0.01"
                value={form.monthly_price}
                onChange={(e) => setForm({ ...form, monthly_price: e.target.value })}
                className="mt-1 w-full rounded-lg border border-[#3a332c] bg-[#0d0b0a] px-2 py-1.5 text-sm text-stone-100 outline-none focus:border-[#c9a227]"
              />
            </label>
            <label className="text-[11px] text-stone-500">
              Next due
              <input
                type="date"
                value={form.renews_on}
                onChange={(e) => setForm({ ...form, renews_on: e.target.value })}
                className="mt-1 w-full rounded-lg border border-[#3a332c] bg-[#0d0b0a] px-2 py-1.5 text-sm text-stone-100 outline-none focus:border-[#c9a227]"
              />
            </label>
          </div>
          <label className="text-[11px] text-stone-500">
            Note the owner will read
            <input
              value={form.note}
              onChange={(e) => setForm({ ...form, note: e.target.value })}
              placeholder="Paid monthly by GCash."
              className="mt-1 w-full rounded-lg border border-[#3a332c] bg-[#0d0b0a] px-2 py-1.5 text-sm text-stone-100 outline-none focus:border-[#c9a227]"
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <button
              disabled={busy}
              onClick={save}
              className="rounded-lg bg-[#c9a227] px-3 py-1.5 text-xs font-medium text-[#1a1409] hover:bg-[#dab43a] disabled:opacity-50"
            >
              {busy ? 'Saving\u2026' : 'Save'}
            </button>
            <button
              onClick={() => setOpen(false)}
              className="rounded-lg border border-[#3a332c] px-3 py-1.5 text-xs text-stone-300 hover:bg-[#1b1613]"
            >
              Cancel
            </button>
            <span className="self-center text-[11px] text-stone-500">
              The floor’s owner sees this. Nothing here suspends anything.
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

export default function ControlRoom({ user, onSignOut, onEnterFloor, floors }) {
  // The operator stands on no floor, so this header is the only place they
  // can reach their own account from.
  const [changingPassword, setChangingPassword] = useState(false);
  // People who cannot sign in and have sent an ID. Only this account sees
  // them, and resolving one deletes the document.
  const [resets, setResets] = useState([]);
  const [resetDone, setResetDone] = useState(null);
  const [resetNote, setResetNote] = useState({});
  const [data, setData] = useState(null);
  const [users, setUsers] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [newAccount, setNewAccount] = useState(null);
  const [opening, setOpening] = useState(false);
  // What the last access change actually did — which sessions it ended, and
  // whether a floor was left with nobody on it.
  const [note, setNote] = useState(null);
  const [accountForm, setAccountForm] = useState({ email: '', display_name: '', business_id: '', role: 'owner' });

  const load = useCallback(async () => {
    try {
      const [overview, accounts, requests] = await Promise.all([
        api.platform.overview(), api.platform.users(), api.platform.resetRequests('OPEN'),
      ]);
      setData(overview);
      setUsers(accounts);
      setResets(requests.requests ?? []);
      setError(null);
    } catch (err) {
      if (err instanceof Unauthorized) return onSignOut();
      setError(err.message);
    }
  }, [onSignOut]);

  useEffect(() => { load(); }, [load]);

  // The portal reads the database rather than the socket, so refresh it.
  useEffect(() => {
    const timer = setInterval(load, 15000);
    return () => clearInterval(timer);
  }, [load]);

  const createAccount = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await api.platform.addUser(accountForm);
      setNewAccount(result);
      setAccountForm({ email: '', display_name: '', business_id: '', role: 'owner' });
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (business) => {
    setError(null);
    try {
      await api.platform.setActive(business.id, !business.is_active);
      await load();
    } catch (err) {
      setError(err.message);
    }
  };

  // Opening a floor its owner closed. Only the operator can: a closed floor
  // is out of its own people's scope, so there is no screen left for them.
  const reopen = async (business) => {
    if (!window.confirm(
      `Open ${business.name} again?\n\nIts people get it back exactly as it was — `
      + 'every order, message and note was kept.')) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.platform.restoreBusiness(business.id);
      setNote(`${business.name} is open again${
        result.was === 'paused' ? ', and its billing is back to what it was' : ''}.`);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  // ------------------------------------------------------------- access
  // Taking access away is the one thing in here that cannot be undone by
  // clicking again — a revoked grant has to be handed back deliberately —
  // so each of these says what it is about to do and what it costs. The
  // answer carries how many sessions and sockets it closed, which is the
  // part worth seeing: it stopped now, not whenever the cookie expired.
  const act = async (confirmation, run, describe) => {
    if (confirmation && !window.confirm(confirmation)) return;
    setBusy(true);
    setError(null);
    try {
      const result = await run();
      setNote(describe(result));
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const stopped = (r) => (r.sessions
    ? ` Signed out of ${r.sessions} session${r.sessions === 1 ? '' : 's'}${
      r.sockets ? ` and closed ${r.sockets} open dashboard${r.sockets === 1 ? '' : 's'}` : ''}.`
    : '');

  const setRole = (user, access, role) => act(
    null,
    () => api.platform.setAccess(user.id, access.business_id, role),
    (r) => `${user.email} is now ${role === 'owner' ? 'an owner' : 'a reviewer'} `
      + `on ${access.code}.${stopped(r)} They sign in again to carry on.`,
  );

  const revoke = (user, access) => act(
    `Take ${user.email} off ${access.code}?\n\nThey lose it the moment you confirm — `
    + 'any dashboard they have open is closed and they are signed out. '
    + 'Putting them back is a new grant.',
    () => api.platform.revokeAccess(user.id, access.business_id),
    (r) => `${user.email} is off ${access.code}.${stopped(r)}`
      // The floor is allowed to have nobody on it, but the operator should
      // hear about it rather than find out from the amber line later.
      + (r.owners_left === 0
        ? ` ${access.code} now has no owner — hand it to somebody below.`
        : ''),
  );

  const setAccountActive = (user, on) => act(
    on ? null
      : `Switch ${user.email} off?\n\nEvery floor at once, not just one: they are `
        + 'signed out and cannot sign in again until you switch them back on. '
        + 'Their access is kept, so switching them on restores exactly what they had.',
    () => api.platform.setUserActive(user.id, on),
    (r) => (on
      ? `${user.email} can sign in again${
        r.floors?.length ? `, on ${r.floors.join(', ')}` : ' — they are on no floor yet'}.`
      : `${user.email} is switched off everywhere.${stopped(r)}`),
  );

  const businesses = data?.businesses ?? [];
  const totals = businesses.reduce((acc, b) => ({
    live: acc.live + (b.is_active ? 1 : 0),
    working: acc.working + b.desks.filter((d) => d.status === 'WORKING').length,
    waiting: acc.waiting + b.pending,
    paused: acc.paused + b.desks.filter((d) => d.status === 'PAUSED').length,
    actions: acc.actions + b.actions_24h,
  }), { live: 0, working: 0, waiting: 0, paused: 0, actions: 0 });

  return (
    <div className="min-h-full bg-[#0b0908] text-stone-200">
      {/* The executive floor gets its own identity: warm charcoal and brass,
          so it never looks like a tenant's dashboard. */}
      <header className="border-b border-[#2a2622] bg-gradient-to-b from-[#16120f] to-[#0b0908]">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-4 px-4 py-5">
          <div className="min-w-0">
            <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-[#c9a227]">
              Platform operator
            </p>
            <h1 className="text-2xl font-semibold tracking-tight text-stone-50">Control Room</h1>
          </div>
          <span className="flex-1" />
          {floors.length > 0 && (
            <select
              onChange={(e) => e.target.value && onEnterFloor(e.target.value)}
              value=""
              className="rounded-lg border border-[#3a332c] bg-[#161210] px-3 py-1.5 text-sm text-stone-200"
            >
              <option value="">Enter a floor…</option>
              {floors.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
            </select>
          )}
          <span className="hidden text-xs text-stone-500 sm:inline">{user.email}</span>
          <button
            onClick={() => setChangingPassword(true)}
            className="rounded-lg border border-[#3a332c] px-3 py-1.5 text-xs text-stone-300 hover:bg-[#1b1613]"
          >
            Password
          </button>
          <button
            onClick={onSignOut}
            className="rounded-lg border border-[#3a332c] px-3 py-1.5 text-xs text-stone-300 hover:bg-[#1b1613]"
          >
            Sign out
          </button>
        </div>
      </header>

      {changingPassword && (
        <PasswordDialog
          email={user.email}
          onClose={() => setChangingPassword(false)}
        />
      )}

      <main className="mx-auto max-w-6xl space-y-6 px-4 py-6">
        {error && (
          <p className="rounded-lg border border-red-900 bg-red-950/40 p-3 text-sm text-red-200">{error}</p>
        )}
        {note && (
          <p className="flex items-start justify-between gap-3 rounded-lg border border-[#3a332c] bg-[#161210] p-3 text-sm text-stone-300">
            <span>{note}</span>
            <button
              type="button"
              onClick={() => setNote(null)}
              className="shrink-0 text-xs text-stone-500 underline"
            >
              Dismiss
            </button>
          </p>
        )}

        <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <Tile label="Businesses" value={`${totals.live}/${businesses.length}`} />
          <Tile label="Working now" value={totals.working} tone="text-cyan-300" />
          <Tile label="Drafts waiting" value={totals.waiting} tone="text-amber-300" />
          <Tile label="Agents paused" value={totals.paused} tone={totals.paused ? 'text-red-300' : 'text-stone-100'} />
          <Tile label="Actions / 24h" value={totals.actions} />
        </section>

        <p className="rounded-xl border border-[#2a2622] bg-[#120f0e] px-4 py-3 text-sm text-stone-400">
          You can see <span className="text-stone-200">what each office is doing</span> — never what
          it is saying. Drafts, feedback and customer details stay inside the business. To read
          those you need an account there, granted by its owner.
        </p>

        <section className="space-y-3">
          <h2 className="font-mono text-[11px] uppercase tracking-[0.14em] text-stone-500">
            Floors
          </h2>
          {businesses.length === 0 && (
            <p className="rounded-xl border border-dashed border-[#2a2622] p-6 text-center text-sm text-stone-500">
              No businesses yet. Open the first one below.
            </p>
          )}
          <div className="grid gap-3 lg:grid-cols-2">
            {businesses.map((b) => (
              <article
                key={b.id}
                className={`rounded-xl border bg-[#131010] p-4 ${
                  b.closed_at ? 'border-amber-900/60 opacity-80'
                    : b.is_active ? 'border-[#2a2622]' : 'border-red-950 opacity-70'
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="truncate font-medium text-stone-100">{b.name}</h3>
                    <p className="font-mono text-xs text-stone-500">
                      {b.code} · {b.line?.label ?? TYPE_LABEL[b.business_type] ?? b.business_type}
                      {' · '}{b.currency}
                    </p>
                    {/* Who answers for this floor. Account administration, not
                        tenant content — the portal's promise is that it never
                        shows a draft, a recipient or a customer's name, and a
                        floor with nobody on it is exactly what the operator
                        needs to see: one they opened and never handed over. */}
                    <p className="mt-1 truncate text-xs text-stone-400">
                      {(b.owners ?? []).length === 0
                        ? <span className="text-amber-300/80">no owner yet</span>
                        : b.owners.map((o) => o.name || o.email).join(', ')}
                    </p>
                    {/* A floor its own owner shut. They cannot see it at all
                        now — this card is the only place it exists, and the
                        button below is the only way back. */}
                    {b.closed_at && (
                      <p className="mt-1 text-xs text-amber-300/90">
                        {b.closed_reason === 'paused' ? 'Paused' : 'Closed'} by
                        {' '}{b.closed_by ?? 'its owner'} · {since(b.closed_at)}
                        {b.subscription?.paused_from
                          && ` · billing returns to ${b.subscription.paused_from.toLowerCase()}`}
                      </p>
                    )}
                  </div>
                  <DeskGrid desks={b.desks} />
                </div>

                <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs sm:grid-cols-4">
                  {[
                    ['Waiting', b.pending, b.pending ? 'text-amber-300' : 'text-stone-300'],
                    ['Approved 24h', b.approved_24h, 'text-stone-300'],
                    ['Sent back 24h', b.rejected_24h, 'text-stone-300'],
                    ['Accounts', b.member_count, 'text-stone-300'],
                  ].map(([label, value, tone]) => (
                    <div key={label}>
                      <dt className="text-stone-500">{label}</dt>
                      <dd className={`tabular-nums ${tone}`}>{value}</dd>
                    </div>
                  ))}
                </dl>

                {/* What this floor pays. Billing, not tenant content — the
                    promise this portal makes is that it never shows a draft,
                    a recipient or a customer's name, and a plan and a
                    renewal date are none of those. The floor's own owner
                    sees the same figures in their dashboard. */}
                <BillingRow business={b} onSaved={load} />

                <div className="mt-4 flex items-center justify-between gap-2 border-t border-[#211d1a] pt-3">
                  <span className="font-mono text-[11px] text-stone-500">
                    last activity {since(b.last_action_at)}
                  </span>
                  {b.closed_at ? (
                    <button
                      disabled={busy}
                      onClick={() => reopen(b)}
                      className="rounded-lg bg-[#c9a227] px-3 py-1.5 text-xs font-medium text-[#1a1409] hover:bg-[#dab43a] disabled:opacity-50"
                    >
                      Open it again
                    </button>
                  ) : (
                    <button
                      onClick={() => toggle(b)}
                      className={`rounded-lg px-3 py-1.5 text-xs ${
                        b.is_active
                          ? 'border border-[#3a332c] text-stone-300 hover:bg-[#1b1613]'
                          : 'bg-[#c9a227] font-medium text-[#1a1409] hover:bg-[#dab43a]'
                      }`}
                    >
                      {b.is_active ? 'Suspend' : 'Restore'}
                    </button>
                  )}
                </div>
              </article>
            ))}
          </div>
        </section>

        <section className="grid gap-4 lg:grid-cols-2">
          {/* The desk picker, with each desk's skills on it, rather than a
              name-and-code form. It was a business owner's dialog until
              opening a floor became the operator's alone; moving it here kept
              it rather than replacing it with something that tells you less
              about the floor you are about to open. */}
          <div className="space-y-3 rounded-xl border border-[#2a2622] bg-[#131010] p-4">
            <h2 className="font-mono text-[11px] uppercase tracking-[0.14em] text-stone-500">
              Open a new floor
            </h2>
            <p className="text-sm text-stone-400">
              Pick the trade and the desks it opens with. The code is derived from
              the name; the floor opens with nobody on it, and you hand it to an
              owner beside this.
            </p>
            <button
              type="button"
              onClick={() => setOpening(true)}
              disabled={busy}
              className="w-full rounded-lg bg-[#c9a227] px-4 py-2 font-medium text-[#1a1409] hover:bg-[#dab43a] disabled:opacity-50"
            >
              Open a floor…
            </button>
            <p className="text-xs text-stone-500">
              Only you can do this. There is no sign-up page, and a business owner
              cannot open a floor or put anybody on one.
            </p>
          </div>

          {/* Locked-out people. Above the invite form because it is the one
              thing here that somebody is waiting on. */}
          {resets.length > 0 && (
            <div className="space-y-3 rounded-xl border border-[#c9a227]/40 bg-[#1a1409] p-4">
              <h2 className="font-mono text-[11px] uppercase tracking-[0.14em] text-[#e7c35a]">
                {resets.length} locked out — waiting on you
              </h2>
              <p className="text-xs text-stone-400">
                There is no reset email in this app. Look at the ID, decide
                whether they really run that business, and hand the password
                over yourself. The picture is deleted the moment you choose.
              </p>
              {resets.map((r) => (
                <div key={r.id} className="rounded-lg border border-[#3a332c] bg-[#0d0b0a] p-3">
                  <p className="text-sm text-stone-100">{r.email}</p>
                  <p className="text-xs text-stone-500">
                    {r.account_exists
                      ? (r.floors || 'an account on no floor')
                      : 'no account with that address'}
                    {' · '}{new Date(r.created_at).toLocaleString('en-PH')}
                  </p>
                  {r.note && (
                    <p className="mt-1 text-xs text-stone-300">“{r.note}”</p>
                  )}
                  {r.has_id ? (
                    <a
                      href={`/api/platform/reset-requests/${r.id}/id`}
                      target="_blank" rel="noreferrer"
                      className="mt-2 inline-block text-xs text-[#e7c35a] underline"
                    >
                      Look at the {r.id_kind || 'ID'} →
                    </a>
                  ) : (
                    <p className="mt-2 text-xs text-stone-600">No ID was attached.</p>
                  )}
                  <input
                    value={resetNote[r.id] ?? ''}
                    onChange={(e) => setResetNote({ ...resetNote, [r.id]: e.target.value })}
                    placeholder="What you checked — kept on the record"
                    className="mt-2 w-full rounded-lg border border-[#3a332c] bg-[#131010] px-2 py-1.5 text-xs text-stone-200"
                  />
                  <div className="mt-2 flex gap-2">
                    <button
                      type="button"
                      disabled={busy || !r.account_exists}
                      title={r.account_exists ? '' : 'There is no account to reset'}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          const out = await api.platform.approveReset(r.id, resetNote[r.id]);
                          setResetDone(out);
                          await load();
                        } catch (err) { setError(err.message); } finally { setBusy(false); }
                      }}
                      className="rounded-lg border border-[#c9a227]/60 px-3 py-1.5 text-xs text-[#e7c35a] hover:bg-[#241b08] disabled:opacity-40"
                    >
                      Reset their password
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          await api.platform.rejectReset(r.id, resetNote[r.id]);
                          await load();
                        } catch (err) { setError(err.message); } finally { setBusy(false); }
                      }}
                      className="rounded-lg border border-[#3a332c] px-3 py-1.5 text-xs text-stone-400 hover:bg-[#1b1613] disabled:opacity-40"
                    >
                      Turn it down
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Outside the queue's own condition on purpose: approving the
              last request empties the queue, and a password that vanished
              with it would be a password nobody ever read. */}
          {resetDone && (
            <div className="rounded-xl border border-[#c9a227]/40 bg-[#241b08] p-4 text-sm">
              <p className="text-stone-200">{resetDone.email} can get back in.</p>
              <p className="mt-1 text-stone-400">
                Temporary password:{' '}
                <code className="font-mono text-base text-[#e7c35a]">{resetDone.password}</code>
              </p>
              <p className="mt-1 text-xs text-stone-500">{resetDone.note}</p>
              <button
                type="button" onClick={() => setResetDone(null)}
                className="mt-2 text-xs text-stone-400 underline"
              >
                I have passed it on — done
              </button>
            </div>
          )}

          <form onSubmit={createAccount} className="space-y-3 rounded-xl border border-[#2a2622] bg-[#131010] p-4">
            <h2 className="font-mono text-[11px] uppercase tracking-[0.14em] text-stone-500">
              Hand over an account
            </h2>
            <label className="block text-sm">
              <span className="text-stone-400">Email</span>
              <input
                id="acct-email"
                type="email"
                required
                value={accountForm.email}
                onChange={(e) => setAccountForm({ ...accountForm, email: e.target.value })}
                placeholder="owner@example.com"
                className="mt-1 w-full rounded-lg border border-[#3a332c] bg-[#0d0b0a] px-3 py-2 text-stone-100 outline-none focus:border-[#c9a227]"
              />
            </label>
            <label className="block text-sm">
              <span className="text-stone-400">
                Name <span className="text-stone-600">— optional</span>
              </span>
              <input
                id="acct-name"
                type="text"
                value={accountForm.display_name}
                onChange={(e) => setAccountForm({ ...accountForm, display_name: e.target.value })}
                placeholder="Jenny Lim"
                className="mt-1 w-full rounded-lg border border-[#3a332c] bg-[#0d0b0a] px-3 py-2 text-stone-100 outline-none focus:border-[#c9a227]"
              />
              {/* Left blank it becomes the part of the email before the @,
                  which is a poor thing to print as the owner of a business
                  but better than the nothing it used to be. */}
              <span className="mt-1 block text-xs text-stone-600">
                This is what the floor prints as its owner. Blank falls back
                to the email name.
              </span>
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block text-sm">
                <span className="text-stone-400">Business</span>
                <select
                  id="acct-biz"
                  required
                  value={accountForm.business_id}
                  onChange={(e) => setAccountForm({ ...accountForm, business_id: e.target.value })}
                  className="mt-1 w-full rounded-lg border border-[#3a332c] bg-[#0d0b0a] px-3 py-2 text-stone-100"
                >
                  <option value="">Choose…</option>
                  {businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </label>
              <label className="block text-sm">
                <span className="text-stone-400">Role</span>
                <select
                  id="acct-role"
                  value={accountForm.role}
                  onChange={(e) => setAccountForm({ ...accountForm, role: e.target.value })}
                  className="mt-1 w-full rounded-lg border border-[#3a332c] bg-[#0d0b0a] px-3 py-2 text-stone-100"
                >
                  <option value="owner">Owner — can pause agents</option>
                  <option value="reviewer">Reviewer — approve and reject only</option>
                </select>
              </label>
            </div>
            <button
              disabled={busy}
              className="w-full rounded-lg border border-[#3a332c] px-4 py-2 text-stone-200 hover:bg-[#1b1613] disabled:opacity-50"
            >
              Create the account
            </button>
            {newAccount && (
              <div className="rounded-lg border border-[#c9a227]/40 bg-[#1a1409] p-3 text-sm">
                <p className="text-stone-200">{newAccount.user.email} is ready.</p>
                <p className="mt-1 text-stone-400">
                  Password: <code className="font-mono text-[#e7c35a]">{newAccount.password}</code>
                </p>
                <p className="mt-1 text-xs text-stone-500">
                  Shown once. Pass it on, then close this.
                </p>
                <button
                  type="button"
                  onClick={() => setNewAccount(null)}
                  className="mt-2 text-xs text-stone-400 underline"
                >
                  Done
                </button>
              </div>
            )}
          </form>
        </section>

        <section className="space-y-3">
          <h2 className="font-mono text-[11px] uppercase tracking-[0.14em] text-stone-500">Accounts</h2>
          <div className="overflow-x-auto rounded-xl border border-[#2a2622]">
            <table className="w-full min-w-[520px] text-left text-sm">
              <thead className="bg-[#141110] font-mono text-[11px] uppercase tracking-wide text-stone-500">
                <tr>
                  <th className="px-4 py-2.5 font-normal">Email</th>
                  <th className="px-4 py-2.5 font-normal">Access</th>
                  <th className="px-4 py-2.5 font-normal">Last signed in</th>
                  <th className="px-4 py-2.5 font-normal text-right">Account</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id} className={`border-t border-[#211d1a] ${
                    u.is_active ? '' : 'opacity-60'
                  }`}>
                    <td className="px-4 py-2.5 align-top">
                      <span className="text-stone-200">{u.email}</span>
                      {u.is_platform_owner && (
                        <span className="ml-2 rounded-full bg-[#1a1409] px-2 py-0.5 text-[11px] text-[#c9a227]">
                          operator
                        </span>
                      )}
                      {!u.is_active && (
                        <span className="ml-2 rounded-full bg-[#1d1210] px-2 py-0.5 text-[11px] text-red-300">
                          switched off
                        </span>
                      )}
                    </td>
                    {/* Each floor is a control, not a read-out: the role
                        toggles and the × takes them off it. Both end the
                        account's sessions, so it stops at once. */}
                    <td className="px-4 py-2.5 align-top">
                      {u.access.length === 0
                        ? <span className="font-mono text-xs text-stone-600">—</span>
                        : (
                          <div className="flex flex-wrap gap-1.5">
                            {u.access.map((a) => (
                              <span
                                key={a.business_id}
                                className="inline-flex items-center gap-1 rounded-full border border-[#3a332c] bg-[#0d0b0a] py-0.5 pl-2 pr-1 font-mono text-[11px]"
                              >
                                <span className="text-stone-300">{a.code}</span>
                                <button
                                  type="button"
                                  disabled={busy}
                                  title={a.role === 'owner'
                                    ? 'Make them a reviewer here'
                                    : 'Make them an owner here'}
                                  onClick={() => setRole(u, a,
                                    a.role === 'owner' ? 'reviewer' : 'owner')}
                                  className={`rounded px-1 hover:underline disabled:opacity-50 ${
                                    a.role === 'owner' ? 'text-[#c9a227]' : 'text-stone-500'
                                  }`}
                                >
                                  {a.role}
                                </button>
                                <button
                                  type="button"
                                  disabled={busy}
                                  title={`Take ${u.email} off ${a.code}`}
                                  onClick={() => revoke(u, a)}
                                  className="rounded px-1 text-stone-600 hover:bg-[#2a1614] hover:text-red-300 disabled:opacity-50"
                                >
                                  ×
                                </button>
                              </span>
                            ))}
                          </div>
                        )}
                    </td>
                    <td className="px-4 py-2.5 align-top text-xs text-stone-500">
                      {since(u.last_login_at)}
                    </td>
                    <td className="px-4 py-2.5 align-top text-right">
                      {/* The operator cannot switch themselves off: nothing
                          could switch them back on again. */}
                      {u.is_platform_owner ? (
                        <span className="text-xs text-stone-600">you</span>
                      ) : (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setAccountActive(u, !u.is_active)}
                          className={`rounded-lg border px-2.5 py-1 text-xs disabled:opacity-50 ${
                            u.is_active
                              ? 'border-[#3a332c] text-stone-400 hover:bg-[#2a1614] hover:text-red-300'
                              : 'border-[#3a332c] text-emerald-300 hover:bg-[#13201a]'
                          }`}
                        >
                          {u.is_active ? 'Switch off' : 'Switch on'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </main>

      {opening && (
        <NewOfficeDialog
          onClose={() => setOpening(false)}
          create={(body) => api.platform.addBusiness(body)}
          onOpened={() => { setOpening(false); load(); }}
        />
      )}
    </div>
  );
}
