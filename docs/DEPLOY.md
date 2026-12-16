# Putting this online

The dashboard and the backend go to two different places, and the reason is
worth understanding before you pick anywhere to put them.

The backend holds a Postgres `LISTEN` connection and a Socket.io server open
for as long as it is running. That is what makes the floor move without a
refresh. A serverless function cannot do it — it is alive for one request —
so the backend needs a host that runs a **long-lived process**: a container,
a VM, a droplet, a box under a desk. The dashboard is a pile of static files
and goes anywhere.

## The shape of it

```
  browser ──► the dashboard                      static files
                     │
                     │  /api, /uploads, /socket.io  rewritten by vercel.json
                     ▼
              the backend                        Express + Socket.io
                     │
                     ▼
              Postgres
```

**The rewrite is load-bearing.** The session cookie is `SameSite=Lax`, so the
browser only sends it to the origin that set it. Behind the rewrite the
browser thinks the API is on the dashboard's own origin and everything works.
Point the browser straight at the backend's domain instead and sign-in appears
to succeed and then every page load is signed out again. Whatever you host the
backend on, the dashboard's host has to rewrite `/api`, `/uploads` and
`/socket.io` to it. On Vercel that is a `rewrites` block in the root
`vercel.json`, added alongside the SPA fallback rather than in place of it.
Deploying everything as one Vercel project avoids the question entirely.

## What this gets you, and what it does not

**Does:** sign-in, the floor, the desks and their skills, the Secretary's
book, the server and what the desks remember, the inbox, orders, live
sessions, the subscription card, and the approval queue — approving,
rejecting, pausing.

**Also does, with one variable:** a desk drafting, and an approved draft going
out. Point `MODEL_BASE_URL` at any endpoint that serves
`/v1/chat/completions` — a hosted provider, or an Ollama on a machine you
already own — and `backend/desks.js` runs the same claim-prompt-model-file loop
the workflows run, in this process. Approving then sends from this process too
(`backend/senders.js`): Messenger and Instagram DMs, Facebook and Instagram
posts, TikTok posts, buyer chat and listings on Shopee, Lazada and TikTok
Shop, and email if `EMAIL_API_URL`, `EMAIL_API_KEY` and `EMAIL_FROM` are set.
That is every channel the app has. A workflow still wins wherever its
`N8N_*_WEBHOOK_URL` is set, so this is the floor, not a ceiling.

**Worth knowing before you trust the marketplaces:** the Shopee, Lazada and
TikTok signers are the ones the workflows already use, checked against each
platform's own SDKs and pinned by tests — but none has ever had a request
accepted by a real Shopee, Lazada or TikTok, because nobody building this had
live seller keys. Watch the first send on a newly connected shop; a signing
mistake arrives as `error_sign`, `IncompleteSignature` or code `105000` in
that row's `last_error`.

**Does not:** taking a listing **down** on Shopee or TikTok Shop — that needs
**n8n**, and says so by name rather than looking sent. Nor the order sweep and
the other scheduled rounds: nothing on a serverless host schedules anything, so
the daily record and the marketing round need a cron somewhere else. Running
`llama3.1` locally rather than against a hosted endpoint wants several GB of
RAM, which a small instance does not have.

## Deploying the backend

Anywhere that runs a container will do. `backend/Dockerfile` is the whole
build; the app honours `PORT`, binds `0.0.0.0`, and has a health check at
`/api/health`.

```bash
docker build -t virtual-office-api ./backend
```

## One Vercel project, free, no container

The cheapest shape, and the one that needs no second account: the dashboard is
the static build and the backend is a serverless function beside it, both on one
origin.

```
vercel.json          buildCommand → frontend/dist, function → api/[...path].js
api/[...path].js     imports backend/server.js, which exports the app
package.json (root)  express, pg, cors, socket.io for the function
```

Set the project's **root directory to the repository root** — not `frontend` —
and give it the variables in the table below, plus:

| Variable | Value |
| --- | --- |
| `VITE_REALTIME` | `off` — stops the dashboard opening a socket that cannot be answered |
| `VITE_POLL_MS` | `5000` is the default; lower costs more invocations |
| `UPLOAD_DIR` | `/tmp/uploads`, because nothing else is writable |

`PUBLIC_URL` and `OAUTH_REDIRECT_BASE` are both the dashboard's own URL, which
here is also the API's — that is the point of the single origin.

**What you give up, stated plainly.** A function cannot hold a Postgres `LISTEN`
connection or a Socket.io server between requests, so there is no push: the
dashboard polls, and a draft appears within a few seconds rather than the
instant it commits. `/uploads` is not served at all, since only `/api/*` reaches
the function and the filesystem does not outlive the request — product photos
need Vercel Blob or a container. And nothing is scheduled, so the daily record
needs a cron somewhere else.

Moving to a container later changes no code: drop `VITE_REALTIME`, and the
socket connects and the polling turns itself off.

### Reaching a managed Postgres

This is the step that eats an afternoon, so it is worth two minutes now.

Managed Postgres insists on TLS, and most providers sign their certificate
with their own root rather than one Node already trusts. That makes both of
the connection strings you would naturally reach for fail, differently:

- paste the URL as the provider's copy button gives it, with no `sslmode`, and
  the connection goes out in the clear and the server hangs up;
- add `?sslmode=require`, which every guide tells you to, and node-postgres
  verifies the chain in full and throws `self-signed certificate`.

So say it in `DATABASE_SSL` instead and leave `sslmode` out of the URL:

| | |
| --- | --- |
| `DATABASE_SSL=verify` + `DATABASE_CA_CERT` | Encrypted and the database proved who it is. What to aim for. Download the provider's root certificate and pass it. |
| `DATABASE_SSL=no-verify` | Encrypted, certificate unchecked. Nobody reads it in passing, but nothing proves the far end is your database. Preflight warns, and that warning is fair. |
| `DATABASE_SSL=off` | Only for a database on the same machine or the same private network. |

An `sslmode` left in `DATABASE_URL` wins over all of this — that is you
speaking, and nothing here second-guesses it. `require` is deliberately not a
`DATABASE_SSL` value: libpq takes it to mean "encrypt, do not check" and
node-postgres takes it to mean "check in full", and a word that means both is
worse than no word.

The backend runs one `SELECT` before it opens the port, so a wrong
`DATABASE_URL` is a log line naming the thing to change rather than an app
that starts, serves the login page and answers every sign-in with a 500.
A database that is reachable but has no schema yet says so too.

### What it needs set

| Variable | What it is |
| --- | --- |
| `DATABASE_URL` | Postgres. A **direct** connection, not a transaction-mode pooler — `LISTEN/NOTIFY` needs a session. |
| `DATABASE_SSL` | `off`, `no-verify` or `verify`. Unset it is `off` for a database on the same machine and `verify` for one over a network. See below. |
| `DATABASE_CA_CERT` | The database provider's root certificate, as PEM text or as a path. Only with `verify`. |
| `CREDENTIALS_KEY` | 32 bytes, base64 or hex. Encrypts every marketplace credential a seller connects. |
| `INTERNAL_TOKEN` | Long and random. Anyone holding it can file approvals and read those credentials. |
| `PUBLIC_URL` | The **dashboard's** origin. It is written into the photo URLs a marketplace fetches. |
| `OAUTH_REDIRECT_BASE` | The dashboard's origin again — a shop-connect callback needs the session cookie. |
| `COOKIE_SECURE` | `true` behind TLS. |
| `TRUST_PROXY` | `1` when something terminates TLS in front of the app, or `secure` cookies are never set. |
| `UPLOAD_DIR` | A mounted volume. Without one, product photos die with the container — and a live marketplace listing is left pointing at nothing. |

Generate the two secrets with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"  # CREDENTIALS_KEY
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"     # INTERNAL_TOKEN
```

Keep `CREDENTIALS_KEY` somewhere you will still have in a year. Losing it means
every stored shop key has to be reconnected; changing it means the same.

### The schema

```bash
cd backend && npm run migrate        # applies database/schema.sql
cd backend && npm run migrate -- --seed   # and the two demo businesses
```

Run it once by hand, or make it part of the start command:

```
node scripts/migrate.js && node server.js
```

That second form is there because plenty of hosts give you **no shell** to run
`psql` from. It is safe on every boot for the same reason the schema can be
re-run over an existing volume: every `CREATE` is guarded and every function is
`CREATE OR REPLACE`. It is not a migration framework — no version table, no
down. It makes the database match the file.

## Pointing the dashboard at it

Only needed when the dashboard is hosted apart from the backend. There is no
committed config for this any more: there used to be a second `vercel.json`
under `frontend/` carrying placeholder rewrites, and having two of them — with
Vercel's Root Directory setting silently deciding which one applied — cost an
afternoon of a deployment that looked healthy and answered every `/api` call
with `502 DNS_HOSTNAME_NOT_FOUND`. One config, at the root.

So for a split deployment, set the rewrite on the host itself: send `/api/*`,
`/uploads/*` and `/socket.io/*` to the backend's origin. On Vercel that is a
`rewrites` block you add to the root `vercel.json`, alongside the SPA fallback
rather than in place of it.

Two things to know about hosting the dashboard separately. Rewrites generally
do **not** carry the WebSocket upgrade, so Socket.io falls back to long-polling
through the proxy — it works, it is just chattier. And if your backend host
sleeps when idle, the first sign-in after a quiet night is slow; the dashboard
says it cannot reach the API rather than hanging, so it looks worse than it is.
Load the page again.

## Standing it up where there is no shell

A serverless deployment has nowhere to run `npm run migrate` or
`scripts/create-user.js` from, so it would come up healthy and unusable: an
empty database behind a login form nobody has an account for. One call fixes
that, and can only ever be made once.

```bash
curl -X POST https://<your-deployment>/api/internal/setup \
  -H 'content-type: application/json' \
  -H "x-internal-token: $INTERNAL_TOKEN" \
  -d '{"email":"you@example.com","name":"You","role":"owner","seed":true}'
```

It applies `schema.sql` if the schema is not there, applies `seed.sql` when you
ask for `seed: true` (the two demo businesses, eleven desks each), creates the
account and returns a generated password **once**. Store it: nothing will say
it again, and a forgotten one is `scripts/reset-password.js` against the
database.

`"platform_owner": true` instead of a role makes the operator account — a
member of no floor, which is the point of it.

**It refuses once the deployment has an account**, with a 409. That is a fact
about the database rather than a switch you have to remember to turn off, so
there is nothing to disable afterwards and a token that leaks later cannot use
it. It also refuses while `INTERNAL_TOKEN` is unset or still
`dev-internal-token`, since a guard everybody knows the value of is not one.

On anything with a shell, ignore all of this and use the scripts.

## Making yourself an account

There is no sign-up page, by design. Accounts are made from the command line:

```bash
cd backend
DATABASE_URL='…' node scripts/create-user.js \
  --email you@example.com --name "You" --business BIZ_ELEC --role owner
```

Leave `--password` out and a strong one is generated and printed once. If your
host gives you no shell, run it locally against the deployed database's
external connection string.

## Check it before trusting it

```bash
cd backend && DATABASE_URL='…' CREDENTIALS_KEY='…' INTERNAL_TOKEN='…' \
  PUBLIC_URL='https://your-dashboard' node scripts/preflight.js
```

It reads the configuration and the database and prints what would stop a real
seller getting a real message out. It changes nothing and exits non-zero when
something would genuinely break.

## Or do it all on one box

If splitting it across hosts does not appeal, the whole stack — dashboard,
backend, Postgres, n8n and Ollama — comes up together with compose, which is
the setup this was actually built for:

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

Put TLS in front of it. That is the only configuration where the agents
actually work, because it is the only one with n8n and Ollama in it.
