# Virtual Office — project guide for Claude Code

Multi-tenant, self-hosted AI "virtual office". Autonomous agents (one per department per
business) draft work through n8n + a local Ollama model, and a human approves it in the
dashboard before it reaches a customer. The original brief is in `docs/BLUEPRINT.md`.

**The one exception, and read it before changing anything near the inbox.** An owner can
switch on `reply_rules.auto_reply` for a chat channel, and then the CRM desk answers buyers
on it without anybody reading the reply first. It is off on every channel until someone
turns it on, it covers inbox replies and nothing else, and even on it only covers a draft
that passed the screen in `screenReply()` — everything else still waits in the queue as
before. So the promise this app makes is no longer "nothing reaches a customer unread"; it
is "nothing reaches a customer unread unless its owner said so, for that channel, and the
reply promised nothing". Do not quietly widen that to another kind of outbound work.

## Layout

| Path | What it is |
| --- | --- |
| `database/schema.sql` | Tables, multi-tenant indexes, NOTIFY triggers. Idempotent. |
| `database/seed.sql` | Two businesses (`BIZ_ELEC`, `BIZ_ITSOL`), eleven agents each. |
| `backend/server.js` | Express + Socket.io. REST for the UI and n8n, realtime fan-out. |
| `backend/db.js` | pg pool, `tx()` helper, reconnecting LISTEN client. |
| `backend/auth.js` | scrypt passwords, Postgres-backed sessions, tenant scope. |
| `backend/secrets.js` | AES-256-GCM for marketplace credentials. Never serves a value. |
| `backend/security.js` | The headers a browser is told to enforce. One source for three servers. |
| `backend/retention.js` | What is kept, for how long, and the sweep that enforces it. |
| `backend/oauth.js` | Connecting a shop by authorising on the marketplace. |
| `backend/commerce.js` | The inbox, orders, payments and payouts. |
| `backend/uploads.js` | Product photos off the device, and the folder they are served from. |
| `backend/live.js` | Live selling: the basket, the monitor, the claims. |
| `backend/business-lines.js` | The trades a floor can be opened for. |
| `backend/notes.js` | The Secretary's book. Internal only — nothing here is sent. |
| `backend/customers.js` | The person on the other end: their history, and whose they are. |
| `backend/memory.js` | The office server: what each desk remembers between runs. |
| `backend/setup.js` | Standing up a deployment that has no shell. Once, and never again. |
| `backend/model.js` | The one call to a language model. OpenAI-shaped, so Ollama too. |
| `backend/desks.js` | A desk doing a job in-process, when there is no n8n to do it. |
| `backend/senders.js` | Getting an approved thing out, when there is no n8n to send it. |
| `tests/` | 654 checks against a real Postgres. `./up.sh` runs the lot. |
| `backend/scripts/` | `create-user.js`, `reset-password.js`, `transfer-owner.js`, `preflight.js`, `sync-headers.js`, `write-data-policy.js`. There is no sign-up page. |
| `frontend/src/Login.jsx` | Email + password form. |
| `frontend/src/ControlRoom.jsx` | Platform operator's portal. Activity only, never content. |
| `frontend/src/components/PostsPanel.jsx` | Social posts, per-platform filter, editing. |
| `frontend/src/components/ProductsPanel.jsx` | Catalogue, and which shops carry each item. |
| `frontend/src/components/AccountsPanel.jsx` | Connected seller accounts, one per shop. |
| `frontend/src/components/InboxPanel.jsx` | Buyer conversations. No calls: these platforms have none. |
| `frontend/src/components/CustomersView.jsx` | The same inbox by person: one history, and who handles them. |
| `frontend/src/components/AgentHistory.jsx` | A desk's own record: what it filed, and what became of it. |
| `frontend/src/components/SalesPanel.jsx` | Orders, the money behind them, and the floor's rules. |
| `frontend/src/components/LivePanel.jsx` | The yellow basket, the monitor, live claims. |
| `frontend/src/components/NewOfficeDialog.jsx` | Opening a floor: the trade, its desks and their skills. Operator-only. |
| `frontend/src/components/BusinessProfile.jsx` | Whose office this is: name, line, owner — and the owner's two doors out. |
| `frontend/src/components/DesksPanel.jsx` | Which desks the floor has, and which it could have back. |
| `frontend/src/components/NotesPanel.jsx` | The book: notes, minutes, handovers, the daily record. |
| `frontend/src/components/MemoryPanel.jsx` | The server: what the desks have learnt, and the cap. |
| `frontend/src/components/ForgotDialog.jsx` | "I cannot get in": an ID, to one person, deleted when they decide. |
| `frontend/src/components/PasswordDialog.jsx` | Changing your own password. The only way to, on a host with no shell. |
| `frontend/src/components/SubscriptionCard.jsx` | What this floor pays. Owner-only; read-only. |
| `frontend/public/` | PWA manifest, service worker, icons and install screenshots. |
| `frontend/src/pwa.js` | Installing, updating, and knowing there is no network. |
| `frontend/src/components/AppBanners.jsx` | Offline, a newer version, an offer to install. |
| `frontend/nginx.conf` | The container's dashboard, and `security-headers.conf` beside it. |
| `docs/DATA.md` | What this deployment holds. Generated from the policy. |
| `frontend/src/App.jsx` | Header filter, pending list, state, socket wiring. |
| `frontend/src/components/VirtualOfficeCanvas.jsx` | Phaser scene (office floor, avatars). |
| `frontend/src/components/ApprovalModal.jsx` | Approve / Reject / Emergency Pause. |
| `workflows/workflow_sales_lead.json` | Lead → checkout → Ollama → approval. |
| `workflows/workflow_messenger_inbound.json` | Meta webhook → inbox thread → CRM agent → sent or filed. |
| `workflows/workflow_approval_dispatch.json` | Approved → the real channel sender. |
| `workflows/workflow_post_sync.json` | Approved post → posts or edits each platform copy. |
| `workflows/workflow_marketing_post.json` | Marketing writes a promo → approval → the page. |
| `workflows/workflow_product_sync.json` | Approved listing → Shopee, Lazada, TikTok Shop. |
| `workflows/workflow_marketplace_chat.json` | Buyer chat in → CRM draft → sent or filed → reply out. |
| `workflows/workflow_order_sync.json` | Orders, payouts, and the collector's unpaid round. |
| `workflows/workflow_live_monitor.json` | Basket pinning, the room's numbers, comment claims. |
| `api/[...path].js` | The backend as one serverless function. Imports the same `server.js`. |
| `vercel.json`, root `package.json` | The single-origin deployment: dashboard built, function beside it. |
| `docker-compose.yml` | postgres, ollama, n8n, backend, frontend on one network. |
| `docker-compose.agents.yml` | Only n8n + Ollama + a tunnel, for a dashboard hosted elsewhere. |
| `docker-compose.prod.yml` | Overlay for a deployment that is reachable online. |

## Commands

```bash
docker compose up -d --build                      # whole stack
docker compose exec ollama ollama pull llama3.1   # first run only
docker compose logs -f backend

# Accounts. Nobody can sign in until you make the first one.
# --business is required: a code, NONE for no access, or ALL for every floor.
docker compose exec backend node scripts/create-user.js \
  --email you@example.com --name "You" --business BIZ_ELEC --role owner

# You, as the person running the deployment. Watches every floor, is a
# member of none — so it can open businesses but cannot read their work.
docker compose exec backend node scripts/create-user.js \
  --email boss@example.com --name "You" --platform-owner

# Deployed, with only the dashboard published (put TLS in front of it):
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build

cd backend  && npm install && npm run dev         # backend alone (needs DATABASE_URL)
cd frontend && npm install && npm run dev         # dashboard on :5173, proxies to :4000
cd frontend && npm run build                      # must pass before calling UI work done
```

Schema changes do not re-apply to an existing volume. Either run the SQL by hand
(`docker compose exec -T postgres psql -U office -d virtual_office < database/schema.sql`)
or reset with `docker compose down -v`.

**The suites are in `tests/`.** `cd tests && ./up.sh` runs all 654 checks: it stands up
its own Postgres on 5433, applies the schema and seed, starts the backend against mock
platforms and runs each suite. `./up.sh gate.mjs` runs one. `tests/README.md` says what
each covers and, as importantly, what they do not prove.

Verify backend changes against a real Postgres, not mocks — the realtime path depends on
triggers, and that is what the harness gives you. Nothing of ours is mocked; the only
things stood in for are the outside world.

## How data flows

1. A lead hits the n8n webhook `POST /webhook/sales-lead`.
2. n8n calls `POST /api/internal/agents/checkout` → agent becomes `WORKING`
   (HTTP 423 if the agent is `PAUSED`, which aborts the run).
   A Facebook or Instagram message takes the same path through
   `workflow_messenger_inbound.json`, which files the message as an inbox
   conversation first and then claims the `CRM` desk. A marketplace chat does
   the same through `workflow_marketplace_chat.json`, so all five chat channels
   reach the desk by one route and show up in one inbox.
   Checkout answers with the desk's enabled **skills** and its **memory** —
   what it has learnt on this floor, capped at `MEMORY_LIMIT`. Skills are what
   the desk can do; memory is what it knows about this particular business.
3. n8n asks Ollama for a draft, then `POST /api/internal/approvals` → row is `PENDING`,
   agent becomes `AWAITING_APPROVAL`.
4. Postgres triggers `NOTIFY`; `server.js` re-reads the row and emits to Socket.io rooms.
5. A signed-in human clicks the avatar and approves or rejects:
   - `APPROVE_TASK` → row `APPROVED`, backend calls the n8n dispatch webhook.
   - `REJECT_TASK` → row `REJECTED` with feedback, backend re-calls the lead webhook with
     `feedback` + `previous_draft` so the model revises — and, unless the reviewer
     unticked it, writes that feedback to the desk's memory as a `correction`, so the
     same no does not have to be given twice.
   - `KILL_SWITCH` → agent `PAUSED` (or resumed with `resume: true`).

## Rules that must keep holding

- **The database is the source of truth.** Never emit a socket event for a state change
  directly; write the row and let the trigger → LISTEN path broadcast it. That way changes
  made by n8n, psql, or a second backend instance all reach the UI.
- **Tenant isolation.** Every query that returns operational rows takes a `business_id`
  filter through `businessClause()`, and the ids it filters on come from `scopeFor(user, …)`
  — the signed-in account's memberships — never straight from the request. A socket joins
  one room per business its user belongs to (`biz:<uuid>`); there is no global room, and
  nothing is emitted except through `broadcast(businessId, …)`.
- **Taking access away has to close the socket, because only REST closes itself.**
  `resolveSession()` re-reads `user_businesses` on every request, so a revoked grant is
  gone from the next REST call without anybody doing anything — that part is free. A
  socket is not: `io.use()` resolves its user **once at connect** and the socket then
  sits in its `biz:<uuid>` rooms for as long as it stays open, so a revoked person's
  dashboard kept receiving that floor's approvals, drafts and logs until they happened
  to reload. So `endAccess()` does both: it deletes the account's `sessions` rows, which
  stops the cookie resolving at all, and disconnects every socket this process holds for
  them, which makes the dashboard reconnect and be turned away. The suite proves it
  rather than asserting it — it connects a real `socket.io-client`, checks it is in the
  room, revokes, and waits for the disconnect. Two limits worth knowing: a second backend
  instance holds its own sockets and this cannot reach them, so theirs drop on their next
  reconnect, when the session is already gone; and on serverless there are no sockets at
  all, so the session delete is the whole of it. If a third thing ever caches a user's
  scope beyond one request, it has to be torn down here too.
- **Roles are enforced server-side.** `owner` and `reviewer` both approve and reject;
  only an `owner` may pause or resume an agent, checked with `requireOwner(user, businessId)`
  before anything is written. The UI hides what a reviewer cannot do, but hiding is not
  the enforcement — the route is.
- **There is exactly one platform operator.** A partial unique index on
  `users (is_platform_owner) WHERE is_platform_owner` enforces it, `create-user.js`
  refuses a second with the current one's name, and `transfer-owner.js` moves it in one
  transaction. Do not add a way to make more. No route anywhere sets the flag: the
  portal's own invite ignores an `is_platform_owner` in the body, and the index would
  refuse it even if some future route tried.
- **The operator opens every floor, and is the only one who puts a person on one.**
  Two routes, both behind `requirePlatformOwner`, and nothing else in the app does
  either job. `POST /api/platform/businesses` opens a floor **and the person who runs
  it, in one transaction** — the trade, the desks, and the owner's account with a
  generated password returned once. It used to open with nobody on it, which was
  tidy and wrong: a floor nobody can sign in to is no use, the operator holds no
  membership so cannot use it either, and handing it over was a second step that was
  easy to forget. Both halves commit together or neither does, because a floor with
  no way in and an account granted on a floor that rolled back are each worse than
  the whole thing failing. `POST /api/platform/users` is still there and still the
  way to add anybody *else* to an existing floor — a second owner, a reviewer — and
  both routes are behind `requirePlatformOwner`, so the rule is unchanged in the part
  that matters: nobody but the operator creates an account or writes
  `user_businesses`. There is no sign-up page and no tenant-side invite.
  **Taking access away is the same three routes in reverse**, and all three go through
  `endAccess()`. `PUT …/users/:id/access/:businessId` changes a role (the same upsert,
  so owner → reviewer is this and not a second account),
  `DELETE …/users/:id/access/:businessId` takes a person off a floor, and
  `PATCH …/users/:id` with `is_active` switches a whole account off or back on — wider
  and simpler, since `resolveSession()` joins on `u.is_active`, so a switched-off account
  resolves no session on any floor while keeping its grants for when it comes back.
  The operator cannot switch *themselves* off: no route can reactivate an account except
  that one, and it needs an operator, so the deployment would be locked out of its own
  portal until somebody opened psql. Revoking the last owner is allowed and **reported**
  rather than refused — the operator opens floors that way and the portal says so in
  amber — because refusing would make "replace this owner" depend on doing it in the
  right order.
  `POST /api/businesses` used to be the hole in that: any account that was an owner
  somewhere could open another office and was made its owner, which is self-service
  business creation on a platform whose whole shape is one operator deciding who gets a
  floor. It now refuses with a sentence naming who to ask, rather than being deleted, so
  an older dashboard shows something a person can act on instead of a bare 404. The desk
  picker that lived on a business's dashboard moved to the portal with that change —
  it is the only way to see what each desk would know before choosing it, and losing it
  would have been the real cost of the fix.
- **An owner closes their own office; only the operator opens it again.** Opening a
  floor is the operator's, but shutting one is not — it adds no floor, no account and no
  bill, and the person doing it is the one it belongs to.
  `POST /api/businesses/:id/close` takes `reason`: `paused` is "we are not trading this
  month" and the subscription goes PAUSED, remembering in `paused_from` what it was so
  resuming is exact rather than a guess at ACTIVE on a floor that was on trial; `closed`
  is "we are done" and it is CANCELLED. Neither touches `is_active`, which stays the
  operator's own lever — two different people, two different columns, and merging them
  would lose which of them did it.
  **Nothing is deleted.** `closed_at` is a column, which is the only reason the button
  can say "close" without that being a lie found out later: every order, message, product
  and note is still there, and `POST /api/platform/businesses/:id/restore` brings back the
  same floor rather than an empty one wearing its name. `closing.mjs` counts the rows
  before and after, because a change that turned this into a real DELETE would still pass
  a test that only checked the floor had gone.
  **It is one-way for the owner**, and deliberately: a closed floor is out of their scope,
  so there is no screen left to undo it from, which makes closing a decision rather than a
  toggle. Typing the office name is the confirmation, checked by the route and not only by
  the dialog. The operator sees it in the portal — who shut it, which way, and what the
  billing goes back to — and is the only way in. The owner's own sockets go with it, the
  same way a revoke takes them, through `closeFloorSockets()`.
- **A floor is open when two different people both say so.** `FLOOR_OPEN`
  (`b.is_active AND b.closed_at IS NULL`) is one SQL expression used by every place that
  asks, because the places that ask are scattered — `claimDesk()`, `fileDraft()`, the
  inbound-post route, the product and account sweeps, both credential reads — and the
  next one written would otherwise check whichever half existed at the time. They all
  answer through `shutBody()`, so n8n gets 423 with `CLOSED` or `SUSPENDED` and aborts
  the run either way; `desks.js` raises the same words, or "there is no n8n here" would
  quietly be a way round the whole thing.
- **A post copy belongs to an account, not to a platform.** `social_post_targets` is keyed
  `(post_id, account_id)` for the same reason `product_listings` is keyed by account: a
  business can hold two Facebook pages or two Shopee shops, and a post on one is not a post
  on the other. `accountsFor()` resolves what a request means — `account_ids` outright, or
  a list of platforms while the business has one account on each, refused by name when it
  has two. The approval carries `targets: [{account_id, platform, label}]`, and that is
  what decides whose page a copy lands on.
- **Every sender reads the credentials of the account it is sending as.** All four outbound
  workflows fetch them from `/api/internal/accounts/:id/credentials` — the chat and product
  syncs always did; `workflow_post_sync.json` and `workflow_approval_dispatch.json` used to
  read `$env` instead, which meant one deployment-wide shop and one deployment-wide page
  for every business on it. A message answered as the wrong seller is a tenancy leak with
  a customer on the other end of it, so no workflow may take a marketplace credential from
  the environment again. `workflow_messenger_inbound.json` resolves the page the delivery
  arrived on against the connected accounts, which is also how several pages reach several
  businesses; `META_BUSINESS_CODE` is only the fallback for a page nobody has connected.
- **A post can be written three ways, and all three end at the same gate.** A person
  writes one in `PostsPanel` (`POST /api/posts`), the Marketing desk writes one
  (`POST /api/internal/posts/draft`), or a sync pulls one in from a platform
  (`POST /api/internal/posts`). The first two save a `DRAFT` that reaches nobody;
  only `POST /api/posts/:id/publish` or the `post_promo` approval the desk files
  sends anything. `POST /api/posts/ask` does not write a draft at all — it hands the
  job to `N8N_MARKETING_WEBHOOK_URL` and answers 202, because the caption arrives in
  the queue, not in the response. A paused Marketing desk and a floor with no page
  are refused there and then, rather than looking accepted and never arriving.
  `POSTABLE` is `facebook | instagram | tiktok`: Shopee and Lazada take a listing, so
  offering them a caption would file work the sync can only refuse.
- **A turned-down promo is feedback on the caption, not on the product.** `post_promo`
  is the one post kind that replays: rejecting puts the copies back to
  `NOT_PUBLISHED` and sends the brief, the feedback and the draft that was turned down
  back to the marketing workflow, which rewrites **the same post** — `source.post_id`
  is what stops a second one appearing beside the first. `post_publish` has no replay,
  because there the no was about sending, not about the words.
- **A desk that cannot finish a job hands it back.** The marketing workflow claims the
  Marketing desk before it knows whether there is anything to promote, so both dead
  ends — nothing to sell, nowhere to post, or a model that wrote nothing — go to
  `Let The Desk Go` (`/api/internal/agents/:id/release`). A desk left `WORKING` on a
  job nobody can finish is worse than no automation at all.
- **A post reaching a platform is outbound work, so it goes through the gate.** Neither
  `PATCH /api/posts/:id` nor `POST /api/posts/:id/publish` touches a platform. An edit to
  a live post files a `post_update` approval and marks those targets `UPDATE_PENDING`; a
  first send files `post_publish` and marks them `PUBLISH_PENDING`. Approving either
  calls `N8N_POST_SYNC_WEBHOOK_URL`; each platform reports its own result back to
  `/api/internal/posts/:id/targets`. Rejecting returns `UPDATE_PENDING` to `PUBLISHED`
  and `PUBLISH_PENDING` to `NOT_PUBLISHED`, so a discarded send never looks sent. A post
  that is live nowhere and is only being edited is a draft and saves directly.
- **A sender that cannot do the job says so.** The sync workflow reports a target
  `FAILED` with a readable reason rather than skipping it: Instagram and TikTok cannot
  edit a published post, Instagram will not take a caption with no picture, Shopee
  cannot create a listing from a caption, and an unset credential names the account it
  belongs to. Keep that; a silently skipped platform looks sent.
- **Which copy a result belongs to comes from the item that went in, never the
  response.** An HTTP node with `fullResponse` hands back `{body, headers, statusCode}`
  and nothing of ours, so the readers used to report `post_id: undefined` and every
  `Report Back` went to `/api/internal/posts/undefined/targets` — the platform had the
  post and the dashboard read "sending" for ever. Each reader now walks
  `$('<the Ready? node>').all()` by index, which is exactly the items the call
  consumed, and `Report Back` sends `account_id` so two pages on one platform are two
  results instead of one overwriting the other.
- **A photo is fetched by the platform, so it has to be a full address.** Shopee,
  Lazada, TikTok Shop, Facebook and Instagram all pull the image over HTTP from their
  own servers while they build the listing or the post. `storeImage()` therefore hands
  back `${PUBLIC_URL}/uploads/…`, not `/uploads/…`; with neither `PUBLIC_URL` nor
  `OAUTH_REDIRECT_BASE` set, `preflight.js` stops. A Facebook post with a picture goes
  to `/{page}/photos` with `url` + `caption`; without one it goes to `/{page}/feed`.
  Instagram publishes in two calls — `/media` to build the container, `/media_publish`
  to put it up — and a container the platform refused is never published blind.
- **A shop is connected by authorising, not by pasting keys.** `POST /api/accounts/authorize`
  stores a single-use `connect_states` row and sends the seller to the marketplace's own
  page; the redirect lands on `/api/accounts/callback`, which checks the state belongs to
  the person finishing it, swaps the code for tokens server-side and encrypts them. That
  redirect must be on the **dashboard's own origin** — it is a top-level navigation and
  needs the session cookie, so pointing `OAUTH_REDIRECT_BASE` at the API on another host
  makes every callback arrive signed out. A platform whose app credentials are unset says
  which variable is missing and the UI falls back to the key form; it never opens a page
  that could only fail. `POST /api/accounts` is that fallback, not the main path.
- **Credentials are write-only from the browser.** A business connects several seller
  accounts; each one's keys are encrypted with AES-256-GCM under `CREDENTIALS_KEY` in
  `secrets.js`. `describeCredentials()` is all the dashboard ever sees — which fields are
  set, a tail for identifiers only, never a secret's value, not even its last characters.
  The one way back out is `GET /api/internal/accounts/:id/credentials`, token-gated, and
  it writes `ACCOUNT_CREDENTIALS_READ` to the log every time. Do not add a route that
  returns them to a session.
- **A product reaching a marketplace is outbound work.** `POST /api/products/:id/publish`
  and an edit to a listed product both file an approval and mark the listings
  `PUBLISH_PENDING` / `UPDATE_PENDING`; approving calls `N8N_PRODUCT_SYNC_WEBHOOK_URL`
  and each account reports back to `/api/internal/products/:id/listings`. Listings are
  per **account**, not per platform, because a business can hold two shops on one
  marketplace. The approval sits on the Inventory desk (`deskFor()`), so catalogue work
  shows up on the floor like everything else.
- **Suspension closes a business everywhere, and so does closing one.** `resolveSession()`
  counts only memberships in businesses that are `is_active` **and** have no `closed_at`,
  so either one leaves `businessIds` and every scope derived from it: REST reads, guarded
  writes, socket rooms. `/api/internal/*` checks it
  too — checkout and filing a draft return 423 with `status: 'SUSPENDED'`, so an n8n run
  aborts the same way it does for a paused agent. `release` stays open on purpose: it can
  only move an agent to IDLE, and blocking it would strand a desk in `WORKING`. The
  operator's portal still lists suspended businesses, because watching them is its job.
- **The platform operator sees activity, never content.** `is_platform_owner` unlocks
  `/api/platform/*` only. Those handlers never select `payload_json`, `feedback` or
  `resolved_by`, and an operator holds no `user_businesses` row, so every tenant-scoped
  read returns nothing for them. Reading a business's work means being granted an account
  on it. Keep it that way: adding a draft field to a platform response breaks the promise
  the portal makes on screen.
- **One policy, three servers, and a generator because a copy drifts.** Express
  serves `/api` and `/uploads`, nginx serves the built dashboard in the container,
  and on Vercel the static host serves the shell while the function serves the
  API. All three must send the same headers, and only express can import
  `security.js` — so `backend/scripts/sync-headers.js` writes
  `frontend/security-headers.conf` and the `headers` block of `vercel.json` from
  it, and `tests/security.mjs` runs that generator with `--check` and fails if
  either has been edited by hand. The nginx half is an include rather than a
  block for a reason that catches everybody once: **an `add_header` anywhere in
  a `location` discards every `add_header` inherited from `server`**, so before
  this the `/assets/`, `/index.html` and `/sw.js` locations — each of which sets
  its own Cache-Control — were served with no security headers at all.
- **The CSP has no `unsafe-inline`, and keeping it that way is a constraint on
  the dashboard.** Every script is a hashed file out of the Vite build and
  there is no `dangerouslySetInnerHTML` anywhere, so `script-src 'self'` costs
  nothing. `style-src 'self'` is the one that needs care: a `style={{…}}` prop
  is an inline style attribute and CSP blocks it, so the three places that
  needed `env(safe-area-inset-*)` use Tailwind arbitrary values
  (`pt-[env(safe-area-inset-top)]`) and are real classes in the stylesheet.
  `tests/pwa.mjs` fails on any component that adds one back, because the
  alternative is `unsafe-inline` for the whole app, which gives up most of what
  the policy is for. The loose ends are deliberate and narrow: `img-src` takes
  `https:` because a product photo can be hosted wherever a seller pasted it,
  `data:`/`blob:` because a photo is previewed before upload, and `connect-src`
  takes `ws:`/`wss:` for the socket. **Verify a loosened policy in a browser**,
  not against the suite — the suite would pass just as happily with
  `unsafe-inline` in it.
- **An uploaded photograph is served under a policy of its own.** `/uploads` is
  open to anyone holding the random filename, because a marketplace fetching the
  picture carries no session and never will. So a file served from this origin
  gets `default-src 'none'; sandbox` and `Cross-Origin-Resource-Policy:
  cross-origin` — it may be fetched by Shopee, which is the point, and it can
  never act as part of the app. `sniff()` already refuses anything that is not a
  raster photograph, so an SVG with a script in it cannot get in; the sandbox is
  the belt to that pair of braces.
- **HSTS goes on only over TLS, and `trust proxy` is what makes that true.**
  Sent over plain http it is ignored, so a developer on `localhost` would simply
  be told to pin https for two years on every port they ever serve from that
  host. `overTls()` reads `req.secure`, which reads `trust proxy` — and that
  setting is not cosmetic elsewhere either: **`req.ip` is what the sign-in
  throttle counts failures against** — and `X-Forwarded-For` is a header the
  *caller* writes, which the proxy only appends to. So the value matters more
  than whether it is set, and the obvious one is the wrong one:
  **`trust proxy: true` makes express take the left-most entry, which is
  whatever the caller typed** — rotate it and there is no rate limit at all,
  which is worse than leaving it unset. Unset is merely blunt: every request
  looks like it came from the proxy, so the `(email, ip)` pair collapses to the
  email alone and anybody can lock anybody else out. `1` is the answer behind
  exactly one proxy — Vercel, or nginx — because it resolves to the address the
  proxy actually saw. Serverless defaults to `1`, `TRUST_PROXY` overrides with a
  hop count, and `tests/security.mjs` asserts both halves against the shipped
  express rather than describing them.
- **Retention never touches a business's own records.** Orders, messages,
  conversations, products, posts, notes, approvals, memory and customers are the
  seller's books; `closed_at` exists precisely so that shutting an office keeps
  them, and a sweep that aged them out would undo that quietly and on a timer.
  `backend/retention.js` holds only *operational* rows, and `tests/retention.mjs`
  ages every one of those tables by five years and counts them before and after
  — that section is what fails if somebody later adds a rule to save space.
- **A period of zero means keep, not delete.** `now() - interval '0 days'` is
  now, so a rule that read its period literally would empty the table. Each
  configurable rule's `sql()` returns `null` when the period is 0, which is how
  `RETAIN_LOGS_DAYS=0` means "keep indefinitely". There is a test for each.
- **An identity document does not outlive the decision it was for — including
  the decision nobody makes.** `approve` and `reject` both NULL the image, which
  was always true. What was missing is that a request nobody gets round to
  deciding kept a photograph of somebody's passport indefinitely, not by anyone's
  decision but by the absence of one. After `RETAIN_OPEN_ID_DAYS` it expires: the
  image is dropped, the row reads `EXPIRED` and says why, and the person files
  again. `EXPIRED` is a status the sweep writes and nobody else does, and
  `approve` already refuses anything that is not `OPEN`, so an expired request
  cannot then be approved. The sweep also NULLs an image on any resolved row as
  a safety net — it should never find one, and the cost of being wrong about
  that is a passport sitting in a database.
- **One sweep, three callers, two doors.** `sweepRetention()` is the only
  implementation. An hourly timer calls it where a process stays alive; on a
  serverless host, where an interval inside a frozen instance fires somewhere
  between never and at random, `vercel.json` declares a daily **schedule**
  against `POST /api/cron/retention`; and `POST /api/internal/retention/sweep`
  is the same thing for n8n or a person. The internal route takes the internal
  token and the cron route takes `Authorization: Bearer $CRON_SECRET`, and
  **neither secret opens the other's door** — teaching the internal middleware
  to accept a bearer token would hand every internal route a second key. Two
  things that are easy to get wrong here: an internal route has to be
  **registered after** the token middleware, not merely written under that
  path, or it is reachable by anyone; and the cron route **refuses with 503
  when `CRON_SECRET` is unset** rather than running unguarded, because Vercel's
  own documentation is explicit that a scheduled path is a public URL. The
  honest consequence is that a serverless deployment with no `CRON_SECRET`
  enforces none of the policy, so `preflight.js` warns about it by name.
  `schedules` rather than the legacy `crons`, and not both: Vercel's docs warn
  that keeping both runs the route twice. Daily rather than hourly because
  hourly needs a paid plan and every period here is measured in days.
- **The operator reads the policy, not the data.** `GET /api/platform/retention`
  returns the rules and counts of the app's own housekeeping rows — how many
  sessions are open, how many identity documents are sitting there. No business,
  no customer, no draft, so the portal's promise is intact.

- **Authentication is not optional.** Everything under `/api` needs a session cookie
  except `/api/health` and `/api/auth/*`. Sockets verify the same cookie in `io.use()`.
  A write also re-checks the business in its own `WHERE … AND business_id = ANY($n)`, so
  a stale scope cannot reach another tenant's row. Accounts come from
  `scripts/create-user.js` or the operator's portal; adding a sign-up route would be a
  product decision, not a refactor. `--business` is required on the script now: left out
  it used to grant the role on *every* business that existed, so one forgotten flag made
  a new reviewer an owner of every floor, silently. `--business ALL` still does that,
  when somebody types it.
- **Nothing is dispatched without an approval row moving PENDING → APPROVED.** Resolution
  is a single guarded `UPDATE … WHERE status = 'PENDING'`, so double clicks and two
  reviewers cannot both win. This holds for an answer the CRM desk sends by itself too:
  that path writes the same row and makes the same guarded move inside one transaction,
  with `resolved_by = 'auto'` and no `resolved_by_user_id`, then hands it to the same
  `dispatchApproval()` a human's click would have used. It is not a second send path —
  there is one, and the difference is whose name is on the row.
- **Answering a buyer without a person is a switch, and `reply_rules` is the switch.**
  Keyed `(business_id, channel)`, provisioned off for all six channels with the desks, and
  only an `owner` may change it (`AUTO_REPLY_ENABLED` goes in the log with their email).
  `POST /api/internal/conversations/:id/draft` is the only route that can take that path,
  and `screenReply()` is the only place that decides. It holds the draft for a person when
  the switch is off, when the desk reported `needs_human` or `confident: false` (and a
  workflow that reported neither counts as unsure — no verdict is not a yes), when the
  buyer's last message used one of `escalate_words`, when the draft itself contains
  anything from `COMMITS_TO_SOMETHING`, and when the thread already has `max_in_a_row`
  answers behind it that nobody read. A single word matches on a word boundary so `bot`
  does not fire on `bother`. Every one of those paths ends with the draft filed exactly as
  it was before, so the switch adds a fast lane and removes nothing.
- **A paused desk and a suspended floor still win.** `draft` returns 423 for both, before
  it writes anything at all — no approval, no message, nothing filed for later. Pausing the
  CRM desk is the stop button for auto-reply, and it has to stay that way.
- **An outbound message says who let it out.** `messages.sent_automatically` comes from the
  approval's own `resolved_by = 'auto'`, read off the row in the send-report route — never
  from what the workflow claimed. A workflow does not get to say a reply was reviewed. The
  inbox prints the difference under every outbound line, and the run of them in one thread
  is what `max_in_a_row` counts back over, stopping at the first one a person sent.
  `recordSentMessage()` also releases **the desk the approval was filed on**, read off the
  row, not whichever desk happens to be CRM: a chase belongs to Payments, and releasing CRM
  for it would knock a desk that is mid-draft on something else back to IDLE.
- **A chase goes out in a thread the buyer opened, or it says it cannot.** None of these
  marketplaces lets a seller *start* a conversation — Shopee wants the buyer's id, Lazada a
  session id, TikTok Shop a conversation id — and an order row carries none of the three.
  So `chaseThread()` addresses a `payment_chase` to the buyer's existing thread on the same
  shop (the one about this order first, then their most recent; `NULLS LAST` is
  load-bearing, or a thread with no order on it outranks the one that is about this order),
  and `chaseChannel()` names it with a channel out of `CHANNELS` — it used to build
  `${platform}_chat`, so every TikTok chase said `tiktok_chat`, which matches nothing
  anywhere. With no thread the sender refuses by name, saying which buyer and which shop,
  rather than falling through to "nothing here knows how to send on shopee_chat", which
  reads like a missing sender rather than a missing conversation. A chase carries a thread
  it did not claim, so turning one down goes through `reopenConversation()`, which only
  moves a conversation that is still `AWAITING_APPROVAL` — a rejected chase must not reopen
  a thread somebody has already answered.
- **The desk does not lie about being a desk.** The CRM prompt forbids claiming to be an
  AI *and* claiming to be a human, and `bot`, `robot`, `automated` and `human` are in the
  default `escalate_words` — so a buyer who asks who they are talking to gets a person
  rather than an answer from the thing they are asking about. Keep both halves.
- **A customer is one person, and the identity rule is what makes that true or a
  disaster.** `customers` exists because a buyer writing from a Shopee shop on Monday
  and a Facebook page on Friday used to be two threads with nothing joining them.
  Identity is `h:<buyer_handle>` where the platform gave one and `n:<lowercased name>`
  where it did not, and the prefix is load-bearing: without it a buyer whose name
  happens to equal somebody else's handle merges two strangers, and one person's whole
  history appears under the other's. It is scoped to `(business_id, account_id)` as
  well, because a handle is only unique inside the shop that issued it — the same
  string on two marketplaces is two different people. `account_id` is nullable and
  NULLs never compare equal, so the unique index COALESCEs it to the nil uuid or the
  same handle gets in twice. `identityOf()` in `customers.js` and the backfill in
  `schema.sql` spell out the same rule twice, once in JS and once in SQL; change one
  and the other has to change with it.
- **A customer is resolved where a conversation is created, which is one place.**
  `POST /api/internal/conversations` is the only route that makes a thread, so it is
  the only place that has to remember, and it does both in one transaction — a buyer
  can never end up with a thread and no customer. The upsert takes the newest spelling
  of the name, because a marketplace that starts sending "Maria Santos" instead of
  "Maria S." is the same person telling us more. A thread filed before this existed
  picks its customer up the next time that buyer writes (`COALESCE` on the conflict),
  and the ones already in the database were backfilled by the schema.
- **A customer is read, never sent.** Like a note and like memory, nothing here has a
  channel, a recipient or a dispatch, and that is the whole reason it is safe to keep
  without a gate. Replying to a customer is still the inbox, still a draft, still the
  approval gate. If a customer row ever grows a way out, it stops being a record and
  goes through the gate like everything else.
- **Assigning a desk records an intention; it does not route anything.** `customers.agent_id`
  is who the owner says looks after this person. The CRM desk still answers the inbox,
  and `deskFor()` is untouched. The screen says so in as many words, because a control
  that looks like routing and is not is worse than no control. It is an **owner's**
  call, like pausing a desk or toggling a skill — a standing decision about how the
  floor is run, not a judgement on one draft, which is what a reviewer is for. If this
  ever starts *choosing* who replies, it has become routing and needs the thought
  routing deserves.
- **"A desk's customers" means two different things and they are never merged.**
  `assigned` is who it was given, true the moment somebody decides it. `worked` is who
  it has actually drafted for, read back out of the approvals it filed against their
  threads. A desk can have plenty of one and none of the other. Merged into one list
  the phrase would quietly mean neither, so `GET /api/agents/:id/customers` answers
  with both and the UI prints them apart.
- **A desk's tally is counted in SQL, not from the page.** `GET /api/agents/:id/history`
  returns at most `limit` drafts, so counting the tally from those would report a busy
  desk's most recent few and make it look better or worse than it is. The counts are a
  separate aggregate over every approval the desk ever filed.
- **An order has a name and no platform id, and the UI says which ones that makes
  uncertain.** A customer's orders are the ones a thread names outright (certain) plus
  the ones matching on name within the same shop (a guess). The guesses carry
  `linked_by_thread: false` and are labelled on screen. Do not quietly promote the
  guess: two buyers called Maria on one shop are two people.
- **A note never leaves the building.** The Secretary desk's book (`notes.js`,
  `business_notes`) is the one part of this app that writes something and does not file an
  approval, and that is only safe because a note reaches nobody: there is no channel, no
  recipient, no dispatch and no workflow on the far side of it. Both halves of that hold
  it up — it is not gated *because* it is not outbound. So if a note ever grows a way out
  (mail a handover, post a minute, hand a customer memory to a sender), it stops being a
  note and goes through the gate like everything else. Do not add a `channel` column, a
  webhook, or a `registerApprovalType` that sends one.
- **The daily record is counted, not written.** `POST /api/internal/notes/daily` reads what
  the floor actually did — approvals resolved, replies sent, buyers who wrote, orders and
  their total, threads nobody answered — in one SQL statement, and writes only the lines
  that have something behind them. The model is nowhere near it, because a number a model
  guessed is worse in a book than no number at all. A quiet day says it was quiet rather
  than printing a column of noughts, and `(business_id, note_date) WHERE kind = 'daily'`
  means running the sweep twice rewrites the day instead of filing a second one.
- **A desk remembers, and the server is where.** `agent_memory` is what checkout hands
  n8n beside the skills: `fact` (something true about this business), `preference` (how
  the people here want it done), `correction` (what a reviewer said when they turned a
  draft down). Two things hold it up and both are load-bearing. **It is not outbound** —
  a memory is read into a prompt and never sent, so like a note it has no channel, no
  recipient and no dispatch, and must never grow one. What the desk writes *next* is
  still outbound and still goes through the gate; that is the whole reason memory is
  safe to have. **It is bounded** — `readMemory()` hands over at most `MEMORY_LIMIT`
  rows, pinned first, then most recently used. Nothing is deleted to make room: a row
  past the cap stays on the server and stays on screen, it is just not read into the
  next job, and the panel names the desks that are over it. An unbounded table here is
  a prompt that grows until the model stops reading the end of it.
- **Writing is an upsert on the subject.** `(agent_id, lower(subject))` is unique, so a
  desk told the same thing three times holds one row and the newest telling wins — which
  is what you want when a price changes, and what keeps the cap spent on distinct things.
- **A no is worth more than one revision.** `POST /api/approvals/:id/reject` writes the
  feedback to the desk as a `correction` unless the reviewer unticks *remember this*
  (`remember: false`). Without it the reason shapes one retry and is then lost, and the
  desk writes the same wrong thing next week. The tick is on by default because a
  reviewer typing why a draft is wrong is nearly always stating a rule the business works
  by; the way out is there for the genuinely one-off no.
- **Learning is gated like working.** `POST /api/internal/agents/:id/memory` returns 423
  for a paused desk and for a suspended floor, before it writes anything. If a desk is
  not allowed to work it is not allowed to learn. Teaching from the dashboard needs a
  session on that floor; **forgetting is an owner's call**, like throwing a note away,
  because it changes what every future draft from that desk is built on.
- **You can change your own password, and that needs no shell.**
  `POST /api/auth/password` exists because `reset-password.js` needs one and a
  serverless host has none, so a forgotten or shared password used to mean
  somebody with database access. Three things make it safe to expose. The
  **current password is required**, which is what stops a stolen cookie
  becoming a permanent takeover — a session alone must not lock the real owner
  out. **Every other session is dropped** through `destroyOtherSessions()`,
  because changing a password usually means somebody else may have had it,
  while the cookie that asked survives, since signing people out of the tab
  they are typing in reads as a failure. And the rules are **`hashPassword()`'s
  alone** — the ten-character minimum is not restated here or in the dialog's
  validation, so a change from the screen is held to exactly what
  `create-user.js` holds a new account to.
  It writes **no `action_logs` row**, and that is a gap rather than an
  oversight: `business_id` is NOT NULL there and the platform operator holds no
  business, so the one account most worth logging is the one that cannot be.
  Its own table, or a nullable column, is the fix when somebody wants it.
- **A password somebody else chose is temporary, and the API says so.**
  `users.must_change_password` is set by all three routes that hand out a
  password the operator chose — opening a floor, inviting somebody onto one,
  and approving a reset — because in every case a person other than the
  account holder has known it. Setting it on two of the three would mean the
  dashboard behaved differently depending on which form the operator happened
  to use, which is the sort of difference nobody remembers a month later. While it is set, an `app.use('/api')`
  middleware refuses every route except `/api/auth/*`, so the account can sign
  in, read who it is, sign out and set a new password, and nothing else. It is
  a middleware rather than a check in the dashboard because a flag the screen
  respects is not a gate; `/api/auth/*` is outside it because locking somebody
  out of the one route that would free them is a loop. `POST /api/auth/password`
  clears it in the same statement that sets the hash — forget that and the
  account completes the change and is still refused everywhere, which is a
  locked-out account rather than a secured one.
- **Forgetting a password is answered by a person, because there is no email.**
  `POST /api/auth/forgot` is unauthenticated by necessity, and three things
  follow. It **answers identically** for an address with an account and one
  without — same status, same words, and a request is filed either way — because
  a form that says "no such account" is a way to find out who has one. It is
  **throttled on the same table as sign-in**, or anyone could fill the
  operator's queue. And it takes **a photograph of an identity document**,
  because the operator has to decide whether the person asking really runs that
  business and an email address is not evidence of anything.
- **The ID goes in the database, is shown to one account, and is deleted when
  the decision is made.** Not `uploads/`: an upload there is readable by anyone
  who knows its name, deliberately, because marketplaces fetch product photos
  over plain HTTP with no session — right for a picture of a breaker, wrong for
  a passport. `password_reset_requests.id_image` is a column no unauthenticated
  route reads; the queue endpoint returns `has_id` and never the bytes, so a
  list of requests is not a list of passports; and `approve` and `reject` both
  NULL it. The operator keeps the record — who asked, when, what they showed,
  who decided and why — and not the document. A deployment that accumulates
  government identity documents has taken on a duty nobody asked it to, so do
  not add a route that keeps them.
- **Approving a reset clears the house.** A new temporary password, every
  session for that account deleted, and `must_change_password` set — because a
  reset is usually asked for precisely when somebody else may be in there. A
  request for an address with no account cannot be approved at all; it is still
  recorded, because the operator wants to know somebody is trying.
- **The brute-force throttle is in Postgres, not in memory.** Ten failures against one
  `(email, ip)` pair inside fifteen minutes and that pair is locked out. It is a table
  because a `Map` lost every counter on restart — a fresh ten attempts several times a
  day on a host that sleeps — and because two instances counted separately. The pair is
  the key on purpose: on IP alone one shared office connection locks everybody out, on
  email alone anyone can lock anyone else out. The window runs from the **first** failure,
  so a steady drip cannot hold the lock open for ever, and a successful sign-in clears
  the row and sweeps a few expired ones, because nothing else sweeps that table.
  `checkThrottle`, `noteFailure` and `clearThrottle` are all async now: a missing `await`
  throttles nothing and looks fine.
- **A floor opens with the desks it was asked for.** `openFloor` takes `departments`;
  leave it out and it is all eleven, as before. Name a subset and the rest are
  provisioned and then taken straight back off through `removed_at` — *removed*, not
  skipped. That is the point: the row, its skills and its place on the floor all exist,
  so `POST /api/agents` later gives back the desk that left rather than inventing one.
  The operator's overview counts and draws only desks with `removed_at IS NULL`, or a
  floor opened with seven would show eleven dots.
- **A business has a name, a trade and somebody answerable for it.** All three are on
  screen now, in both places: a profile card on the floor's own dashboard
  (`BusinessProfile.jsx`, one office at a time — on the all-businesses view there is no
  single profile to print) and the owner's name on each business row in the operator's
  portal. `ownersOf()` is the one reader behind both, and it answers with the accounts
  holding `role = 'owner'`, not with `created_by` — the operator opens a floor and hands
  it over, so "created by" would name somebody who cannot even read it. A deactivated
  account is left out, because naming it points at a door that does not open, and a floor
  with nobody on it says "no owner yet" rather than printing a dash that reads like a
  failed fetch — it is exactly what the operator needs to see. This is not tenant content:
  it is who the account belongs to, which the operator already reads in full on
  `GET /api/platform/users`. Both payloads also carry `line`, the trade's label and
  blurb from `BUSINESS_LINES`, so the dashboard and the portal print the same words for
  a trade instead of each keeping a copy of the list.
- **A subscription is billing, and billing is not tenant content.** `subscriptions` is
  one row per business, created with the floor. Who may see it is the whole design:
  the **platform operator** sees and sets every floor's, because billing is their job
  and a plan and a renewal date are not a draft, a recipient or a customer's name — the
  portal's promise is intact. Inside a floor only an **owner** reads it
  (`GET /api/subscription`, `requireOwner`); a reviewer gets 403, because what the office
  pays is not their business. Another floor gets **404** through `assertInScope`, not 403,
  so the route cannot be used to probe which businesses exist. An owner cannot set what
  they pay — the figures are the operator's — but they **can** stop paying it: pausing is
  the one write an owner has here, and it is not really a write to the figures at all, it
  shuts the office and the bill follows.
- **Nothing in the app acts on a subscription by itself.** No status arrived at on its
  own, no date and no unpaid bill switches a floor off: a date passing must not cut a
  seller off mid-conversation with a buyer. Do not wire `PAST_DUE` to anything. PAUSED is
  not an exception — it is not a state the app reaches on its own. It is written by the
  owner clicking Pause, in the same request that closes their office, and the closing is
  what stops the floor. Read it the other way round and you have built the thing this
  rule forbids.
- **PAUSED always wins.** No side effect (approve, reject, retry) may move a paused agent;
  go through `settleAgent()`.
- **A desk taken off the floor is not deleted.** `approvals.agent_id` is NOT NULL ON DELETE
  CASCADE, and action logs and conversations name an agent too, so deleting the row would
  take that history with it. `DELETE /api/agents/:id` sets `removed_at`; every read filters
  `removed_at IS NULL`, so the agent and its table are simply not on the floor, and the
  realtime path sends a removal out as `deleted` rather than as a row to redraw. Checkout
  and filing both 404 on one, and `deskFor()` never picks one. `POST /api/agents` clears
  the column — same row, same skills, same place — and `agent_roster()` is the one list
  both that and `provision_business_agents()` read. A desk mid-job or holding a PENDING
  draft is refused, because that work would be stranded where nobody could reach it.
- **These marketplaces have no phone line.** Shopee, Lazada and TikTok Shop give a seller
  chat, a listing and an order feed, and no voice-call API. The inbox says so once at the
  top, the CRM prompt forbids offering a call, and nothing anywhere offers to ring a buyer.
- **An order and its money are two different events.** The buyer pays the marketplace,
  which holds it in escrow and releases the seller's share later minus its fees, so
  `orders` records what happened and `payments` tracks how far the money has got. A sync
  that does not mention a figure is not saying it is zero — only what the marketplace
  actually sent is written, or a cheap poll wipes the fees a fuller one got. Reconciling a
  payout reports the gap; it never rounds it away.
- **`payment_rules` decides, not the code.** Whether cash on delivery is allowed and up to
  what total, when stock really leaves the shelf (`release_stock_on`), and when an unpaid
  order is chased or given up on are per business and per marketplace. An unpaid order
  ships only on COD, inside the limit, and the refusal quotes the rule.
- **A photo has to become a URL before a listing can carry it.** Shopee, Lazada and
  TikTok Shop fetch the image over HTTP while they build the listing — none of them will
  look at a picture on the seller's phone. So `POST /api/uploads` takes the `File` as the
  whole request body (no multipart, no parser, no dependency), decides what it is from its
  own first bytes rather than the `Content-Type` header, and writes it under
  `uploads/<business_id>/<random>.<ext>`. Writing one needs an owner's session on that
  business; reading one needs nothing, because a marketplace holds no session here — the
  random name is the only thing guarding it. `UPLOAD_DIR` is a volume, or a rebuild drops
  the pictures the live listings point at.
- **A live session is armed once, and that is the gate.** A room moves faster than anyone
  can click, so `live_arm` is an approval over the exact sentence the desk will send a
  claimer; inside that session the desk fills in only the blanks. Pinning the basket is its
  own approval. Pausing withdraws both at once, and `/api/internal/live/*` returns 423 for
  a session that is not `LIVE` with an `APPROVED` arming — the same shape as a paused agent.
  TikTok's basket is real; Meta retired Live Shopping in October 2022, so a facebook
  session says so on its face and reads the comments instead.
- **An order out of a live room belongs to that room.** `POST /api/live/:id/go-live`
  connects a session to the stream the seller just started — it starts nothing on the
  platform, it says which room is theirs — and arming is still the gate it goes through.
  From then on the order sync files matching orders against the session
  (`orders.live_session_id`) and `attachOrderToLive()` moves the basket: the order's own
  lines are what `sold` counts, and a matching claim only has its hold released, or one
  sale would read as two. `live_counted_at` makes that happen once however often the order
  re-syncs, and a cancellation takes it back out. TikTok Shop does not hand back the room
  an order was bought in, so the workflow uses what is actually knowable — this shop is
  streaming and the order was placed after it started — and two rooms open on one shop is
  not guessed at.
- **Where it runs decides what it is, and `SERVERLESS` is the switch.** On a
  host that keeps a process alive, `server.js` is a server: it opens a port,
  holds the `LISTEN` connection and pushes every change down a socket. On a
  serverless host there is no process to hold any of that between requests, so
  the same file exports the Express app and opens nothing — the boot check, the
  LISTEN client, the session sweep, the port and the signal handlers are all
  behind `if (!SERVERLESS)`, and `api/[...path].js` imports what is left. It is
  the same code, not a copy, and there is still exactly one write path: the
  socket only ever carried the news, and the database was always the source of
  truth. What is lost is the push, and it is a real loss — see the next rule.
  Two things follow from having no boot check there: the error handler runs
  `explainConnectionError()` on any 500, or an unreachable database would reach
  a seller as a failed sign-in; and nothing sweeps `sessions`, because an
  hourly timer inside an instance that is frozen between requests fires
  somewhere between never and at random.
- **With no socket the dashboard asks, and it asks for as little as it can.**
  `VITE_REALTIME=off` stops the socket being opened at all, rather than retried
  for ever against a port that will not answer, and the header reads `polling`
  instead of showing a green dot it has not earned. The poll also runs by
  itself whenever a socket that *is* configured is not connected, so a
  container host restarting degrades for a minute instead of going quiet. Each
  tick is one request for the floor's own state. The panels are the expensive
  part — each fetches its own collection — so `changed` is only bumped when the
  newest `action_logs` id has moved, which is sound precisely because every
  state transition writes one. Without that a quiet office would refetch a
  dozen collections every few seconds for nothing.
- **The setup route is locked by state, not by a flag.** A serverless host
  gives you no shell, so there is no way to run `npm run migrate` and
  `create-user.js` — and without those a deployment is healthy and permanently
  unusable: an empty database behind a login form nobody has an account for.
  `POST /api/internal/setup` is that, once. Three guards, and the third is the
  one that matters: it is under `/api/internal/*` so it needs the token; it
  refuses while `INTERNAL_TOKEN` is unset or the development default, because
  a guard whose value everyone knows is not a guard; and **it refuses the
  moment the deployment has a single account**. That is deliberately a fact
  about the database rather than a flag somebody has to remember to turn off,
  so the route is not disabled after use, it is impossible after use — a token
  that leaks next year cannot mint an account, because by then one exists. It
  has no branch that touches a user, a business or any row that already
  exists, so it can never be a way *in* to a running deployment. The password
  is generated, never taken from the request (one that arrived in a body is
  already in a shell history and a proxy log) and returned once; a forgotten
  one is `scripts/reset-password.js`, as it always was. It does not replace
  `create-user.js` — on anything with a shell, use the script.
- **A desk can draft without n8n, and it is the same desk.** `desks.js` runs
  the loop `workflow_sales_lead.json` runs — claim, prompt from skills and
  memory, ask the model, file for a human — in the backend's own process, for
  deployments with nowhere to put n8n. What keeps this from being a second
  system is that it owns none of the steps: `claimDesk()`, `fileDraft()` and
  `releaseDesk()` were pulled out of the internal routes so the route and the
  runner call the *same* functions. There is still one way an agent reaches
  WORKING, one way a PENDING row is created, and one gate. `deskContext()` is
  all `desks.js` is handed, so it cannot grow a second way to do either.
  **It drafts; it never sends** — sending is `senders.js`, the next rule,
  and the gate between them is the same one a workflow goes through.
- **Every exit from a job releases the desk.** A model that timed out, refused,
  returned nothing, or a floor that was paused mid-job — all of them land in
  the same `catch`, which releases and then rethrows. A desk left `WORKING` on
  a job nobody is coming back for is worse than no automation at all, which is
  why the marketing workflow has `Let The Desk Go`; the in-process runner owes
  the same debt and pays it in one place rather than per branch.
- **An approved thing can go out without n8n, and a workflow still wins.**
  `senders.js` is the other half of `desks.js`: the desk runner lets a draft
  be written with no workflow engine, and this lets the approved draft
  actually leave the building. `dispatchApproval()` is where the two meet, and
  the order is not negotiable — a registered kind's `N8N_*_WEBHOOK_URL` is
  tried first wherever one is set, and only an unset webhook falls through to
  `sendInProcess()`. A seller who has customised `workflow_approval_dispatch.json`
  must keep getting it; these senders are the default for a deployment with
  nowhere to run n8n, not a replacement for one that has it.
  **A workflow wins only where a workflow can do the job**, and two kinds are
  the exception, both registered with `webhook: () => SYNC_CANNOT`.
  `workflow_product_sync.json` creates and edits listings and does nothing
  else: `One Item Per Account` picks its copies out of `payload.account_ids`
  and then sets `action` to `create` or `update` from whether the listing
  already has an id, never reading the action the backend sent. So a
  `product_delist` sent there comes back as an *edit* — the listing re-pushed
  rather than removed — and a `product_hide`, which names its copies in
  `listings`, yields no items at all: an empty 200, nothing failed, and every
  row left on `UPDATE_PENDING` for ever. Hiding and delisting therefore always
  run in this process. That is settled on a fact about the shipped workflow,
  not a preference: give it a delist branch and this is the line to change.
  For the same reason `chatWebhookUrl()` no longer falls back to
  `N8N_DISPATCH_WEBHOOK_URL` — the dispatch workflow has no `chat_reply`
  branch, so that fallback answered 200 and left the buyer unanswered with the
  thread on `AWAITING_APPROVAL` and no failure written down anywhere.
  The three rules the workflows hold, this holds. **Every sender reads the
  credentials of the account it is sending as** — `credentialsForAccount()`,
  which is `GET /api/internal/accounts/:id/credentials` without the HTTP: the
  same 423 for a suspended business and for a shop whose sync is paused, and
  the same `ACCOUNT_CREDENTIALS_READ` line; never `$env`, never a
  deployment-wide page. **A sender that
  cannot do the job says so**, as a `FAILED` row with words a person can act
  on. **Which copy a result belongs to comes from the item that went in** —
  `sendPost()` and `sendListings()` walk the copies that were pending when
  they started, so two pages on one platform are two results.
  **A failure of ours is not a refusal of theirs.** Both senders do the
  platform calls first and write the results down afterwards, in a second
  loop. Recording a success inside the same `try` meant a database that
  blinked after the platform had taken the post was caught by the handler that
  writes `FAILED` — and since that write passes no `external_id`, and
  create-or-edit is decided by `external_id`, the next publish put a *second*
  copy on the page. A copy left `PUBLISH_PENDING` reads "sending", which is
  the honest answer when the send happened and we could not write it down; the
  result carries `unrecorded` saying so. On a delist it matters more: the
  listing is already gone from the shop, and `FAILED` there would block the
  pending product delete over a database error.
  What is here: every channel this app has. Messenger and Instagram DMs,
  Facebook posts (`/photos` with a picture, `/feed` without), Instagram posts
  (container then publish, and a container the platform refused is never
  published blind), email through a provider that takes one POST, all three
  marketplaces — Shopee, Lazada and TikTok Shop — for buyer chat and for
  listings, TikTok posts, and hiding a listing or showing it again. Nothing is
  left to a workflow any more.
  `senders.js` touches no table: it is handed
  `credentialsFor`, `accountFor`, `recordPostTarget`, `recordProductListing`
  and `recordSentMessage`, which are the same functions the routes n8n
  reports to call, so a copy's state can still only be set one way — the
  delete-after-delist decision included.
- **A pending state is not the same as "this approval's".** `approvalCovers()`
  filters every send down to the copies the approval actually named —
  `targets` on a post, `account_ids` on a listing, `listings` on a hide —
  falling back to `platforms`, and only then to everything pending, which is
  the order `One Item Per Account` uses in the sync workflows. Two approvals
  can be in flight against one post or one product at once: hide this shop
  while an edit waits on that one. Selecting on `PUBLISH_PENDING` /
  `UPDATE_PENDING` alone would apply the first approval's verb to the second
  approval's copies, and then leave the second with nothing pending so its
  work never happened at all.
- **An edit is the copy's own id, and `external_id` is what says so.** Whether
  a send creates or edits comes from the copy already having the platform's
  id, not from its pending state — the same test the workflows make. Facebook
  is the one platform here that can change a post after it is up, and
  `sendFacebookPost()` writes to `${GRAPH}/{post_id}`; posting to the page
  again would leave the original with the old words, put a second copy beside
  it, and overwrite the only handle we had on the first. Instagram and TikTok
  cannot edit at all and say so before a request is made. Going by the state
  instead would also re-publish a copy that went out but failed on its way
  back to us, leaving two of it live.
- **The words that go out are the ones on the approval.** `sendPost()` sends
  `payload.draft`, not `social_posts.body`. An edit to a live post files the
  new text on the approval and deliberately leaves the row alone until the
  platforms have taken it, so a sender reading the row would send the caption
  the seller just changed away from — the platform would answer 200 and
  nothing would visibly change. The sync workflow sends `payload.draft` for
  exactly this reason.
- **The three marketplace signers are copied, pinned and still unproven, and
  all three of those matter.** `signShopee()`, `signLazada()` and
  `signTikTok()` are not invented in `senders.js`: they are the signers the
  shipped workflows already use (`Send On Shopee`, `Send On Lazada`,
  `Send On TikTok`, `Build Shopee Item`, `Build Lazada Product`,
  `Build TikTok Shop Product`, `Prepare TikTok Post`), moved in so there is one
  behaviour rather than two. Three schemes, no two alike:
  **Shopee** is a bare concatenation — partner id, API path, timestamp in
  *seconds*, access token, shop id — HMAC-SHA256 under the partner key,
  *lower*-case hex.
  **Lazada** is the API path followed by every parameter of the request, system
  and business alike minus `sign` itself, sorted by name and concatenated as
  name then value, HMAC-SHA256 under the app secret, *UPPER*-case hex, with the
  timestamp in *milliseconds*.
  **TikTok Shop** wraps the app secret around the whole thing — secret, path,
  sorted parameters, the request body verbatim, secret again — HMAC-SHA256
  under that same secret, *lower*-case hex, timestamp in *seconds*, and
  `access_token` **excluded** from the signed query because it rides in the
  `x-tts-access-token` header.
  Each is a pure function, exported, and held to a base string written out by
  hand in the tests, because each has a trap that yields a plausible signature
  rather than an error. Every field Shopee signs is a string of digits, so a
  transposition still signs. Lazada's sort covers *all* parameters, so one
  added later and left out breaks every call after it. TikTok's body is inside
  the base string, so a sender that re-serialised it would sign one thing and
  send another — which is why `callLazada()` and `callTikTokShop()` both
  serialise once and sign the exact bytes they send.
  What none of that establishes is that the platforms accept the result:
  nobody here has live seller keys, so no signer has had a request accepted by
  the real Shopee, Lazada or TikTok, and `preflight.js` says so out loud.
  Watch the first send on a newly connected shop; a signing mistake comes back
  as `error_sign`, `IncompleteSignature` or code `105000` in `last_error`,
  not as a crash.
- **TikTok is two APIs behind one connected account, and conflating them is the
  easy mistake.** TikTok **Shop** — buyer chat and listings — is the signed
  Partner API on `TIKTOK_SHOP_HOST`, authenticated with `x-tts-access-token`
  and reporting in a numeric `code` where 0 is success. Putting a **post** up is
  the Content Posting API on `TIKTOK_CONTENT_HOST`, with *no signature at all*,
  a plain `Authorization: Bearer`, and a verdict in `error.code` that is the
  string `'ok'` on success — so an answer with no numeric code is not a
  failure, and one with `error.code` set is not a success. Same seller, same
  `platform_accounts` row, nothing else in common. The post goes up with
  `PULL_FROM_URL`, which is the same reason an upload has to be a full address:
  TikTok fetches the media from our server. There is no endpoint to change a
  post once it is live, so `sendPost()` refuses a TikTok edit before a request
  is made.
- **All three marketplaces answer 200 and put the refusal in the body.** Shopee
  returns an `error` field, Lazada a `code` that is `'0'` on success, TikTok
  Shop a `code` that is `0` — so a sender that only read the HTTP status would
  record a refusal as sent, which is the exact failure the gate exists to
  prevent. `callShopee()`, `callLazada()` and `callTikTokShop()` check the body
  before anything is reported, and the tests cover a wrong partner key reading
  as `unsent` with the thread back to `OPEN`.  **TikTok hides one more level
  down**: a batch call answers `code: 0` with `message` "Success" and puts the
  real refusal in `data.errors`, one entry per product with its own code — the
  "you cannot edit the specified product" refusal arrives exactly that way. So
  `callTikTokShop()` checks `data.errors` as well as the outer code, or a
  delist of a product the shop may not touch would read as removed while the
  listing stayed up.
- **A delist deletes, hiding hides, and they are different actions.** Each
  marketplace has both calls and they are not interchangeable. Shopee's
  `unlist_item` takes an `item_list` of `{item_id, unlist}` and only hides;
  `delete_item` takes one `item_id` and is documented as *permanently delete*.
  TikTok Shop's `POST /product/202309/products/deactivate` hides and
  `.../activate` puts it back, while `DELETE /product/202309/products` with
  `{product_ids}` deletes. Lazada's `/product/deactivate` hides and
  `/product/remove` deletes. `product_delist` uses the removing call on all
  three and `product_hide` the hiding one, and the tests assert each did *not*
  reach for the other — the difference is whether a seller's listing still
  exists, with its reviews and its history.
- **`HIDDEN` is a state of its own, because a hidden listing still exists.**
  Not `NOT_LISTED`: the marketplace still holds the listing and its
  `external_id`, so the product can come back in one call instead of a fresh
  listing that starts from nothing. Three things follow and all are
  load-bearing. A hidden copy **blocks deleting the product** the way a live
  one does, or the local row would go while a listing stayed out there with
  nothing behind it. A delist **takes hidden copies down too**, for the same
  reason. And `products.status` reads `DRAFT` while every copy is hidden,
  because the product is genuinely not buyable anywhere.
- **A rollback puts each row back where it was, not where a default would
  guess.** `product_hide` and `product_delist` both carry
  `listings: [{account_id, was}]` — the state each row actually held when it
  went in — and both roll back through `restoreListings()` rather than the
  shared `productRollback()`, which sends every `UPDATE_PENDING` row to
  `LISTED`. That is right for an edit and wrong for anything that can take a
  row out of some other state: a rejected *show* would claim a listing is
  visible while it is still hidden, and a rejected *delist* would do the same
  to the hidden listing it had pulled in. There is a test for each.
  A payload with no `listings` is a row filed before the key existed, and
  there is no recorded `was` for it — so it falls back to `productRollback()`
  under the accounts it did name, rather than quietly restoring nothing and
  stranding every copy on `UPDATE_PENDING` for ever.
- **A rollback puts back the copies this approval took, and no others.**
  `postRollback()` and `productRollback()` both take the account ids the
  approval named (`namedAccounts()`, the same list `approvalCovers()` reads),
  because two approvals can be in flight against one post or one product at
  once. Keyed on the post or the product alone, rejecting an edit on one shop
  sent another approval's in-flight hide back to `LISTED`: the dashboard then
  said on sale while the shop had it hidden, and the hide's own send found
  nothing pending and reported success having done nothing. `postRollback()`
  also leaves `social_posts.status` alone while any copy is still pending, for
  the same reason — one approval's no does not settle another's post.
- **On Lazada, hiding and showing are two different endpoints.** Lazada
  publishes `/product/deactivate` and no `/product/activate`, so the two
  directions cannot be symmetrical. Hiding is `/product/deactivate`, which is
  purpose-built and skips the quality check; it takes **`apiRequestBody`**, not
  the `payload` that `/product/create` and `/product/update` take, and since
  the signature covers whichever name is sent, the wrong one fails as a
  signature error rather than a parameter one. Showing goes back through the
  older mechanism deactivate was built to simplify: `/product/update` carrying
  a SKU whose `Status` is `active`, keyed on the **SellerSku** rather than the
  ItemId. Four things line that up — Lazada's announcement of deactivate says
  sellers previously used UpdateProduct for both directions and that the new
  endpoint skips QC; `/product/update` documents a response `item_status` of
  Active, InActive or Pending QC; `/products/get` returns per-SKU
  `Status: active` and filters on `inactive`; and a production multichannel
  integration toggles a listing with exactly this XML. What is *not* available
  is a request-side field list from Lazada, which sits behind a sign-in — so
  this is the least-guessed option rather than a confirmed one, and it is the
  first thing to doubt if a show starts failing.
  The asymmetry has a consequence: going back through `/product/update` means
  the quality check, so the product can land in `Pending QC` rather than
  visible straight away — the same shape as TikTok's activate.
- **Lazada is one API per country.** `platform_accounts.region` picks the host
  (`LAZADA_HOSTS`, defaulting to `ph`), and a correctly signed call to the
  wrong country's host is still refused, so this is not cosmetic. A shop's
  `credentials.host` overrides it, which is both how the sandbox is reached and
  how the tests point at a mock — the same field the workflows read.
- **One model client, OpenAI-shaped.** `model.js` speaks
  `/v1/chat/completions` and nothing else, because that is what Groq, Together,
  OpenRouter, DeepSeek, Mistral, OpenAI *and* Ollama all serve. Switching
  between a laptop's Ollama and a hosted endpoint is `MODEL_BASE_URL`, not a
  branch. It never decides whether anything is sent, and an empty completion is
  an error rather than a blank card in somebody's queue.
- **Parameterised SQL only.** Validate ids with `assertUuid()`.
- **Every state transition writes `action_logs`,** naming the person (`actor` is the
  user's email, `actor_user_id` the row) or `n8n` for an automated one — and `sender`
  where it was the backend's own sender rather than a workflow, because on a deployment
  with no n8n anywhere, writing `n8n` would be a lie in the one log a seller reads to
  find out what happened. The line belongs **inside** the function that makes the
  change — `recordPostTarget()`, `recordProductListing()`, `recordSentMessage()` — and in
  the same transaction, not in the route around it. A log written by the route alone is
  one the in-process senders never write, and on the polling deployment that is a copy
  that reads "sending" for ever, because the dashboard only refetches when the newest
  log id moves. The action says what happened, so a hide is `PRODUCT_HIDDEN` and a
  delist `PRODUCT_DELISTED`; only a real failure is `PRODUCT_LISTING_FAILED`.
- `/api/internal/*` requires the `x-internal-token` header. It is for n8n, not the browser.

## Conventions

- ES modules, Node 22, no TypeScript. Small files, plain functions.
- Skills live in `skill_catalogue` (reference data, keyed by department) and
  `agent_skills` (which ones a desk has on). `provision_business_agents()` switches them
  all on for a new floor, checkout hands the enabled list to n8n so the prompt is built
  from it, and only an owner may toggle one. Adding a skill means a row in the catalogue,
  not a code change.
- **HR supervises the desks, and supervising is still only drafting.** Seven of
  HR's skills are about the floor's own agents rather than its people: how many
  of a desk's drafts were approved or turned down, the desk being told the same
  thing twice, the one left `WORKING` on a job nobody is coming back for, the
  quiet desk, what a desk has been taught that is careless or out of date, the
  replies that went out unread, and the skills somebody switched off. Every one
  of them reads rows the app already keeps — `approvals`, `agents`,
  `action_logs`, `agent_memory`, `agent_skills`, `reply_rules` — and ends where
  every other desk's work ends: a draft in the queue. **HR cannot pause a desk,
  switch a skill off or forget a memory.** Pausing is an owner's, through
  `requireOwner`; so is toggling a skill and forgetting a memory. If HR's
  supervision ever grew a hand, it would be the catalogue standing in for a
  control, which is exactly what the next rule forbids. The staff skills stay
  because a business still has people.
- **A skill is what a desk is asked to think about, never a control.** The Security desk
  has eleven of them — threat filtering, intrusion watch, brute-force watch, file and
  link safety, impersonation, marketplace scams, what is exposed — and every one ends
  the same way every other desk's work does: a draft in the queue for a person to read.
  None of them scans a file, blocks a login or stops an attack. What actually defends
  this app is in the code: scrypt in `auth.js`, the sign-in throttle, `businessClause()`,
  `requireOwner()`, parameterised SQL, AES-256-GCM in `secrets.js`, and the internal
  token on `/api/internal/*`. Do not let a catalogue row stand in for one of those, and
  do not write a skill summary that implies it does.
- Platforms are `facebook | instagram | tiktok | shopee | lazada | x`, CHECK-constrained
  on `social_post_targets` and `platform_accounts`. Add one there and to `PLATFORMS` in
  `server.js` together, plus a branch in the sync workflows.
- A marketplace will not take a listing without its own category id, logistics and
  weight. `products.platform_meta` holds those per platform, and
  `POST /api/products/:id/publish` refuses up front rather than letting the call fail
  halfway out. `REQUIRED_CREDENTIALS` in `secrets.js` does the same for account keys.
- Each kind of outbound work registers on the approval registry
  (`registerApprovalType`) with the workflow it dispatches to, what that workflow needs,
  and how to put its rows back when it is turned down or nothing takes the job. A kind that
  handles its own rejection also settles its desk, rather than leaving it `WORKING` for a
  revision that is never coming. Adding a kind means a registration, not another branch in
  the approve and reject routes.
- Eleven desks: `Sales, Marketing, CRM, Payments, Inventory, Logistics, Production, Admin,
  HR, Security, Secretary`. `provision_business_agents()` is the only place the layout is decided, and
  `business-lines.js` renames them for the trade — the departments never change, so every
  rule, workflow and filter that keys off one still works.
- **Any trade can open a floor, and its desks know that trade.** `BUSINESS_LINES` carries
  29 of them and `general` for the rest; each renames the desks for the work. What a desk
  *knows* comes from `skill_catalogue.business_types`: null means every business needs it
  (68 of them), a list means only those trades get it (24 more). `provision_business_agents()`
  and `POST /api/agents` both apply that filter, so a desk put back on the floor is the
  desk that left rather than a generic one, and a salon is never offered a builder's job.
  Adding a trade skill is a row, not a code change. Every key in `BUSINESS_LINES` must
  also have a floor in `FLOOR_THEMES` — most borrow the room that fits them closest, and
  falling through to `general` would give a dental clinic a plain office with nothing in
  it that says what the business does.
- The canvas draws **one** office. Every floor uses the same desk coordinates, so drawing
  two at once stands one business's staff inside another's; `App.jsx` scopes the agents and
  passes the business as `floor`, and `FLOOR_THEMES` picks the boards, walls, accent and
  the one piece of kit that says what the business does.
- **The floor fits the box it is given.** Above `NARROW_AT` it is the room as designed —
  `DESIGN_W` × `DESIGN_H`, five desks across at the coordinates `agent_roster()` gives,
  scaled to the box by Phaser's `FIT`. Below it the same room is rebuilt two desks across
  and taller: `resizeTo()` works out the shape, `deskAt()` places each desk by its roster
  index instead of its stored coordinates, the lounge and pantry stack because a 170px
  lounge cannot hold a sofa, and `drawNarrowProps()` puts the feature and the water point
  in the aisles. Scrolling down a page is what a phone is for; scrolling across it is not.
  Three things that cost an afternoon each: the box needs an explicit height or `FIT`
  scales the floor to a parent that is zero tall while the tab is closed and the canvas
  vanishes; `scale.setGameSize()` is what changes the floor under `FIT` (`resize()` only
  touches the canvas); and `refit()` has to run after a reflow, because a position and a
  route from the old floor point somewhere the new one does not have.
- Agent statuses: `IDLE | WORKING | AWAITING_APPROVAL | PAUSED`.
  Approval statuses: `PENDING | APPROVED | REJECTED`. Both are CHECK-constrained; add a
  value in `schema.sql` first.
- Approval `payload_json` shape: `{ type, title, draft, channel, recipient, source, … }`.
  `source` is the original request and is what gets replayed on reject. `channel`
  (`email`, `meta_dm`, `shopee`) drives routing in the dispatch workflow.
- Each figure carries a two-line plate: name, then `role_title`. `separate()` keeps a
  plate-shaped box clear between any two people, walking or not — sized from the plates
  Phaser actually laid out (`plateWidth()`), because "Customer Care Agent" needs a good
  deal more room than `PLATE_W` would guess. `PLATE_H` is deliberately tight: stepping
  around somebody costs twenty pixels of height where backing off costs a hundred of
  width, so the cheap way out is the vertical one. The nudge is capped at `NUDGE_SPEED`,
  **under** walking pace, and that cap is the point in both directions: an uncapped push
  moved people further in one frame than a step did, so two meeting at the same aisle
  corner shoved each other back and forth for ever; a push above walking pace instead
  stops a walker ever reaching a spot next to somebody. Under that cap a crossing will
  overlap for a second or so and cannot be prevented — so the plates are opaque and
  depth-sorted by `y`, and a crossing reads as one card in front of another rather than
  two sets of words mixed together. Each person also carries a fixed `laneX` / `laneY` so
  no two route through the identical waypoint in the first place, and `edgeFor()` keeps
  everyone half a plate off the wall so a name never hangs over the edge.
- **One light, and everything in the room agrees about it.** The glazing along
  the top is the only source, so the daylight on the floor is cast from where
  the glass actually is (`glassRuns()`, two pools on a wide floor and one on a
  phone), it falls off on a curve rather than a ramp, and every shadow in the
  room points away from it — down the screen and a little right. Past the
  daylight the room is lit by fittings overhead (`ceilingLights()`), in pools
  between the desk rows, because the thing that gives a drawn room away is the
  far end being as bright as the near one. If a new object needs a shadow,
  cast it the same way; a symmetrical blob underneath is what makes furniture
  read as a sticker.
- **People and furniture sort against each other by y.** `DEPTH.scene` is one
  band and `sortAt(y)` places everything in it by how far down the screen it
  stands, so somebody walking up the room goes behind the desks and somebody
  walking down passes in front. A desk is two graphics for this reason, not
  one: the desk and its monitor sort at the far edge, the chair at the near
  one, and a person sits between them. A single object could only ever be
  wholly in front of a figure or wholly behind it.
- **A seat is on the near side of the desk, because the monitor faces us.**
  `person.seat` is `desk.y + 44` — at the chair — not behind the screen. Put it
  back up behind the desk and the agent is hidden by their own monitor, which
  loses the one thing the floor is for: seeing who is at their desk.
- **Surfaces are made of something.** `timberTop()` for a round wooden top,
  the plank loop in `drawFloor()` for the boards, `mix()` and `shade()` for
  everything else. Boards are laid one at a time with staggered butt joints
  and a shade each; a window is a hole with a reveal, a view, glass and a
  frame in that order; a worktop has a splashback, an edge and cupboards under
  it. The rule behind all of it: one flat fill is what reads as a diagram, and
  the fix is never a brighter colour, it is a second tone and an edge where
  the light lands.
- Phaser owns the canvas; React never re-renders it. Push data in through
  `scene.syncAgents(agents)`. To add a visual state, extend `applyStatus()` — that is
  also where a status decides what the figure *does* (sit at the desk, stand beside it,
  wander the aisles, stop dead). Movement is in `step()`; `routeTo()` keeps people walking
  the aisles between desk blocks rather than over them.
- Tailwind utility classes only; no separate CSS files beyond `index.css`.
- **A phone gets its own layout out of the same DOM.** Below `lg` the dashboard is seven
  tabs — Queue, Floor, Inbox, Sales, Live, Market, Book — and `onTab(name)` in `App.jsx` returns
  `hidden lg:block` for everything that is not the open one, so there is one tree rather
  than two layouts to keep in step. It opens on Queue because approving is what the app is
  for. `main` carries `env(safe-area-inset-bottom) + 72px` of bottom padding so the tab bar
  never covers the last panel. The floor reflows to the width it is given (see the canvas
  note above), so nothing scrolls sideways — not the strip and not the page.
- The dashboard installs as a PWA. `public/sw.js` must never cache `/api` or `/socket.io`
  — a stale approval queue is worse than no app. Bump `VERSION` in it when the shell
  changes. Phaser runs with `expandParent: false`, or it widens its host div and pushes
  the page sideways on a phone.
- **The app says three things about itself, all in one strip.** `AppBanners.jsx`:
  you are offline, there is a newer version, and this can be installed. None is
  worth a dialog mid-approval. Two details are easy to get wrong and both have a
  comment on them. The worker calls `clients.claim()`, which fires
  `controllerchange` on the **first** registration too — so a first-time visitor
  would be told their brand-new app was out of date; having had a controller when
  the page loaded is what tells an update from an arrival. And `beforeinstallprompt`
  is single-use and Safari never fires it, so iOS gets the Share-sheet wording
  instead of a button that could not work.
- **A manifest that names a missing file fails silently.** Chrome refuses to offer
  an install at all if an icon 404s, and says nothing about why — so the symptom is
  that the install bar never appears for anybody, months later. `tests/pwa.mjs`
  checks every icon, screenshot and shortcut icon is on disk and that each declared
  size is the file's real size, read out of the PNG header.
- **A shortcut is a plain URL, so something has to read it.** The manifest's
  shortcuts are `/?tab=queue` and friends, and the only thing making them land
  anywhere is `App.jsx` reading `?tab=` into its initial state. Remove that and all
  three quietly open the same screen; the suite checks each shortcut names a tab
  that exists.
- Currency is PHP; timezone defaults to `Asia/Manila`.

## Before a deployment is used for real

`docs/DEPLOY.md` writes up both shapes, host-agnostically.

**A container, which is the app as designed.** `backend/Dockerfile` is the whole
build and anything that runs a container will do. The backend holds a `LISTEN`
connection and a Socket.io server open, so it needs a process that stays alive,
and its `DATABASE_URL` must be a direct or session-mode connection rather than a
transaction-mode pooler, which hands out a different backend per statement and
leaves `LISTEN` nowhere to live. Hosting the dashboard separately makes the
`/api` rewrite load-bearing, because the session cookie is `SameSite=Lax`:
pointing a browser straight at the backend's own domain makes sign-in look like
it worked and then arrive signed out on the next request.

**The desks can live somewhere else from the dashboard.** n8n needs a process
that stays alive and Ollama needs gigabytes of RAM holding a model, so neither
can be serverless — but they do not have to be on the same host as the
dashboard either. `docker-compose.agents.yml` runs those two and nothing else,
against a deployed backend, which is what makes a free web tier workable:
`docs/AGENTS.md`. The asymmetry is the thing to understand. n8n reaching the
backend is ordinary outbound https and needs no setup; the backend reaching
n8n cannot work at all until n8n has a public address, because a deployed
backend cannot see a port on somebody's laptop. A tunnel closes that loop,
and the `N8N_*_WEBHOOK_URL` variables have to follow it whenever it changes.
Unset, nothing is faked: an approval with nowhere to go is recorded as such.

**One Vercel project, which trades the push for costing nothing.** The dashboard
is the build output and the backend is the function in `api/`, on the same
origin — so the cookie question disappears rather than being got right. The
queue updates a few seconds late instead of instantly, and that is the whole of
the difference; see the `SERVERLESS` rules above. Two things genuinely do not
work there and must not be sold as if they do: `/uploads` is not served, because
only `/api/*` reaches the function and the filesystem does not survive the
request anyway, so product photos need Vercel Blob or a container; and the
daily record still has nothing calling it. Retention is the exception and the
pattern to copy: `vercel.json` declares a `schedules` entry against a route
that checks `CRON_SECRET`.

`scripts/migrate.js` applies `schema.sql` for hosts that give you no shell to run
`psql` from; running it on every boot is safe for the same reason the schema can
be re-run over an existing volume.

**One connection config, and the pool and every LISTEN client are built from it.**
TLS to the database is decided once in `db.js` — `DATABASE_SSL` is `off`,
`no-verify` or `verify`, defaulting to off for a database on this machine and
`verify` for one over a network, and an `sslmode` already in `DATABASE_URL`
wins. Two reasons it lives in one place. A realtime path that negotiated
differently from the queries is a very slow thing to find, so `connection` is
what both `new Pool` and `new Client` take. And the two URLs an operator
naturally pastes both fail — no `sslmode` goes out in the clear and
`sslmode=require` throws `self-signed certificate` — so `explainConnectionError()`
turns the half-dozen we actually see into the thing to change, and
`assertReachable()` runs one query before the port opens. Without it a wrong
`DATABASE_URL` is an app that starts, serves the login page and answers every
sign-in with a 500, which reads on screen as a bad password. `require` is not a
`DATABASE_SSL` value on purpose: libpq and node-postgres disagree about what it
means.

`node scripts/preflight.js` reads the configuration and the database and prints what
would stop a real seller getting a real message out — an unset `CREDENTIALS_KEY`, the
development `INTERNAL_TOKEN`, a connect redirect that is not https, an account whose keys
will not decrypt, a webhook nobody set, workflows imported but never activated. It changes
nothing and exits non-zero when something would genuinely break. The four webhooks
`senders.js` stands in for — dispatch, post sync, chat, product sync — are warnings
rather than stops, and each names the part that really is lost (taking a Shopee or TikTok
Shop listing down); the other three are still stops, because nothing in this process does
their work. It also warns, whenever the marketplaces are being sent in-process, that those
signers have never been accepted by the real platforms. Run it after every
deployment change; it is faster than finding out from a customer.

## Known gaps (good next tasks)

- Suspending a business leaves its agents in whatever status they held, so a desk that
  was `WORKING` still reads that way when it is restored. Settling them on suspend would
  lose the link to any `AWAITING_APPROVAL` draft, so it is left alone for now.
- The service worker caches the shell only. The dashboard needs the network, so opening
  the installed app offline gets the chrome and an amber bar saying so, not a usable
  queue. That is now at least honest — the bar says nothing is being refreshed and an
  approval will not reach anyone — but it is still not offline review, which would need
  the approvals cached, and that is a product decision rather than a refactor.
- There is still no password *reset* — only a change, which needs the current one. Somebody
  who has genuinely forgotten theirs needs `scripts/reset-password.js` and a shell, or
  somebody with database access. A real reset means email, and there is none in the stack.
- `NewOfficeDialog` still wears the dashboard's slate-and-sky palette inside the Control
  Room's brown-and-gold one. It reads fine and works, but it is a visible seam where the
  dialog moved; restyling it is a pass over one file and nothing else depends on it.
- Closing an office is forever-ish for its owner and instant for everyone on it: a
  reviewer standing on that floor loses it the moment the owner clicks, with no warning
  and no say. That is the right default for a shop the owner is shutting, but a floor
  with several people on it has no "are you sure, this affects N others" and no notice
  to them afterwards — they simply find it gone. Telling them would need somewhere to
  tell them, and this app has no mail.
- Nothing sweeps closed offices. A floor closed two years ago still holds every row it
  ever had, which is the point, but nothing ever reclaims it and nothing reports how much
  is sitting there. A real delete — the operator's, after a cooling-off period — is the
  obvious next step, and it has the same question `DELETE FROM users` has about the
  history that names it.
- Nothing deletes an account. Switching one off is reversible and keeps its grants, which
  is the right default, but an account created by mistake stays in the list for ever and
  `DELETE FROM users` is psql. It would have to decide what happens to the `action_logs`
  and `approvals` rows that name the person, which is why it is not a one-liner.
- Inventory, HR, Admin, Logistics, Security and Production agents are seeded and
  rendered but have no n8n workflow of their own. Sales, CRM, Payments and Marketing do.
- The marketing round runs at 09:00 and drafts one promo per floor. It does not know
  what it posted last week — there is no record of which product was promoted when, so
  on a floor with one in-stock product it will keep writing about that product. Picking
  by "least recently promoted" needs a column; it is a row and a join, not a redesign.
- `POST /api/posts/ask` answers 202 as soon as n8n takes the job, and nothing tells the
  dashboard whether the model actually produced anything. A caption that never arrives
  looks like nothing happened. The desk does go back to IDLE, so the floor is honest
  even when the screen is quiet.
- Lazada's statement endpoint does not carry its order lines, so a Lazada payout
  reconciles against nothing and is recorded saying so. Matching it needs
  `/finance/transaction/detail/get` per order.
- A live checkout link is whatever `LIVE_CHECKOUT_BASE` points at. TikTok's own cart is
  the right target there and is not wired; on Facebook, with Live Shopping gone, the seller
  has to have a checkout of their own. `LIVE_REPLY_WEBHOOK_URL` is the other half: there is
  no open API that writes a comment into a live room, so getting the desk's approved line
  in front of the room is still the seller's own plumbing. With either unset the claim is
  recorded `HELD` with `LIVE_CLAIM_NOT_ANSWERED` naming the variable — it must never read
  as a checkout that was sent.
- A customer with no platform id is matched on their name alone, so two different
  buyers called "Maria Santos" on the same shop with no handle between them are one
  customer, and their histories are merged on screen. Every marketplace channel sends
  a handle, so in practice this is the email channel and hand-filed threads; there is
  nothing better to key on without asking a person to split them, which no screen does
  yet.
- A customer is per shop, deliberately, so one person who buys from a floor's Shopee
  shop and messages its Facebook page is two customers with two histories. Merging
  them would mean deciding that two platform ids are one human, which nothing here
  can know. A "these are the same person" button is the obvious next step and has to
  be a person's judgement, not a guess.
- Assigning a customer to a desk is a note, not routing: nothing reads `agent_id` when
  a reply is drafted. Making it route would mean `deskFor()` consulting the customer,
  and then a removed or paused desk would need a fallback — which is a product
  decision, not a refactor.
- `connect_states` rows are swept only by their expiry index, not by a job.
- Nothing schedules the daily record. `POST /api/internal/notes/daily` exists and is
  correct, but no workflow calls it, so a deployment that wants the book written every
  evening has to add a cron node of its own. It is also the one write in the app that
  does not reach an open dashboard by itself: `business_notes` has no NOTIFY trigger, so
  the panel picks a new record up on its next load rather than the moment it lands.
- The book has no date filter and no paging. Searching finds a note; scrolling back
  through a year of daily records is not something the panel does yet.
- Nothing ages a memory out. A row that has not been read into a prompt in six months
  sits there scoring against the cap, and the only way it leaves is an owner forgetting
  it. `used_count` and `last_used_at` are on the row and on screen so the dead ones can
  be spotted, but nothing acts on them — a sweep that forgot things by itself is a
  product decision, not a refactor.
- Memory is a flat list, not a retrieval. Every run gets the same top `MEMORY_LIMIT`
  rows whatever the job in front of it, so a Sales desk answering about delivery still
  carries what it learnt about pricing. Picking the relevant ones would need embeddings
  and a second model call; the cap plus an owner reading the panel is the honest
  mitigation for now.
- Nothing stops a desk learning something wrong. A reviewer who rejects with a careless
  sentence has taught the desk that sentence, and it will shape every draft until
  somebody forgets it. The panel is the mitigation: it shows what was learnt, from whom,
  and whether it has ever been used.
- No workflow writes memory yet. `POST /api/internal/agents/:id/memory` exists and is
  tested, but the shipped workflows do not call it, so today every memory comes from a
  person — directly, or through a rejection.
- An uploaded photo is written before the product is saved, so abandoning the form leaves
  the file behind. Nothing sweeps `uploads/`, and deleting a product does not delete its
  pictures — a listing already on a marketplace may still be pointing at them.
- A live order is matched to its session by the room id when the platform gives one, and
  otherwise by "this shop has exactly one stream open". TikTok Shop's order API does not
  carry the room, so on TikTok it is always the second. Two streams on one shop at once
  and neither is attributed.
- The in-process senders now cover every channel the app has, including taking a listing
  down on all three marketplaces, but no marketplace signer has ever had a request
  accepted by the real platform — see the signer rule above. The delist endpoints were
  settled against Shopee's own published schemas (`api_id` 615 `delete_item`, 622
  `unlist_item`) and a verbatim mirror of TikTok's doc page plus a generated SDK, which is
  also where the `data.errors` trap came from. Nothing about a delist is guessed now, but
  nothing about it has been run against a real shop either, and it is the one action here
  that a seller cannot undo.
- Lazada chat replies go to `/im/message/send` with `template_id: '1'`, which is what the
  workflow has always sent. Lazada's IM templates are per seller, so a shop whose
  template 1 is not a plain text message would need that number to come from the account
  rather than a constant.
- Showing a hidden listing again is the least-confirmed call in here. Shopee and TikTok
  Shop both publish an endpoint for it; Lazada does not, so it goes back through
  `/product/update` with a SKU status — see the rule above for why that is the right
  guess and what would disprove it.
- Two of the three put a shown product back through review rather than straight back on
  sale: TikTok's `products/activate` moves it to `Pending`, and Lazada's update route runs
  the quality check. The row reads `LISTED` as soon as the platform accepts the request, so
  for a while the dashboard is ahead of the shop. TikTok has a product-status webhook that
  would close its half of that gap; nothing consumes it, and Lazada would need a poll of
  `/product/item/get`.
- The TikTok listing senders still use `/product/202309/products` for create and edit,
  and TikTok has since published `PUT /product/202509/products/{id}` and
  `POST /product/202509/products/{id}/partial_edit`. 202309 is what the shipped workflow
  uses and is still served, so the two agree; moving both to 202509 is a version bump to
  make deliberately rather than a bug to fix in passing.
- A TikTok post goes up at `privacy_level` `PUBLIC_TO_EVERYONE` unless
  `TIKTOK_PRIVACY_LEVEL` says otherwise, and that is deployment-wide rather than per
  account or per post. An app still in TikTok's unaudited state may only post privately,
  so a seller in that state has to set the variable or every post is refused.
- `post_mode` is `DIRECT_POST`, so an approved TikTok post is published rather than
  landing in the seller's drafts. That is the right behaviour for a gate a person already
  passed, but it does mean TikTok is the one platform here with no second look inside its
  own app.
- Email in-process needs `EMAIL_API_URL`, `EMAIL_API_KEY` and `EMAIL_FROM`, shaped like
  Resend's one POST. Unset, an approved email reply is recorded as not sent, naming the
  three variables. There is still no mail sending anywhere else in the stack.
- `workflow_approval_dispatch.json` has real Meta and Shopee senders; the email branch is
  still a placeholder node, and a channel it does not route falls through to a no-op. An
  inbox reply does not come here at all — it goes to `N8N_CHAT_WEBHOOK_URL`, and with that
  unset to the senders in this process, never here. Its `messenger_reply` kind is now only
  reached by rows filed before Messenger moved into the inbox; new ones are `chat_reply`.
- A chase cannot reach a buyer who has never written. `chaseThread()` finds a thread or
  there is none, and with none the approved chase is recorded unsent, naming the buyer and
  the shop. That is the honest answer — the marketplaces have no API for opening a
  conversation — but it means the unpaid round can file chases that can never go out, and
  nothing warns the seller at filing time. Refusing in the route would need the same lookup
  twice; whether an unsendable chase is still worth filing (somebody may chase by phone) is
  a product decision.
- A send that the platform took but this process could not write down leaves the copy on
  `PUBLISH_PENDING` or `UPDATE_PENDING`, reading "sending" with `unrecorded` on the
  dispatch result and a line in the log. That is deliberate — the alternative duplicates
  the post — but nothing reconciles it afterwards, so the row stays there until somebody
  looks. A reconcile would mean asking each platform what it holds.
- `workflow_product_sync.json` still only creates and edits listings. Hiding and delisting
  go in-process on every deployment because of that (see the rule above), so a seller who
  wants those in n8n needs branches the shipped workflow does not have: a Switch on
  `body.action` ahead of `One Item Per Account`, which would also have to read its copies
  from `payload.listings` as well as `payload.account_ids`. Until then the `action` the
  backend sends is only of use to a workflow somebody has written themselves.
- Auto-reply is screened, not understood. `screenReply()` reads words, not meaning: a
  buyer who is furious in words none of the lists contain gets an automatic answer, and a
  reply saying "no discounts po" is held because it contains "discount". The first is the
  one that matters, and the honest mitigation is `max_in_a_row` plus an owner reading the
  inbox, not a longer word list. Sentiment would need a second model call per message.
- Nothing rate-limits auto-reply. A buyer who sends thirty messages gets thirty runs, each
  one an Ollama call, and `max_in_a_row` only stops the run of *unread* answers in a single
  thread. A flood across many threads is not capped anywhere.
- `escalate_words` ships with English and Tagalog, and that is all. A seller whose buyers
  write Bisaya, Ilocano or Hiligaynon has to add their own, which the Inbox now lets them
  do — but nothing prompts them to, and nothing notices that every held reply on a floor
  was held by the same word.
- `max_in_a_row` is still API-only. The words and the switch are on screen; the number of
  unread answers a thread may have is not.
- Nothing imports the workflows into n8n. `docker-compose.yml` mounts `./workflows` at
  `/workflows` and the README gives the one-line import, but a fresh stack has an empty
  n8n until somebody runs it — and an imported workflow still has to be activated by hand.
- `neverError: true` is set on most workflow HTTP nodes so one failing call does not abort
  a run. Where a downstream node reads the result that is right; where it does not, a
  failed call is invisible. Worth a pass before trusting a deployment.
- Reject always replays through `N8N_RETRY_WEBHOOK_URL` (the sales webhook). Once other
  departments have workflows, route retries per department.
- External LLM fallback (when Ollama is down) is not implemented.
- Uses plain PostgreSQL. `schema.sql` also runs on self-hosted Supabase, but the realtime
  layer here is LISTEN/NOTIFY, not Supabase Realtime.
- Avatars are drawn with primitives; `avatar_sprite_key` only selects a colour.
