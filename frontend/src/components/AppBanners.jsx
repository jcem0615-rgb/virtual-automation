// The three things the app has to say about itself: you are offline, there
// is a newer version, and this can be installed.
//
// One strip under the header rather than three dialogs, because none of them
// is worth interrupting somebody mid-approval for. They are stacked in the
// order they matter: being offline changes whether anything on screen is
// true, a pending update means it might be out of date, and installing is
// merely nice.
import { useInstallPrompt, useAppUpdate, useOnline } from '../pwa.js';

function Bar({ tone, children }) {
  const tones = {
    warn: 'border-amber-500/40 bg-amber-500/10 text-amber-200',
    info: 'border-sky-500/40 bg-sky-500/10 text-sky-200',
    calm: 'border-slate-700 bg-slate-900/80 text-slate-300',
  };
  return (
    <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2 text-xs sm:px-4 ${tones[tone]}`}>
      {children}
    </div>
  );
}

const Action = ({ onClick, children, subtle }) => (
  <button
    type="button"
    onClick={onClick}
    className={subtle
      ? 'underline decoration-dotted underline-offset-2 opacity-80 hover:opacity-100'
      : 'rounded border border-current/40 px-2 py-0.5 font-medium hover:bg-white/10'}
  >
    {children}
  </button>
);

export default function AppBanners() {
  const online = useOnline();
  const { updateReady, applyUpdate } = useAppUpdate();
  const { canInstall, iosHint, install, dismiss } = useInstallPrompt();

  return (
    <>
      {!online && (
        <Bar tone="warn">
          <span aria-hidden>●</span>
          <span>
            <strong className="font-semibold">You are offline.</strong>{' '}
            Nothing on this screen is being refreshed, and approving will not
            reach anyone until the connection is back.
          </span>
        </Bar>
      )}

      {updateReady && (
        <Bar tone="info">
          <span>A newer version of the dashboard is ready.</span>
          <Action onClick={applyUpdate}>Reload</Action>
          <span className="opacity-70">Nothing in the queue is lost by reloading.</span>
        </Bar>
      )}

      {canInstall && (
        <Bar tone="calm">
          <span>Install Virtual Office to open it from your home screen.</span>
          <Action onClick={install}>Install</Action>
          <Action subtle onClick={dismiss}>Not now</Action>
        </Bar>
      )}

      {iosHint && (
        <Bar tone="calm">
          <span>
            To install: tap <strong className="font-semibold">Share</strong>,
            then <strong className="font-semibold">Add to Home Screen</strong>.
          </span>
          <Action subtle onClick={dismiss}>Not now</Action>
        </Bar>
      )}
    </>
  );
}
