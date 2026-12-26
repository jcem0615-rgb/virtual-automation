// The installable app: the manifest, the icons it names, and the worker.
//
// All static. The behaviour that actually matters — the worker taking
// control, the install prompt firing, the offline banner, a shortcut landing
// on the right tab — is a browser question and was answered by driving the
// built app behind the real nginx config. What this suite is for is the
// failure that browser check would not catch for months: a manifest that
// names a file nobody shipped. An install prompt with a missing icon is
// refused outright by Chrome, silently, and the only symptom is that the
// install button never appears for anybody.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, section, done } from './lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pub = path.join(root, 'frontend/public');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const manifest = JSON.parse(read('frontend/public/manifest.webmanifest'));

/** Width and height straight out of the PNG header. */
function pngSize(file) {
  const head = Buffer.alloc(24);
  const fd = fs.openSync(file, 'r');
  fs.readSync(fd, head, 0, 24, 0);
  fs.closeSync(fd);
  if (head.toString('ascii', 1, 4) !== 'PNG') return null;
  return { w: head.readUInt32BE(16), h: head.readUInt32BE(20) };
}

section('The manifest says what an installer needs to hear');
{
  check('it has a name', Boolean(manifest.name && manifest.short_name));
  check('…a scope and a start URL', Boolean(manifest.scope && manifest.start_url));
  check('…and opens as an app rather than a tab', manifest.display === 'standalone');
  check('…with a theme colour matching the shell',
    manifest.theme_color === '#0b1120' && manifest.background_color === '#0b1120');
  check('…and an id, so a changed start_url is not a second app',
    Boolean(manifest.id));
}

section('Every file the manifest names was actually shipped');
{
  // The one that bites. Chrome refuses to offer an install at all if an icon
  // 404s, and says nothing about why.
  const refs = [
    ...manifest.icons.map((i) => i.src),
    ...(manifest.screenshots ?? []).map((s) => s.src),
    ...(manifest.shortcuts ?? []).flatMap((s) => (s.icons ?? []).map((i) => i.src)),
  ];
  const unique = [...new Set(refs)];
  check('the manifest names some files', unique.length >= 5, String(unique.length));

  const missing = unique.filter((src) => !fs.existsSync(path.join(pub, src.replace(/^\//, ''))));
  check('…and every one of them is on disk', missing.length === 0, missing.join(', '));
}

section('The declared sizes are the real sizes');
{
  // A declared size that does not match the file is the other silent
  // install failure: the browser picks an icon by its declared size and then
  // scales whatever it actually got.
  const wrong = [];
  for (const entry of [...manifest.icons, ...(manifest.screenshots ?? [])]) {
    const file = path.join(pub, entry.src.replace(/^\//, ''));
    if (!fs.existsSync(file)) continue;
    const real = pngSize(file);
    if (!real) { wrong.push(`${entry.src}: not a PNG`); continue; }
    if (entry.sizes !== `${real.w}x${real.h}`) {
      wrong.push(`${entry.src}: says ${entry.sizes}, is ${real.w}x${real.h}`);
    }
  }
  check('every icon and screenshot is the size it claims', wrong.length === 0,
    wrong.join('; '));

  check('there is a 192 and a 512, which is the minimum Chrome asks for',
    manifest.icons.some((i) => i.sizes === '192x192')
      && manifest.icons.some((i) => i.sizes === '512x512'));
  check('…and a maskable one, or Android crops the square into its circle',
    manifest.icons.some((i) => String(i.purpose ?? '').includes('maskable')));
}

section('Screenshots are the right shape for where they are shown');
{
  const shots = manifest.screenshots ?? [];
  check('there are screenshots at all', shots.length >= 2, String(shots.length));
  check('…one for a desktop and one for a phone',
    shots.some((s) => s.form_factor === 'wide')
      && shots.some((s) => s.form_factor === 'narrow'));
  check('…each labelled, because the label is shown beside it',
    shots.every((s) => Boolean(s.label)));

  for (const shot of shots) {
    const [w, h] = shot.sizes.split('x').map(Number);
    const wide = w > h;
    check(`the ${shot.form_factor} screenshot is actually ${shot.form_factor}`,
      (shot.form_factor === 'wide') === wide, shot.sizes);
  }
}

section('Shortcuts go somewhere the app understands');
{
  const shortcuts = manifest.shortcuts ?? [];
  check('there are shortcuts', shortcuts.length >= 1, String(shortcuts.length));

  // A shortcut is a plain URL, so the only thing making it land anywhere is
  // App.jsx reading `?tab=`. If that is removed these quietly all open the
  // same screen.
  const app = read('frontend/src/App.jsx');
  check('the app reads ?tab= on the way in',
    /URLSearchParams\([^)]*location\.search[^)]*\)[\s\S]{0,40}\.get\('tab'\)/.test(app));

  const tabs = [...app.matchAll(/\{ key: '([a-z]+)',/g)].map((m) => m[1]);
  check('…and the tab list was found', tabs.length >= 5, tabs.join(','));

  const bad = shortcuts.filter((s) => {
    const asked = new URL(s.url, 'https://x.invalid').searchParams.get('tab');
    return !tabs.includes(asked);
  });
  check('…every shortcut names a tab that exists', bad.length === 0,
    bad.map((s) => s.url).join(', '));
  check('…and each has a short name for the small menu',
    shortcuts.every((s) => Boolean(s.short_name)));
}

section('The worker will not serve a stale queue');
{
  const sw = read('frontend/public/sw.js');
  // The rule the whole design rests on: a cached approval queue is worse
  // than no app at all.
  check('the worker refuses to cache the API', /\/api\//.test(sw) && /return;/.test(sw));
  check('…and the socket', /socket\.io/.test(sw));
  check('it claims clients, so an update reaches an open tab',
    /clients\.claim\(\)/.test(sw));
  check('it skips waiting, so the next load is the new shell',
    /skipWaiting\(\)/.test(sw));

  const version = sw.match(/const VERSION = '([^']+)'/)?.[1];
  check('it carries a version', Boolean(version), String(version));
  check('…which the caches are named after',
    sw.includes('`shell-${VERSION}`') && sw.includes('`assets-${VERSION}`'));
  check('…and old ones are deleted on activate', /caches\.delete/.test(sw));
}

section('Nothing is served out of an inline script or style');
{
  // The CSP has no `unsafe-inline`, so one inline script in index.html or one
  // `style={{…}}` in a component would be a blank page in production and
  // nowhere else.
  const html = read('frontend/index.html');
  check('index.html has no inline script',
    !/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?\S[\s\S]*?<\/script>/i.test(html));
  check('…and no inline style block', !/<style[^>]*>/i.test(html));
  check('…and links the manifest', /rel="manifest"/.test(html));
  check('…and an apple-touch-icon, which iOS uses instead of the manifest',
    /rel="apple-touch-icon"/.test(html));

  const components = fs.readdirSync(path.join(root, 'frontend/src/components'))
    .filter((f) => f.endsWith('.jsx'))
    .map((f) => `frontend/src/components/${f}`);
  const withStyle = [...components, 'frontend/src/App.jsx', 'frontend/src/Login.jsx']
    .filter((f) => /style=\{\{/.test(read(f)));
  check('no component sets an inline style attribute', withStyle.length === 0,
    withStyle.join(', '));
}

done('pwa');
