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
export default function BusinessProfile({ business }) {
  if (!business) return null;

  const owners = business.owners ?? [];
  const line = business.line ?? null;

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
    </section>
  );
}
