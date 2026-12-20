// Whose office this is.
//
// Three facts that were on no screen until now: what the business is called,
// what trade it is in, and who answers for it. The trade is not decoration —
// it decides what every desk on the floor is called and what each one knows,
// so a person looking at a floor that reads oddly should be able to see in one
// line that it was opened as the wrong line of business.
//
// The owner is read from the account that holds `role = 'owner'`, not from
// whoever opened the floor: the operator opens a floor and hands it over, so
// "created by" would name somebody who cannot even read it.
//
// Only shown for one floor at a time. On the all-businesses view there is no
// single profile to show, and printing the first one would be a lie about the
// others.
//
// It is also where the office is closed from, because closing one is a fact
// about this business rather than about anything on it — and because an
// owner about to shut their office should be looking at its name and whose
// it is while they do.
import { useState } from 'react';
import { api } from './../api.js';

export default function BusinessProfile({ business, isOwner, onClosed }) {
  // Which door is open: 'paused', 'closed', or nothing. Both need the office
  // name typed, so the panel holds what has been typed so far.
  const [closing, setClosing] = useState(null);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  if (!business) return null;

  const owners = business.owners ?? [];
  const line = business.line ?? null;

  const start = (reason) => { setClosing(reason); setTyped(''); setError(null); };
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await api.closeOffice(business.id, closing, typed);
      onClosed?.(result);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  const WORDS = {
    paused: {
      button: 'Pause the subscription',
      heading: 'Pause this office?',
      says: 'Billing stops and so does the office: the desks stop drafting, nothing '
        + 'goes out, and it disappears from your dashboard and your people\u2019s. '
        + 'Nothing is deleted — every order, message and note is kept exactly as it '
        + 'is. Only whoever runs this platform can start it again.',
      go: 'Pause it',
    },
    closed: {
      button: 'Close this office',
      heading: 'Close this office?',
      says: 'The office shuts and leaves your dashboard and your people\u2019s, and '
        + 'the subscription is cancelled. Nothing is deleted — every order, message '
        + 'and note is kept — but you cannot open it again yourself. Only whoever '
        + 'runs this platform can.',
      go: 'Close it',
    },
  };

  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900 p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 className="min-w-0 truncate text-base font-semibold text-slate-100">
          {business.name}
        </h2>
        <span className="font-mono text-xs text-slate-500">{business.code}</span>
      </div>

      <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-3">
        <div>
          <dt className="text-xs text-slate-500">Line of business</dt>
          <dd className="text-slate-200">{line?.label ?? business.business_type}</dd>
          {/* What the trade actually means for this floor, in the words the
              picker used when it was chosen. */}
          {line?.blurb && <p className="mt-0.5 text-xs text-slate-500">{line.blurb}</p>}
        </div>

        <div>
          <dt className="text-xs text-slate-500">
            {owners.length > 1 ? 'Owners' : 'Owner'}
          </dt>
          <dd className="text-slate-200">
            {owners.length === 0
              // A floor the operator has opened and not yet handed over. Said
              // plainly, because "—" reads like something failed to load.
              ? <span className="text-slate-500">nobody yet</span>
              : owners.map((o) => (
                <span key={o.email} className="block truncate">
                  {o.name}
                  <span className="block text-xs text-slate-500">{o.email}</span>
                </span>
              ))}
          </dd>
        </div>

        <div>
          <dt className="text-xs text-slate-500">Books in</dt>
          <dd className="text-slate-200">{business.currency}</dd>
          <p className="mt-0.5 text-xs text-slate-500">{business.timezone}</p>
        </div>
      </dl>

      {/* An owner's own two doors out. A reviewer does not get them: closing
          the office is not a review decision, and the route says so too. */}
      {isOwner && !closing && (
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-slate-800 pt-3">
          <button
            type="button"
            onClick={() => start('paused')}
            className="rounded-lg border border-amber-900 px-3 py-1.5 text-xs text-amber-300 hover:bg-amber-950/50"
          >
            {WORDS.paused.button}
          </button>
          <button
            type="button"
            onClick={() => start('closed')}
            className="rounded-lg border border-red-900 px-3 py-1.5 text-xs text-red-300 hover:bg-red-950/50"
          >
            {WORDS.closed.button}
          </button>
          <span className="text-xs text-slate-600">
            Both keep everything; only the platform can reopen.
          </span>
        </div>
      )}

      {closing && (
        <div className={`mt-4 rounded-lg border p-3 ${
          closing === 'closed'
            ? 'border-red-900 bg-red-950/30' : 'border-amber-900 bg-amber-950/30'
        }`}>
          <p className="text-sm font-medium text-slate-100">{WORDS[closing].heading}</p>
          <p className="mt-1 text-xs text-slate-400">{WORDS[closing].says}</p>

          {/* Typing the name is the confirmation, and the route checks it
              too — this is the part that makes it a decision. */}
          <label className="mt-3 block text-xs">
            <span className="text-slate-400">
              Type <span className="font-medium text-slate-200">{business.name}</span> to confirm
            </span>
            <input
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoFocus
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 outline-none focus:border-sky-500"
            />
          </label>

          {error && <p className="mt-2 text-xs text-red-300">{error}</p>}

          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy || typed.trim() !== business.name}
              onClick={go}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-40 ${
                closing === 'closed'
                  ? 'bg-red-900 text-red-100 hover:bg-red-800'
                  : 'bg-amber-900 text-amber-100 hover:bg-amber-800'
              }`}
            >
              {busy ? 'Working…' : WORDS[closing].go}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => { setClosing(null); setTyped(''); setError(null); }}
              className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
            >
              Keep it open
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
