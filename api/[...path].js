// The whole backend, as one serverless function.
//
// Two things here are not obvious and both cost a day to find.
//
// The filename is a catch-all because the Express app mounts its routes at
// /api/… and has to see the original path. But outside Next.js, Vercel does
// NOT route /api/anything to a bracketed file on its own — their own Gatsby
// docs show the rewrite you have to add — so `vercel.json` sends /api/(.*)
// here explicitly, ahead of the SPA catch-all. Without that rewrite the build
// succeeds, this function is created, and every /api call is answered by
// index.html instead, which looks exactly like a backend that is not deployed.
//
// And a catch-all hands the matched segments back as repeated `path` query
// parameters rather than as the path, so `req.url` can arrive as
// `/api/[...path]?path=auth&path=login`. Express would match none of its
// routes against that. Rebuilding the path below is a no-op when Vercel has
// already preserved it, so this is safe either way rather than a bet on
// which behaviour we get.
import app from '../backend/server.js';

export default function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const segments = url.searchParams.getAll('path');
  if (segments.length) {
    url.searchParams.delete('path');
    const query = url.searchParams.toString();
    req.url = `/api/${segments.join('/')}${query ? `?${query}` : ''}`;
  }
  return app(req, res);
}
