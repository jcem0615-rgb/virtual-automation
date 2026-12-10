// Opening another office.
//
// An owner of one floor can start another: a different line of business, its
// own desks, its own catalogue, its own buyers. Same features and the same
// rules — what changes is the trade, which decides what the desks are called
// so a salon's floor does not read like an electrical contractor's.
//
// Nothing of the new office is visible from the old one and nothing of the old
// one leaks into it. They are separate tenants that happen to share a person.
import { useEffect, useState } from 'react';
import { api, Unauthorized } from './../api.js';

export default function NewOfficeDialog({ onClose, onOpened }) {
  const [lines, setLines] = useState([]);
  const [roster, setRoster] = useState([]);
  // Which desks the floor opens with. Null until the roster arrives, and
  // then every desk — a floor with all of them is the sensible default and
  // what opening one has always done.
  const [desks, setDesks] = useState(null);
  const [name, setName] = useState('');
  const [line, setLine] = useState('retail');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    api.businessLines()
      .then((result) => {
        setLines(result.lines ?? []);
        setRoster(result.roster ?? []);
        setDesks(new Set(result.roster ?? []));
      })
      .catch((err) => {
        if (err instanceof Unauthorized) return;
        setError(err.message);
      });
  }, []);

  const open = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await api.openOffice({
        name,
        business_type: line,
        // Only sent when it is a real subset: with every desk ticked this
        // is the same request it always was.
        ...(desks && desks.size && desks.size < roster.length
          ? { departments: [...desks] } : {}),
      });
      onOpened(result.business);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  const chosen = lines.find((l) => l.key === line);

  // Twenty-nine trades is more than anyone reads top to bottom, so they can
  // be narrowed by typing. "Something else" is always offered: it is the
  // answer when none of the others fit, and a filter that hid it would leave
  // somebody with nothing to pick.
  const needle = search.trim().toLowerCase();
  const shown = needle
    ? lines.filter((l) => l.key === 'general'
        || `${l.label} ${l.blurb}`.toLowerCase().includes(needle))
    : lines;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/80 p-4 sm:items-center"
      onClick={onClose}
    >
      {/* Capped and scrolling inside: with every trade listed the box is
          taller than a laptop screen, and "Open it" ends up below the fold
          where it cannot be reached. */}
      <div
        className="flex max-h-[88vh] w-full max-w-lg flex-col overflow-y-auto rounded-xl border border-slate-800 bg-slate-900 p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-base font-semibold text-slate-100">Open another office</h2>
        <p className="mt-1 text-sm text-slate-400">
          A whole new floor: the desks you pick, their skills, and the payment
          rules — with its own products, shops and buyers kept apart from this one.
        </p>

        {error && <p className="mt-3 text-sm text-red-300">{error}</p>}

        <form onSubmit={open} className="mt-4 space-y-3">
          <label className="block text-sm">
            <span className="text-slate-400">What is it called?</span>
            <input
              id="office-name" required autoFocus value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Elecfix Supply"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 outline-none focus:border-sky-500"
            />
          </label>

          <div className="block text-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-slate-400">What line of business?</span>
              <input
                id="office-line-search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search trades"
                className="w-36 rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100 outline-none focus:border-sky-500"
              />
            </div>
            <div className="mt-1.5 grid max-h-64 gap-1.5 overflow-y-auto pr-1 sm:grid-cols-2">
              {shown.map((l) => (
                <button
                  key={l.key}
                  type="button"
                  onClick={() => setLine(l.key)}
                  className={`rounded-lg border px-3 py-2 text-left text-xs ${
                    line === l.key
                      ? 'border-sky-700 bg-sky-950 text-sky-200'
                      : 'border-slate-700 text-slate-400 hover:bg-slate-800'
                  }`}
                >
                  <span className="block text-sm">{l.label}</span>
                  <span className="block text-[11px] text-slate-500">{l.blurb}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Which desks it opens with. Shown under the names they will
              actually have on this trade, because picking "CRM" means
              little and picking "Front Desk Agent" on a salon floor means
              something. Nothing is lost by leaving one off: the desk is
              provisioned and taken straight back off the floor, so it can
              be put on later with its skills and its place intact. */}
          {chosen && desks && (
            <div className="block text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-slate-400">Which desks does it open with?</span>
                <span className="font-mono text-[11px] text-slate-500">
                  {desks.size} of {roster.length}
                </span>
              </div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {roster.map((department) => {
                  const on = desks.has(department);
                  return (
                    <button
                      key={department}
                      type="button"
                      title={department}
                      onClick={() => {
                        const next = new Set(desks);
                        if (on) next.delete(department); else next.add(department);
                        setDesks(next);
                      }}
                      className={`rounded-full border px-2.5 py-1 text-[11px] ${
                        on
                          ? 'border-sky-700 bg-sky-950 text-sky-200'
                          : 'border-slate-700 text-slate-500 hover:bg-slate-800'
                      }`}
                    >
                      {chosen.titles?.[department] ?? department}
                    </button>
                  );
                })}
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setDesks(new Set(roster))}
                  className="rounded-lg border border-slate-700 px-2 py-1 text-[11px] text-slate-400 hover:bg-slate-800"
                >
                  All of them
                </button>
                <span className="text-[11px] text-slate-500">
                  {desks.size === roster.length
                    ? 'The full floor. You can take a desk off later.'
                    : 'The rest stay off the floor — you can put any of them on later.'}
                </span>
              </div>
            </div>
          )}

          <div className="flex flex-wrap gap-2 pt-1">
            <button
              disabled={busy || !name.trim() || !desks?.size}
              className="rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-50"
            >
              {busy ? 'Opening…' : 'Open it'}
            </button>
            <button
              type="button" onClick={onClose}
              className="rounded-lg border border-slate-700 px-4 py-2 text-sm text-slate-300 hover:bg-slate-800"
            >
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
