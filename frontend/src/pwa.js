// Installing the app, updating it, and knowing when there is no network.
//
// The dashboard is a live view of a database, which decides the shape of all
// three of these. An installed app that opens to a stale approval queue is
// worse than one that will not open, so nothing here caches anything the API
// said — the worker only holds the shell — and the honest states are "this is
// yesterday's app, reload" and "you are offline", both of which this says out
// loud rather than showing an empty queue that looks like a quiet morning.
import { useCallback, useEffect, useState } from 'react';

/** Running from the home screen rather than a browser tab. */
export function isInstalled() {
  return window.matchMedia?.('(display-mode: standalone)').matches
    || window.navigator.standalone === true;      // iOS reports it here
}

/** iOS has no install event at all, so it needs words instead of a button. */
export function isIosSafari() {
  const ua = window.navigator.userAgent;
  const ios = /iPad|iPhone|iPod/.test(ua)
    // iPadOS 13+ claims to be a Mac; the touch points give it away.
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return ios && /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua);
}

const DISMISSED = 'vo:install-dismissed';

/**
 * Offer to install, on the browsers that let an app ask.
 *
 * Chrome and Edge fire `beforeinstallprompt` and let the page hold on to it
 * and call `prompt()` later, which is the whole mechanism — there is no way
 * to ask without having caught that event first. Safari fires nothing, so
 * `iosHint` is true there and the caller shows the Share-sheet instructions
 * instead of a button that could not work.
 *
 * A dismissal is remembered, because an install bar that comes back every
 * visit is an advert rather than an offer.
 */
export function useInstallPrompt() {
  const [deferred, setDeferred] = useState(null);
  const [installed, setInstalled] = useState(isInstalled);
  const [dismissed, setDismissed] = useState(
    () => localStorage.getItem(DISMISSED) === 'yes',
  );

  useEffect(() => {
    const onPrompt = (event) => {
      // Without this Chrome shows its own mini-infobar and the page never
      // gets to choose the moment.
      event.preventDefault();
      setDeferred(event);
    };
    const onInstalled = () => { setInstalled(true); setDeferred(null); };
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  const install = useCallback(async () => {
    if (!deferred) return false;
    deferred.prompt();
    const { outcome } = await deferred.userChoice;
    // The event is single-use: once prompted it cannot be prompted again,
    // so holding on to it would give us a button that silently does nothing.
    setDeferred(null);
    return outcome === 'accepted';
  }, [deferred]);

  const dismiss = useCallback(() => {
    localStorage.setItem(DISMISSED, 'yes');
    setDismissed(true);
  }, []);

  const iosHint = !installed && !dismissed && isIosSafari();

  return {
    canInstall: Boolean(deferred) && !installed && !dismissed,
    iosHint,
    installed,
    install,
    dismiss,
  };
}

/**
 * Notice that a new version of the app has been deployed.
 *
 * The worker calls `skipWaiting()` so the *next* load is always the new
 * shell, but the page that is already open goes on running the JavaScript it
 * started with — which is exactly the window in which the dashboard and the
 * API can disagree about what a route returns. `controllerchange` is the
 * moment that gap opens, so that is when the reload is offered.
 *
 * Offered, not forced: this app's main screen is a queue of things somebody
 * is in the middle of reading, and reloading it out from under them to save
 * them a click is a poor trade.
 */
export function useAppUpdate() {
  const [updateReady, setUpdateReady] = useState(false);

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return undefined;

    // The worker calls `clients.claim()`, which fires `controllerchange` on
    // the very first registration too — so a first-time visitor would be
    // told their brand-new app was out of date. Having had a controller when
    // this page loaded is what distinguishes an update from an arrival.
    const hadController = Boolean(navigator.serviceWorker.controller);
    const onChange = () => { if (hadController) setUpdateReady(true); };
    navigator.serviceWorker.addEventListener('controllerchange', onChange);

    // A worker that was already waiting when this tab opened never fires
    // controllerchange, so ask once on the way in.
    navigator.serviceWorker.getRegistration().then((reg) => {
      if (reg?.waiting && navigator.serviceWorker.controller) setUpdateReady(true);
    }).catch(() => {});

    return () => navigator.serviceWorker.removeEventListener('controllerchange', onChange);
  }, []);

  return { updateReady, applyUpdate: () => window.location.reload() };
}

/**
 * Online, as far as the browser knows.
 *
 * `navigator.onLine` is weak evidence — it means an interface is up, not that
 * anything can be reached — so this is only used to explain a failure the app
 * has already had, never to decide whether to try. The app always tries.
 */
export function useOnline() {
  const [online, setOnline] = useState(() => navigator.onLine !== false);

  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
    };
  }, []);

  return online;
}
