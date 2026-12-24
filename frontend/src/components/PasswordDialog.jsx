// Changing your own password, from the dashboard or the Control Room.
//
// Until this existed there was no way to do it on a deployment with no
// shell: `reset-password.js` needs one, and a serverless host has none. So
// a forgotten or shared password meant somebody with database access, every
// time — which is a poor thing to need for the one account that can open
// floors and read every business's billing.
//
// Shared by both headers on purpose. The platform operator stands on no
// floor and so never sees the business profile card, and a control that
// only half the accounts can reach is the kind that gets rebuilt twice.
import { useEffect, useRef, useState } from 'react';
import { api } from './../api.js';

export default function PasswordDialog({ email, onClose, onChanged, forced = false }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [done, setDone] = useState(false);
  const first = useRef(null);

  useEffect(() => { first.current?.focus(); }, []);
  useEffect(() => {
    // Escape closes an ordinary change. It must not close a forced one:
    // there is nothing behind it to go back to.
    if (forced) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, forced]);

  // The server is the enforcement — this only saves a round trip and says
  // the same thing in the same words, so the two cannot drift into
  // disagreeing about what is allowed.
  const tooShort = next.length > 0 && next.length < 10;
  const mismatch = again.length > 0 && next !== again;
  const unchanged = next.length > 0 && next === current;
  const ready = current && next.length >= 10 && next === again && !unchanged;

  const submit = async (e) => {
    e.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.changePassword(current, next);
      setDone(true);
      onChanged?.();
    } catch (err) {
      setError(err.message ?? 'Could not change it');
    } finally {
      setBusy(false);
    }
  };

  const field = 'w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 '
    + 'text-sm text-slate-100 outline-none focus:border-sky-500';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4"
      onMouseDown={(e) => {
        if (!forced && e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-sm rounded-xl border border-slate-800 bg-slate-900 p-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-100">
          {forced ? 'Choose your password' : 'Change your password'}
        </h2>
            <p className="mt-0.5 truncate text-xs text-slate-500">{email}</p>
          {forced && (
            <p className="mt-2 text-xs text-amber-300/90">
              You were given a temporary password. Whoever handed it over
              knows it, so the dashboard stays closed until you set your own.
            </p>
          )}
          </div>
          {!forced && (
            <button
              onClick={onClose}
              aria-label="Close"
              className="shrink-0 text-slate-500 hover:text-slate-300"
            >
              ✕
            </button>
          )}
        </div>

        {done ? (
          <div className="mt-4 space-y-3">
            <p className="rounded-lg border border-emerald-900 bg-emerald-950/50 p-3 text-sm text-emerald-200">
              Done. Anywhere else signed in as you has been signed out —
              this window stays.
            </p>
            <button
              onClick={onClose}
              className="w-full rounded-lg bg-sky-700 px-3 py-2 text-sm font-medium text-white hover:bg-sky-600"
            >
              {forced ? 'Go to the dashboard' : 'Close'}
            </button>
          </div>
        ) : (
          <form onSubmit={submit} className="mt-4 space-y-3">
            <div>
              <label htmlFor="pw-current" className="block text-xs text-slate-400">
                Current password
              </label>
              <input
                id="pw-current"
                ref={first}
                type="password"
                autoComplete="current-password"
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
                className={`mt-1 ${field}`}
              />
              {/* Said plainly, because it is the reason this is safe to have
                  at all: a session on its own cannot take the account. */}
              <p className="mt-1 text-[11px] text-slate-600">
                {forced
                  ? 'The temporary one you were given.'
                  : 'Asked for so that somebody who got hold of your '
                    + 'signed-in browser still cannot lock you out.'}
              </p>
            </div>

            <div>
              <label htmlFor="pw-next" className="block text-xs text-slate-400">
                New password
              </label>
              <input
                id="pw-next"
                type="password"
                autoComplete="new-password"
                value={next}
                onChange={(e) => setNext(e.target.value)}
                className={`mt-1 ${field}`}
              />
              <p className={`mt-1 text-[11px] ${tooShort ? 'text-amber-300' : 'text-slate-600'}`}>
                {tooShort
                  ? `${10 - next.length} more character${10 - next.length === 1 ? '' : 's'}`
                  : 'At least 10 characters.'}
              </p>
            </div>

            <div>
              <label htmlFor="pw-again" className="block text-xs text-slate-400">
                New password again
              </label>
              <input
                id="pw-again"
                type="password"
                autoComplete="new-password"
                value={again}
                onChange={(e) => setAgain(e.target.value)}
                className={`mt-1 ${field}`}
              />
              {mismatch && (
                <p className="mt-1 text-[11px] text-amber-300">
                  These two do not match.
                </p>
              )}
              {unchanged && !mismatch && (
                <p className="mt-1 text-[11px] text-amber-300">
                  That is the password you already have.
                </p>
              )}
            </div>

            {error && (
              <p className="rounded-lg border border-red-900 bg-red-950/50 p-2.5 text-sm text-red-200">
                {error}
              </p>
            )}

            <p className="text-[11px] text-slate-600">
              Changing it signs out everywhere else you are signed in.
            </p>

            <div className="flex gap-2">
              <button
                type="submit"
                disabled={!ready || busy}
                className="flex-1 rounded-lg bg-sky-700 px-3 py-2 text-sm font-medium text-white hover:bg-sky-600 disabled:opacity-50"
              >
                {busy ? 'Changing…' : 'Change it'}
              </button>
              {!forced && (
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-300 hover:bg-slate-800"
                >
                  Cancel
                </button>
              )}
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
