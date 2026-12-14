// The whole backend, as one serverless function.
//
// Vercel sends every /api/* request here — the catch-all name is what keeps
// the original path on `req.url`, which matters because the Express app
// already mounts its routes at /api/… and would not recognise a rewritten one.
//
// `backend/server.js` sees `process.env.VERCEL` and exports the app instead of
// opening a port, so this is the same code the container runs, not a copy of
// it. What is missing here is the part a function cannot hold between
// requests: the Postgres LISTEN connection and the Socket.io server. The
// dashboard notices and polls instead.
import app from '../backend/server.js';

export default app;
