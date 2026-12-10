// What this floor pays.
//
// An owner's view and nobody else's. A reviewer approves drafts; what the
// office is billed is not their business, and the route behind this returns
// 403 to them — hiding the card would not be the enforcement, and this one
// is not even fetched for them.
//
// Read-only on purpose. The figures are set by whoever runs the deployment,
// in their own portal; this is the owner seeing what they were set to,
// which is the whole point of the thing being here at all.
import { useCallback, useEffect, useState } from 'react';
import { api, Unauthorized } from './../api.js';

const STATUS_STYLE = {
  TRIAL: 'border-sky-900 bg-sky-950 text-sky-300',
  ACTIVE: 'border-emerald-900 bg-emerald-950 text-emerald-300',
  PAST_DUE: 'border-amber-900 bg-amber-950 text-amber-300',
  CANCELLED: 'border-slate-700 bg-slate-800 text-slate-400',
};

const STATUS_SAYS = {
  TRIAL: 'On trial — nothing is being charged yet.',
  ACTIVE: 'Paid up.',
  PAST_DUE: 'A payment is overdue. The floor keeps working; somebody will be in touch.',
  CANCELLED: 'Cancelled. The floor keeps working until whoever runs this turns it off.',
};

const day = (value) => (value
  ? new Date(value).toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila', year: 'numeric', month: 'long', day: 'numeric',
  })
  : null);

export default function SubscriptionCard({ businessId, isOwner, refreshKey, onSignedOut }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    // Not an owner, or looking at every floor at once: there is nothing
    // sensible to show, and asking would only earn a 403.
    if (!isOwner || !businessId || businessId === 'all') {
      setData(null);
      return;
    }
    try {
      setData(await api.subscription(businessId));
      setError(null);
    } catch (err) {
      if (err instanceof Unauthorized) return onSignedOut();
      setError(err.message);
    }
  }, [businessId, isOwner, onSignedOut]);

  useEffect(() => { load(); }, [load, refreshKey]);

  if (!isOwner || !businessId || businessId === 'all') return null;

  const sub = data?.subscription ?? null;
  const money = (n, currency) => `${currency} ${Number(n ?? 0).toLocaleString('en-PH', {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  })}`;

  return (
    <div className="min-w-0 rounded-xl border border-slate-800 bg-slate-900">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-3">
        <h2 className="text-sm font-medium text-slate-200">What this floor pays</h2>
        {sub && (
          <span className={`rounded-full border px-2.5 py-1 font-mono text-[11px] ${
            STATUS_STYLE[sub.status] ?? STATUS_STYLE.CANCELLED
          }`}>
            {sub.status.replace('_', ' ').toLowerCase()}
          </span>
        )}
      </div>

      {error && <p className="px-4 py-3 text-sm text-red-300">{error}</p>}

      {!error && !sub && (
        <p className="p-4 text-sm text-slate-500">
          No subscription is recorded for this floor yet.
        </p>
      )}

      {sub && (
        <div className="space-y-3 p-4">
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-2xl text-slate-100">
              {money(sub.monthly_price, sub.currency)}
            </span>
            <span className="text-sm text-slate-500">a month</span>
          </div>

          <dl className="grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-2">
            <div className="flex justify-between gap-3 sm:block">
              <dt className="text-slate-500">Plan</dt>
              <dd className="text-slate-200">{sub.plan}</dd>
            </div>
            <div className="flex justify-between gap-3 sm:block">
              <dt className="text-slate-500">Since</dt>
              <dd className="text-slate-200">{day(sub.started_on) ?? '—'}</dd>
            </div>
            {sub.renews_on && (
              <div className="flex justify-between gap-3 sm:block">
                <dt className="text-slate-500">Next due</dt>
                <dd className="text-slate-200">{day(sub.renews_on)}</dd>
              </div>
            )}
          </dl>

          <p className="text-xs text-slate-400">{STATUS_SAYS[sub.status]}</p>

          {sub.note && (
            <p className="rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs text-slate-300">
              {sub.note}
            </p>
          )}

          {/* Said plainly, because an owner who thinks a missed payment will
              cut them off mid-conversation with a buyer would behave very
              differently from one who knows it will not. */}
          <p className="text-[11px] text-slate-500">
            Only you see this — a reviewer on this floor cannot, and no other
            floor can. Nothing here switches the office off by itself: that
            stays a decision somebody makes.
          </p>
        </div>
      )}
    </div>
  );
}
