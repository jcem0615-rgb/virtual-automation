// Opening an office.
//
// A whole floor: a line of business, its own desks, its own catalogue, its own
// buyers. What changes between one floor and the next is the trade, which
// decides what the desks are called so a salon's floor does not read like an
// electrical contractor's.
//
// This is the platform operator's dialog. It used to be a business owner's —
// an owner of one floor could start another — and it moved here when opening a
// floor became the operator's alone, because the alternative was losing the
// desk picker with the skills on it. The operator opens the floor and then
// hands it to somebody with an account; nothing of one floor is visible from
// another.
//
// `create` is the call that actually opens it, so the dialog does not decide
// which route it posts to — there is exactly one caller, and this stays honest
// about not being a second way in.
import { useEffect, useState } from 'react';
import { api, Unauthorized } from './../api.js';

export default function NewOfficeDialog({ onClose, onOpened, create }) {
  const [lines, setLines] = useState([]);
  const [roster, setRoster] = useState([]);
  // Which desks the floor opens with. Null until the roster arrives, and
  // then every desk — a floor with all of them is the sensible default and
  // what opening one has always done.
  const [desks, setDesks] = useState(null);
  // Every skill in the catalogue, filtered down to the chosen trade below.
  const [skills, setSkills] = useState([]);
  // Which desk has its skills open. One at a time: eleven desks with their
  // skills all expanded is a wall of text nobody reads before clicking Open.
  const [showing, setShowing] = useState(null);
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
        setSkills(result.skills ?? []);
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
      const result = await create({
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
  // A skill with no trades belongs to every floor; one with trades belongs
  // only to the line of work it names. This is the same rule
  // `provision_business_agents()` applies, so the list on screen is the list
  // the desk will actually be provisioned with — not an approximation of it.
  const skillsFor = (department) => skills.filter(
    (s) => s.department === department
      && (!s.business_types || s.business_types.includes(line)),
  );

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
        <h2 className="text-base font-semibold text-slate-100">Open an office</h2>
        <p className="mt-1 text-sm text-slate-400">
          A whole floor: the desks you pick, their skills, and the payment rules —
          with its own products, shops and buyers kept apart from every other
          floor. It opens with nobody on it; give it an owner below.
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
                  const mine = skillsFor(department);
                  const open = showing === department;
                  // Two buttons in one pill rather than one nested in the
                  // other, which is not valid markup: the name toggles the
                  // desk, the count opens what it would know.
                  return (
                    <span
                      key={department}
                      className={`inline-flex items-stretch overflow-hidden rounded-full border ${
                        on
                          ? 'border-sky-700 bg-sky-950 text-sky-200'
                          : 'border-slate-700 text-slate-500'
                      }`}
                    >
                      <button
                        type="button"
                        title={`${department} — click to ${on ? 'leave off' : 'open with'} this desk`}
                        onClick={() => {
                          const next = new Set(desks);
                          if (on) next.delete(department); else next.add(department);
                          setDesks(next);
                        }}
                        className="px-2.5 py-1 text-[11px] hover:bg-slate-800/60"
                      >
                        {chosen.titles?.[department] ?? department}
                      </button>
                      <button
                        type="button"
                        aria-expanded={open}
                        title={`What the ${chosen.titles?.[department] ?? department} is asked to think about`}
                        onClick={() => setShowing(open ? null : department)}
                        className={`border-l px-1.5 font-mono text-[10px] hover:bg-slate-800/60 ${
                          on ? 'border-sky-800' : 'border-slate-700'
                        } ${open ? 'bg-slate-800 text-slate-200' : ''}`}
                      >
                        {mine.length}
                      </button>
                    </span>
                  );
                })}
              </div>

              {/* What the desk you are hovering over would actually know, for
                  this trade. Shown before the floor is opened rather than
                  after, because picking a desk you cannot see the brief of is
                  picking blind. */}
              {showing && (
                <div className="mt-2 rounded-lg border border-slate-800 bg-slate-900/60 p-2.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="text-[12px] font-medium text-slate-200">
                      {chosen.titles?.[showing] ?? showing}
                    </span>
                    <span className="font-mono text-[10px] text-slate-500">
                      {skillsFor(showing).length} skill{skillsFor(showing).length === 1 ? '' : 's'}
                      {desks.has(showing) ? '' : ' · desk is off'}
                    </span>
                  </div>
                  <ul className="mt-1.5 space-y-1.5">
                    {skillsFor(showing).map((skill) => (
                      <li key={skill.skill_key}>
                        <div className="flex flex-wrap items-baseline gap-1.5">
                          <span className="text-[12px] text-slate-300">{skill.name}</span>
                          {skill.business_types && (
                            <span className="rounded border border-amber-900 px-1 text-[9px] uppercase tracking-wide text-amber-500">
                              {chosen.label}
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] leading-snug text-slate-500">{skill.summary}</p>
                      </li>
                    ))}
                  </ul>
                  <p className="mt-2 border-t border-slate-800 pt-1.5 text-[11px] text-slate-500">
                    A skill is what the desk is asked to think about, never a
                    control. Every one of these ends the same way: a draft in
                    your queue, waiting for you to read it.
                  </p>
                </div>
              )}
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
