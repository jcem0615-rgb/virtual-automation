// Dashboard shell: business filter, the floor, the pending queue and the log.
// State changes arrive over the socket — fed by Postgres NOTIFY — so a change
// made by n8n or psql lands here the same as one made by a click.
//
// Where there is no socket to arrive on, the dashboard asks instead. That is
// the case on a serverless host, which has no process to hold a LISTEN
// connection open between requests, and it is also the case for the minute a
// container host spends restarting. Both end up in the same place: `connection`
// is not 'live', so the poll below runs. It is a fallback, not a second way of
// knowing things — it refetches exactly what the socket would have delivered.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { api, Unauthorized } from './api.js';
import VirtualOfficeCanvas from './components/VirtualOfficeCanvas.jsx';
import ApprovalModal from './components/ApprovalModal.jsx';
import BusinessProfile from './components/BusinessProfile.jsx';
import PasswordDialog from './components/PasswordDialog.jsx';
import Login from './Login.jsx';
import ControlRoom from './ControlRoom.jsx';
import PostsPanel from './components/PostsPanel.jsx';
import ProductsPanel from './components/ProductsPanel.jsx';
import AccountsPanel from './components/AccountsPanel.jsx';
import InboxPanel from './components/InboxPanel.jsx';
import NotesPanel from './components/NotesPanel.jsx';
import MemoryPanel from './components/MemoryPanel.jsx';
import SubscriptionCard from './components/SubscriptionCard.jsx';
import SalesPanel from './components/SalesPanel.jsx';
import LivePanel from './components/LivePanel.jsx';
import DesksPanel from './components/DesksPanel.jsx';
import AppBanners from './components/AppBanners.jsx';

// Realtime off is for a host that cannot keep a process alive. The socket is
// then never opened at all, rather than retried for ever against a port that
// will not answer, and the dashboard says 'polling' instead of lying with a
// green dot.
const REALTIME = (import.meta.env.VITE_REALTIME ?? 'on') !== 'off';
// Long enough that an idle office is nearly free, short enough that a draft
// does not sit unseen. Every tick is one request for the floor's own state.
const POLL_MS = Math.max(2000, Number(import.meta.env.VITE_POLL_MS ?? 5000));

// The phone's tab bar. Six, because that is what the app actually does, and
// the queue comes first because approving is what the app is for.
const TABS = [
  { key: 'queue', label: 'Queue', icon: 'M5 13l4 4L19 7' },
  { key: 'floor', label: 'Floor', icon: 'M3 21V8l9-5 9 5v13M9 21v-6h6v6' },
  { key: 'inbox', label: 'Inbox', icon: 'M4 5h16v11H8l-4 4V5z' },
  { key: 'sales', label: 'Sales', icon: 'M4 19h16M7 16V9m5 7V5m5 11v-4' },
  { key: 'live', label: 'Live', icon: 'M15 10l5-3v10l-5-3v-4zM3 7h12v10H3V7z' },
  { key: 'market', label: 'Market', icon: 'M4 8h16l-1 12H5L4 8zm4 0V6a4 4 0 118 0v2' },
  // The Secretary's book. Last, because approving is still what the app is
  // for — but on the bar, because a note nobody can find is not a record.
  { key: 'notes', label: 'Book', icon: 'M5 4h11l3 3v13H5V4zm3 5h8M8 13h8M8 17h5' },
];

const STATUS_PILL = {
  IDLE: 'bg-slate-800 text-slate-300',
  WORKING: 'bg-cyan-950 text-cyan-300',
  AWAITING_APPROVAL: 'bg-amber-950 text-amber-300',
  PAUSED: 'bg-red-950 text-red-300',
};

const timeOf = (value) =>
  new Date(value).toLocaleTimeString('en-PH', {
    timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });

export default function App() {
  const [user, setUser] = useState(undefined);   // undefined = still checking
  const [view, setView] = useState('auto');      // 'auto' | 'floor' for operators
  const [businessId, setBusinessId] = useState('all');
  const [businesses, setBusinesses] = useState([]);
  const [agents, setAgents] = useState([]);
  const [approvals, setApprovals] = useState([]);
  const [logs, setLogs] = useState([]);
  const [connection, setConnection] = useState(REALTIME ? 'connecting' : 'polling');
  const [selectedAgentId, setSelectedAgentId] = useState(null);
  const [error, setError] = useState(null);
  // What just happened that the screen can no longer show: closing an office
  // takes the floor out of scope, so the only trace left is what we say.
  const [note, setNote] = useState(null);
  // The change-password dialog, reachable from the header on every screen.
  const [changingPassword, setChangingPassword] = useState(false);
  // On a phone the dashboard is a set of tabs rather than one long scroll:
  // the queue is what the app is for, so that is where it opens.
  // Opens on Queue, because approving is what the app is for — unless a
  // home-screen shortcut asked for somewhere else. The manifest's shortcuts
  // are plain URLs, so this is the only thing that makes them land anywhere.
  const [tab, setTab] = useState(() => {
    const asked = new URLSearchParams(window.location.search).get('tab');
    return TABS.some((t) => t.key === asked) ? asked : 'queue';
  });
  // Bumped whenever a row anywhere in a collection changes, so the panels that
  // read their own data know to look again. The socket says which collection
  // moved; the panel refetches and gets the committed row, never a guess.
  const [changed, setChanged] = useState(0);

  const socketRef = useRef(null);
  const businessRef = useRef(businessId);
  businessRef.current = businessId;

  // A platform operator sitting in the control room is not on a floor: there
  // is no tenant state to fetch and no room to join.
  const onFloor = Boolean(user) && !(user?.isPlatformOwner && view === 'auto');

  // Any 401 means the session ended — drop to sign-in instead of showing
  // a dashboard full of stale rows.
  const signedOut = useCallback(() => {
    setUser(null);
    setAgents([]);
    setApprovals([]);
    setLogs([]);
  }, []);

  const load = useCallback(async (scopeId) => {
    try {
      const state = await api.state(scopeId);
      // A slow response for an abandoned filter must not overwrite the current one.
      if (businessRef.current !== scopeId) return;
      setBusinesses(state.businesses);
      setAgents(state.agents);
      setApprovals(state.approvals);
      setLogs(state.logs);
      setError(null);
      return state;
    } catch (err) {
      if (err instanceof Unauthorized) signedOut();
      else setError(err.message);
      return null;
    }
  }, [signedOut]);

  // Is there already a session? This runs once, before anything else loads.
  useEffect(() => {
    api.me()
      .then((me) => { setUser(me.user); setBusinesses(me.businesses); })
      .catch(() => setUser(null));
  }, []);

  useEffect(() => { if (onFloor) load(businessId); }, [onFloor, businessId, load]);

  // An account with a single business has nothing to filter — scope to it.
  useEffect(() => {
    if (businesses.length === 1 && businessId === 'all') setBusinessId(businesses[0].id);
  }, [businesses, businessId]);

  // One socket per signed-in session; the room changes with the filter.
  useEffect(() => {
    if (!onFloor || !REALTIME) return undefined;
    const socket = io(import.meta.env.VITE_API_BASE ?? '/', {
      transports: ['websocket', 'polling'],
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      setConnection('live');
      socket.emit('subscribe', { businessId: businessRef.current });
      load(businessRef.current);
    });
    socket.on('connect_error', (err) => {
      // The handshake carries the session cookie; 'unauthorized' means it lapsed.
      if (err?.message === 'unauthorized') signedOut();
      else setConnection('offline');
    });
    socket.on('disconnect', () => setConnection('offline'));
    socket.on('realtime:degraded', () => setConnection('degraded'));
    socket.on('resync', () => load(businessRef.current));

    socket.on('agent:update', (agent) => {
      setAgents((current) => {
        if (agent.deleted) return current.filter((a) => a.id !== agent.id);
        const index = current.findIndex((a) => a.id === agent.id);
        if (index === -1) return [...current, agent];
        const next = current.slice();
        next[index] = agent;
        return next;
      });
    });

    socket.on('approval:update', (approval) => {
      setApprovals((current) => {
        const without = current.filter((a) => a.id !== approval.id);
        // The queue only holds what still needs a human.
        return approval.status === 'PENDING' ? [approval, ...without] : without;
      });
    });

    socket.on('log:append', (log) => {
      setLogs((current) => [log, ...current].slice(0, 60));
    });

    // A post, a product, a conversation, an order, a payment, a live room.
    socket.on('collection:changed', () => setChanged((n) => n + 1));

    return () => { socket.close(); socketRef.current = null; };
  }, [onFloor, load, signedOut]);

  useEffect(() => {
    if (onFloor) socketRef.current?.emit('subscribe', { businessId });
  }, [onFloor, businessId]);

  // Asking, for when nothing is telling us.
  //
  // One request a tick, for the same floor state the first load fetches. The
  // panels are a different matter: each one fetches its own collection, so
  // bumping `changed` every tick would turn a quiet office into a dozen
  // requests every few seconds. Every state transition writes an action log,
  // so the newest log id is the cheap answer to "did anything happen" — and
  // the panels are only told to look again when it moves.
  const lastLogRef = useRef(undefined);
  useEffect(() => {
    if (!onFloor || connection === 'live') return undefined;
    let stopped = false;
    const tick = async () => {
      const state = await load(businessRef.current);
      if (stopped || !state) return;
      const newest = state.logs?.[0]?.id ?? null;
      if (lastLogRef.current !== undefined && newest !== lastLogRef.current) {
        setChanged((n) => n + 1);
      }
      lastLogRef.current = newest;
    };
    const timer = setInterval(tick, POLL_MS);
    return () => { stopped = true; clearInterval(timer); };
  }, [onFloor, connection, load]);

  const pendingByAgent = useMemo(() => {
    const map = new Map();
    for (const approval of approvals) {
      if (!map.has(approval.agent_id)) map.set(approval.agent_id, approval);
    }
    return map;
  }, [approvals]);

  const isOwnerHere = businessId !== 'all'
    && (user?.roles?.[businessId] ?? null) === 'owner';

  // The canvas draws one office. Every floor is laid out at the same desk
  // coordinates — that is the point of provisioning them identically — so
  // drawing two at once would stand one business's staff inside another's.
  // On the all-businesses view it shows the first floor and offers the rest.
  const floorId = businessId === 'all' ? (businesses[0]?.id ?? null) : businessId;
  const floorAgents = useMemo(
    () => agents.filter((a) => a.business_id === floorId),
    [agents, floorId],
  );

  // A phone shows one tab at a time; a wide screen shows the lot. One class
  // does both, so there is a single DOM rather than two layouts to keep in
  // step.
  const onTab = (name) => (tab === name ? 'block' : 'hidden') + ' lg:block';

  const selectedAgent = agents.find((a) => a.id === selectedAgentId) ?? null;
  const selectedApproval = selectedAgentId ? pendingByAgent.get(selectedAgentId) ?? null : null;
  const businessName = (id) => businesses.find((b) => b.id === id)?.name ?? '—';

  const act = async (fn) => {
    try {
      await fn();
    } catch (err) {
      if (err instanceof Unauthorized) { signedOut(); return; }
      setError(err.message);
      throw err;
    }
  };

  const signOut = async () => {
    await api.logout().catch(() => {});
    signedOut();
  };

  if (user === undefined) {
    return (
      <div className="flex min-h-full items-center justify-center text-sm text-slate-500">
        Checking your session…
      </div>
    );
  }
  if (user === null) {
    return <Login onSignedIn={(signedIn) => { setBusinessId('all'); setView('auto'); setUser(signedIn); }} />;
  }

  // A password somebody else chose gets you this screen and nothing else.
  // It comes before every other branch on purpose: the operator and a
  // business owner are in the same position here, and the API refuses them
  // both identically, so a dashboard that rendered first would only show
  // its own failed requests.
  if (user.mustChangePassword) {
    return (
      <div className="flex min-h-full items-center justify-center bg-slate-950 p-4">
        <div className="w-full max-w-sm text-center">
          <h1 className="text-lg font-semibold text-slate-100">
            Set your own password
          </h1>
          <p className="mt-2 text-sm text-slate-400">
            You were given a temporary one. Choose your own before going on —
            whoever handed it over knows it, and until this is done the rest
            of the dashboard is closed to you.
          </p>
        </div>
        <PasswordDialog
          email={user.email}
          forced
          onClose={() => window.location.reload()}
          /* A reload rather than clearing the flag in state: while the
             password was temporary every request was refused, so the app
             holds no businesses, no agents and no queue. Flipping one
             boolean would render a dashboard with nothing in it and a "no
             office is open for you" that is not true. */
          onChanged={() => {}}
        />
      </div>
    );
  }

  // A platform operator lands in the control room. They only reach a floor if
  // some business has actually granted them an account on it.
  // Suspending a business removes it from its own people's scope, so an
  // account can legitimately end up with nowhere to go.
  if (businesses.length === 0 && !user.isPlatformOwner) {
    return (
      <div className="flex min-h-full items-center justify-center bg-slate-950 p-6">
        <div className="max-w-sm text-center">
          <h1 className="text-lg font-semibold text-slate-100">
            {note ? 'That office is shut' : 'No office is open for you'}
          </h1>
          {/* An owner who just closed their only floor lands here, and this
              is the one place left to tell them what happened — the dashboard
              that would have said it is the thing they closed. Without this
              they get a bare "no office" screen a second after clicking, which
              reads like something went wrong rather than like it worked. */}
          <p className="mt-2 text-sm text-slate-400">
            {note ?? 'This account is not on an active business right now. Whoever runs '
              + 'your Virtual Office can restore it or grant you access.'}
          </p>
          <button
            onClick={signOut}
            className="mt-5 rounded-lg border border-slate-700 px-4 py-2 text-sm text-slate-300 hover:bg-slate-800"
          >
            Sign out
          </button>
        </div>
      </div>
    );
  }

  if (user.isPlatformOwner && view === 'auto') {
    return (
      <ControlRoom
        user={user}
        floors={businesses}
        onEnterFloor={(id) => { setBusinessId(id); setView('floor'); }}
        onSignOut={signOut}
      />
    );
  }

  return (
    <div className="min-h-full bg-slate-950">
      <header
        className="sticky top-0 z-30 border-b border-slate-800 bg-slate-950/95 backdrop-blur pt-[env(safe-area-inset-top)]"
      >
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-2 px-3 py-2 sm:gap-4 sm:px-4 sm:py-3">
          <h1 className="shrink-0 text-base font-semibold text-slate-100 sm:text-lg">
            {/* On a phone the title is the icon-sized part of the bar. */}
            <span className="sm:hidden">VO</span>
            <span className="hidden sm:inline">Virtual Office</span>
          </h1>

          <label className="flex min-w-0 flex-1 items-center gap-2 text-sm text-slate-400 sm:flex-none">
            <span className="hidden sm:inline">Business</span>
            <select
              id="biz"
              value={businessId}
              onChange={(e) => {
                setSelectedAgentId(null);
                setBusinessId(e.target.value);
              }}
              className="min-w-0 flex-1 truncate rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 text-sm text-slate-100 outline-none focus:border-sky-500 sm:flex-none sm:px-3"
            >
              {businesses.length > 1 && <option value="all">All businesses</option>}
              {businesses.map((b) => (
                <option key={b.id} value={b.id}>{b.name}</option>
              ))}
            </select>
          </label>

          <span className="hidden flex-1 sm:block" />

          <span className="flex shrink-0 items-center gap-2 text-xs text-slate-400">
            <span
              className={`h-2 w-2 rounded-full ${
                connection === 'live' ? 'bg-emerald-400'
                  : connection === 'degraded' ? 'bg-amber-400' : 'bg-red-500'
              }`}
              title={connection}
            />
            <span className="hidden sm:inline">
              {connection === 'live' ? 'realtime' : connection}
            </span>
          </span>
          {/* The count is the whole point of the bar on a phone, so it stays —
              just the word goes. */}
          <span className="shrink-0 rounded-full bg-amber-950 px-2 py-1 text-xs text-amber-300 sm:px-3">
            {approvals.length}
            <span className="hidden sm:inline"> awaiting approval</span>
          </span>
          {user.isPlatformOwner && (
            <button
              onClick={() => setView('auto')}
              className="shrink-0 rounded-lg border border-amber-900 px-2 py-1.5 text-xs text-amber-300 hover:bg-amber-950/50 sm:px-3"
            >
              <span className="sm:hidden">CR</span>
              <span className="hidden sm:inline">Control Room</span>
            </button>
          )}
          <span className="hidden text-xs text-slate-500 lg:inline">{user.email}</span>
          <button
            onClick={() => setChangingPassword(true)}
            className="shrink-0 rounded-lg border border-slate-700 px-2 py-1.5 text-xs text-slate-300 hover:bg-slate-800 sm:px-3"
          >
            <span className="sm:hidden">PW</span>
            <span className="hidden sm:inline">Password</span>
          </button>
          <button
            onClick={signOut}
            className="shrink-0 rounded-lg border border-slate-700 px-2 py-1.5 text-xs text-slate-300 hover:bg-slate-800 sm:px-3"
          >
            <span className="sm:hidden">Out</span>
            <span className="hidden sm:inline">Sign out</span>
          </button>
        </div>
      </header>

      {/* Offline, a newer version, an offer to install. One strip rather than
          three dialogs: none of them is worth interrupting an approval for. */}
      <AppBanners />

      {error && (
        <p className="mx-auto max-w-7xl px-4 pt-3 text-sm text-red-300">{error}</p>
      )}
      {note && (
        <p className="mx-auto flex max-w-7xl items-start justify-between gap-3 px-4 pt-3 text-sm text-amber-200">
          <span>{note}</span>
          <button
            type="button"
            onClick={() => setNote(null)}
            className="shrink-0 text-xs text-slate-500 underline"
          >
            Dismiss
          </button>
        </p>
      )}

      {/* grid-cols-1 matters: an implicit `auto` column sizes to its content,
          so the canvas's own measured width would hold the column open and the
          page could never narrow again. */}
      <main
        className="mx-auto grid max-w-7xl grid-cols-1 gap-4 px-3 py-3 sm:px-4 sm:py-4 lg:grid-cols-[minmax(0,1fr)_340px] pb-[calc(env(safe-area-inset-bottom)+72px)]"
      >
        <section className="min-w-0 space-y-4">
          <div className={`min-w-0 space-y-2 ${onTab('floor')}`}>
            {/* Whose floor this is: the name, the trade it was opened for and
                who answers for it. Only when one office is showing — on the
                all-businesses view there is no single profile to print. */}
            {businessId !== 'all' && (
              <BusinessProfile
                business={businesses.find((b) => b.id === businessId) ?? null}
                isOwner={isOwnerHere}
                onClosed={(result) => {
                  // The floor has left this account's scope, so there is
                  // nothing here to refresh towards — everything is re-read
                  // from the server rather than patched, and the socket is
                  // already gone because the server dropped it. An account
                  // whose only floor this was lands on the "no active
                  // business" screen App renders below, which is the honest
                  // place to be.
                  setNote(result?.note ?? null);
                  setSelectedAgentId(null);
                  setBusinessId('all');
                  api.me()
                    .then((me) => { setUser(me.user); setBusinesses(me.businesses); })
                    .catch(() => {});
                }}
              />
            )}
            {businessId === 'all' && businesses.length > 1 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs text-slate-500">Floor</span>
                {businesses.map((b) => (
                  <button
                    key={b.id}
                    onClick={() => { setSelectedAgentId(null); setBusinessId(b.id); }}
                    className={`rounded-full border px-2.5 py-1 text-[11px] ${
                      b.id === floorId
                        ? 'border-sky-700 bg-sky-950 text-sky-300'
                        : 'border-slate-700 text-slate-400 hover:bg-slate-800'
                    }`}
                  >
                    {b.name}
                  </button>
                ))}
                <span className="text-[11px] text-slate-600">
                  one office at a time — the queue below covers all of them
                </span>
              </div>
            )}
            <VirtualOfficeCanvas
              agents={floorAgents}
              floor={businesses.find((b) => b.id === floorId) ?? null}
              onSelectAgent={(a) => setSelectedAgentId(a.id)}
            />
          </div>

          <div className={onTab('notes')}>
            <NotesPanel
              businessId={businessId}
              refreshKey={changed}
              isOwner={isOwnerHere}
              onSignedOut={signedOut}
            />
          </div>

          <div className={onTab('inbox')}>
            <InboxPanel
              businessId={businessId}
              refreshKey={changed}
              isOwner={isOwnerHere}
              /* The floor's desks, so a customer can be handed to one by
                 name rather than by uuid. Scoped to the open office. */
              agents={floorAgents}
              onSignedOut={signedOut}
            />
          </div>

          <div className={onTab('market')}>
            <PostsPanel
              businessId={businessId}
              refreshKey={logs[0]?.id ?? 0}
              onSignedOut={signedOut}
            />
          </div>

          {/* Products, shops, sales and a live stream only make sense inside
              one business, so they are hidden on the all-businesses view. */}
          {businessId !== 'all' && (
            <>
              <div className={onTab('sales')}>
                <SalesPanel
                  businessId={businessId}
                  isOwner={isOwnerHere}
                  refreshKey={changed}
                  onSignedOut={signedOut}
                />
              </div>
              <div className={onTab('live')}>
                <LivePanel
                  businessId={businessId}
                  isOwner={isOwnerHere}
                  refreshKey={changed}
                  onSignedOut={signedOut}
                />
              </div>
              <div className={`space-y-4 ${onTab('market')}`}>
                <ProductsPanel
                  businessId={businessId}
                  isOwner={isOwnerHere}
                  onSignedOut={signedOut}
                />
                <AccountsPanel
                  businessId={businessId}
                  isOwner={isOwnerHere}
                  onSignedOut={signedOut}
                />
              </div>
              <div className={onTab('floor')}>
                <DesksPanel
                  businessId={businessId}
                  isOwner={isOwnerHere}
                  refreshKey={changed}
                  onSignedOut={signedOut}
                  onChanged={() => load(businessId)}
                />
              </div>
              <div className={onTab('floor')}>
                <SubscriptionCard
                  businessId={businessId}
                  isOwner={isOwnerHere}
                  refreshKey={changed}
                  onSignedOut={signedOut}
                />
              </div>
              <div className={onTab('floor')}>
                <MemoryPanel
                  businessId={businessId}
                  agents={agents}
                  refreshKey={changed}
                  isOwner={isOwnerHere}
                  onSignedOut={signedOut}
                />
              </div>
            </>
          )}

          <div className={`grid gap-2 sm:grid-cols-2 xl:grid-cols-3 ${onTab('floor')}`}>
            {agents.map((agent) => (
              <button
                key={agent.id}
                onClick={() => setSelectedAgentId(agent.id)}
                className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900 p-3 text-left hover:border-slate-600"
              >
                <span className="min-w-0">
                  <span className="block truncate text-sm text-slate-100">{agent.name}</span>
                  <span className="block font-mono text-xs text-slate-500">
                    {agent.department}
                    {businessId === 'all' && ` · ${businessName(agent.business_id)}`}
                  </span>
                </span>
                <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] ${STATUS_PILL[agent.status]}`}>
                  {agent.status.replace('_', ' ').toLowerCase()}
                </span>
              </button>
            ))}
          </div>
        </section>

        <aside className={`space-y-4 ${onTab('queue')}`}>
          <div className="rounded-xl border border-slate-800 bg-slate-900">
            <h2 className="border-b border-slate-800 px-4 py-3 text-sm font-medium text-slate-200">
              Pending approvals
            </h2>
            {approvals.length === 0 ? (
              <p className="p-4 text-sm text-slate-500">
                Nothing waiting. Drafts land here the moment an agent files one.
              </p>
            ) : (
              <ul className="divide-y divide-slate-800">
                {approvals.map((approval) => (
                  <li key={approval.id}>
                    <button
                      onClick={() => setSelectedAgentId(approval.agent_id)}
                      className="w-full px-4 py-3 text-left hover:bg-slate-800/60"
                    >
                      <p className="truncate text-sm text-slate-100">
                        {approval.payload_json?.title ?? 'Draft'}
                      </p>
                      <p className="font-mono text-xs text-slate-500">
                        {approval.agent_department} · {approval.agent_name} · {timeOf(approval.created_at)}
                      </p>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="rounded-xl border border-slate-800 bg-slate-900">
            <h2 className="border-b border-slate-800 px-4 py-3 text-sm font-medium text-slate-200">
              Activity
            </h2>
            <ul className="max-h-80 divide-y divide-slate-800 overflow-y-auto">
              {logs.map((log) => (
                <li key={log.id} className="px-4 py-2 text-xs">
                  <span className="font-mono text-slate-400">{log.action}</span>
                  <span className="text-slate-600"> · {log.agent_name ?? 'system'}</span>
                  <span className="float-right text-slate-600">{timeOf(log.created_at)}</span>
                </li>
              ))}
              {logs.length === 0 && (
                <li className="px-4 py-3 text-sm text-slate-500">No activity yet.</li>
              )}
            </ul>
          </div>
        </aside>
      </main>

      {/* The tab bar. Phone only — a wide screen shows every section at once,
          so there is nothing to switch between. */}
      <nav
        className="fixed inset-x-0 bottom-0 z-30 border-t border-slate-800 bg-slate-950/95 backdrop-blur lg:hidden pb-[env(safe-area-inset-bottom)]"
      >
        <div className="flex">
          {TABS.map((item) => {
            const active = tab === item.key;
            const badge = item.key === 'queue' ? approvals.length : 0;
            return (
              <button
                key={item.key}
                onClick={() => { setTab(item.key); window.scrollTo(0, 0); }}
                aria-current={active ? 'page' : undefined}
                className={`relative flex flex-1 flex-col items-center gap-0.5 py-2 text-[10px] ${
                  active ? 'text-sky-300' : 'text-slate-500'
                }`}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
                     strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"
                     className="h-5 w-5" aria-hidden="true">
                  <path d={item.icon} />
                </svg>
                {item.label}
                {badge > 0 && (
                  <span className="absolute right-[18%] top-1 min-w-[15px] rounded-full bg-amber-500 px-1 text-[9px] font-semibold leading-[15px] text-slate-950">
                    {badge > 9 ? '9+' : badge}
                  </span>
                )}
                {active && (
                  <span className="absolute inset-x-4 top-0 h-0.5 rounded-full bg-sky-400" />
                )}
              </button>
            );
          })}
        </div>
      </nav>

      {changingPassword && (
        <PasswordDialog
          email={user.email}
          onClose={() => setChangingPassword(false)}
        />
      )}

      {selectedAgent && (
        <ApprovalModal
          agent={selectedAgent}
          approval={selectedApproval}
          onClose={() => setSelectedAgentId(null)}
          onSignedOut={signedOut}
          canPause={(user.roles?.[selectedAgent.business_id] ?? null) === 'owner'}
          onApprove={(id) => act(() => api.approve(id))}
          onReject={(id, feedback, remember) => act(() => api.reject(id, feedback, remember))}
          onKill={(agentId, resume) => act(() => api.kill(agentId, resume))}
          onToggleSkill={(agentId, key, enabled) => act(async () => {
            const result = await api.setSkill(agentId, key, enabled);
            // The socket carries the agent row back too, but update now so the
            // switch does not sit there looking unmoved.
            setAgents((current) => current.map((a) => (a.id === agentId ? result.agent : a)));
          })}
          onRemoveDesk={(agentId) => act(async () => {
            await api.removeDesk(agentId);
            // The trigger broadcasts the removal too; dropping it now stops
            // the floor showing a desk that has just gone.
            setAgents((current) => current.filter((a) => a.id !== agentId));
            setChanged((n) => n + 1);
          })}
        />
      )}
    </div>
  );
}
