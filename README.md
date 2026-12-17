# Virtual Office

Multi-tenant, self-hosted AI "virtual office". Each business gets nine
autonomous agents — one per department — that draft work through n8n and a
local Ollama model. Nothing reaches a customer until a human approves it on the
dashboard floor plan.

The brief is in [`docs/BLUEPRINT.md`](docs/BLUEPRINT.md); the working notes for
Claude Code are in [`CLAUDE.md`](CLAUDE.md).

## Run the stack

```bash
cp .env.example .env
docker compose up -d --build
docker compose exec ollama ollama pull llama3.1   # first run only

# Nobody can sign in until this exists. There is no sign-up page.
docker compose exec backend node scripts/create-user.js \
  --email you@example.com --name "You" --business BIZ_ELEC --role owner
```

For yourself, as the person running the deployment rather than any one business:

```bash
docker compose exec backend node scripts/create-user.js \
  --email boss@example.com --name "You" --platform-owner
```

That account opens the **Control Room** instead of a floor. See *Running this as a
platform* below. **There is only ever one of these** — the database enforces it. To hand
it to someone else:

```bash
docker compose exec backend node scripts/transfer-owner.js --to them@example.com
```

That prints a generated password once. Pass `--password` to choose your own (10
characters minimum), omit `--business` to grant every business, and repeat
`--business` for several. `scripts/reset-password.js` changes a password later
and signs that account out everywhere.

| Service | URL |
| --- | --- |
| Dashboard | http://127.0.0.1:5173 |
| Backend API | http://127.0.0.1:4000/api/health |
| n8n | http://127.0.0.1:5678 |
| Postgres | `postgres://office:office@127.0.0.1:5432/virtual_office` |

Every port is bound to `127.0.0.1` in this file — it is the development setup.
See **Deploying it online** below for the version that faces the internet.

**Nothing is automated until the workflows are in n8n.** A fresh stack starts
with an empty n8n: the dashboard works, the approval gate works, and no draft
is ever written, because every agent's work comes from a workflow. The
directory is mounted into the container, so all of them go in at once:

```bash
docker compose exec n8n n8n import:workflow --separate --input=/workflows
docker compose restart n8n
```

Then open http://127.0.0.1:5678 and **activate** each one — an imported
workflow is inactive, and an inactive workflow's webhook returns 404. There
are eight; `workflow_sales_lead.json` and `workflow_marketplace_chat.json`
are the two that make the floor do anything on day one.

They read `BACKEND_URL`, `OLLAMA_URL`, `OLLAMA_MODEL` and `INTERNAL_TOKEN`
from the environment `docker-compose.yml` already sets. The marketplace and
Meta credentials are per connected account and come from the backend at run
time; the `$env` ones in `docker-compose.yml` are for the two workflows that
have not been moved over yet (see **Known gaps**).

## Checking it before you trust it

```bash
docker compose exec backend node scripts/preflight.js
```

Reads the configuration and the database and says what would stop a real seller
getting a real message out: an unset key, the development token, a redirect a
marketplace will refuse, a shop whose credentials will not decrypt, a webhook
nobody set, workflows imported but never activated. It changes nothing and
exits non-zero when something would genuinely break.

## Putting the dashboard on Vercel

Vercel can host the **dashboard**. It cannot host the rest of this app, and that is not a
configuration problem: `backend/server.js` holds a Socket.io server and a Postgres
`LISTEN` connection open for the life of the process, and n8n and Ollama are long-running
servers of their own. Serverless functions are request-scoped, so none of that fits. The
API, Postgres, n8n and Ollama need a real host — `docker-compose.prod.yml` is built for
exactly that and already keeps everything but the dashboard off the public network.

So the split is: Vercel serves the static dashboard, and a `rewrites` block in the root
`vercel.json` sends `/api`, `/uploads` and `/socket.io` to your API host. That keeps both
on **one origin** as
far as the browser is concerned, which matters twice — the session cookie is
`SameSite=Lax` and would not be sent cross-site, and `OAUTH_REDIRECT_BASE` has to be the
dashboard's own origin or every marketplace callback arrives signed out.

**1. Import the repo.** On vercel.com: *Add New → Project*, import
`jcem0615-rgb/virtual-automation`, and leave **Root Directory** at the repository
root — **do not set it to `frontend`**. The root `vercel.json` builds the dashboard
*and* deploys the backend as the function in `api/`, on one origin. Pointing the root
at `frontend` builds the dashboard alone, and `/api/*` then reaches nothing: that one
setting is the whole difference between a working deployment and a login form that
cannot sign anybody in.

Framework Preset *Other*; leave the build, output and install commands blank, because
`vercel.json` already sets them.

**2. Give it a database and its variables.** `DATABASE_URL` wants a direct or
session-mode Postgres connection — on Supabase that is the **Session pooler**, because
the direct host is IPv6-only on the free plan and Vercel is IPv4. Then `DATABASE_SSL`,
`CREDENTIALS_KEY`, `INTERNAL_TOKEN`, `PUBLIC_URL`, `OAUTH_REDIRECT_BASE`, and
`VITE_REALTIME=off`. `docs/DEPLOY.md` has the full table and what each one does.

**3. Tell the backend where it lives.** On the API host:

```bash
PUBLIC_URL=https://your-project.vercel.app          # uploaded photos are served on this
OAUTH_REDIRECT_BASE=https://your-project.vercel.app # marketplace callbacks land here
COOKIE_SECURE=true
TRUST_PROXY=1                                       # so Express sees https behind Vercel
```

You do **not** need `CORS_ORIGIN`: the rewrites keep it same-origin, which is the whole
point of doing it this way.

**One caveat that does not go away.** Vercel's rewrites do not carry a WebSocket upgrade,
so the realtime approval queue falls back to HTTP long-polling. It works — Socket.io
negotiates it by itself — but it is not a socket, and on a busy floor you will feel it.
Serving the dashboard from the same host as the API, which the nginx in
`docker-compose.prod.yml` already does, avoids the problem entirely and is the simpler
deployment. Vercel is worth it if you specifically want the CDN and the free TLS.

## Deploying it online

```bash
cp .env.example .env          # set POSTGRES_PASSWORD and INTERNAL_TOKEN to real secrets
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
docker compose exec backend node scripts/create-user.js --email you@example.com --role owner
```

The overlay publishes **only** the dashboard. Postgres, Ollama, the API and n8n stay
on the internal network; reach the n8n editor through an SSH tunnel
(`ssh -L 5678:localhost:5678 your-host`).

Before you point a domain at it:

- **Terminate TLS in front of it** (Caddy, nginx, a load balancer, Cloudflare). The
  session cookie is set `Secure`, so sign-in will not work over plain `http` unless you
  set `COOKIE_SECURE=false` — which sends the cookie unencrypted. Don't.
- **Change `POSTGRES_PASSWORD` and `INTERNAL_TOKEN`.** The defaults are development
  values and `INTERNAL_TOKEN` is the only thing standing between the internet and an
  endpoint that files approvals.
- **Set `TRUST_PROXY`** to the number of proxies in front of the backend, so sign-in
  throttling sees real client IPs rather than the proxy's.
- Accounts see only the businesses they are granted. Give each person the minimum.

## Who can do what

| | Reviewer | Owner | Platform operator |
| --- | --- | --- | --- |
| See the floor and the queue | ✅ | ✅ | only where granted |
| Approve / reject a draft | ✅ | ✅ | only where granted |
| Pause or resume an agent | ❌ | ✅ | only where granted |
| Let the desk answer buyers unread | ❌ | ✅ | only where granted |
| Open / suspend a business | ❌ | ❌ | ✅ |
| Create accounts | ❌ | ❌ | ✅ |
| Read any draft, anywhere | — | own business | **never** |

Roles are per business, so the same person can own one and review another. The checks
are in the routes, not just the buttons: a reviewer who posts the pause request by hand
gets a 403.

## Running this as a platform

A platform operator account lands in the **Control Room**. From there you can open a
business (and choose which desks it opens with), hand its owner an account, suspend or
restore it, and watch every floor's activity: who is working, what is waiting, how many
approvals went through, when each office was last busy.

What you cannot do is read anyone's work. The platform endpoints never return draft
text, feedback, recipients or payloads, and an operator account holds no membership in
any business — so the ordinary tenant-scoped routes return 403 and 404 for it, exactly
as they would for a stranger. If you need to see inside a business, its owner grants you
an account like anyone else, and that grant is visible to them in the accounts list.

Suspending a business closes it completely without deleting anything: it leaves its
own people's scope, so its floor, drafts and sockets all go dark for them, and n8n is
refused as well — a checkout or a filed draft comes back 423 and the run aborts. A run
already in flight can still release its desk, so nothing is left stuck in `WORKING`.
Restoring brings it all straight back, pending drafts included.

## Installing it on a phone

The dashboard is a PWA, so it installs to the home screen and opens without browser
chrome. It needs HTTPS, which the deployment instructions above already assume.

- **Android / Chrome** — open the site and take the install prompt, or ⋮ → *Add to Home
  screen*.
- **iPhone / Safari** — Share → *Add to Home Screen*. iOS only offers this in Safari.

What you get is the real dashboard, full screen, with the floor scaled to the phone and
the desk list underneath as the thing you actually tap. Approve, reject and pause all
work the same.

It is not an offline app. The service worker caches the shell and the build assets so it
starts fast, but it deliberately never caches `/api` or the socket — a stale approval
queue would be worse than no app at all. Open it without a connection and you get the
dashboard chrome and a failed sign-in check.

## What each agent is good at

Every desk comes with its department's skills switched on — the Marketing agent has a
**social media ads manager**, a content calendar, copywriting, promo planning and
performance reporting; Sales has lead qualification, quoting, follow-ups, booking and
upsells; CRM has DM replies, review responses, history recall, escalation triage and
satisfaction follow-ups; the Secretary keeps the book; and so on through Inventory, HR,
Admin, Logistics and Production.

**Security** has the longest list, because a small business selling online meets a lot
of people acting in bad faith: threat filtering, intrusion watch, a brute-force and
password watch, file and link safety, impersonation and machine-written content,
marketplace scam patterns (the fake proof of payment, the swapped item on return, the
COD address that never takes delivery), and what of yours is reachable without signing
in.

Read that list for what it is. A skill tells the desk what to *look at and write to you
about* — it files a draft in the queue like every other desk. **It is not a control.**
Nothing in the catalogue scans a file, blocks a login or stops an attack. What actually
defends the app is in the code: passwords hashed with scrypt, a throttle on sign-in,
every query scoped to your business, owner-only routes checked server-side,
parameterised SQL, marketplace keys encrypted with AES-256-GCM, and a separate token on
the endpoints n8n uses. The Security desk is a pair of eyes that reports; the locks are
elsewhere.

Click an agent to see the list. An **owner** can switch any of them off, and that
changes what the model is asked to do: `/api/internal/agents/checkout` hands n8n the
enabled skills, and the workflow builds its prompt from them. Reviewers see the list but
cannot change it.

Skills are reference data in `skill_catalogue`, keyed by department, so adding one is an
INSERT rather than a code change.

## Social posts, kept in sync

The app is where a post is written and edited; the platforms hold copies. Each post
shows the platforms it is on and the state of each copy.

- **Writing one** — **Write a post** in the Market tab: a title, the text, a photo off
  your phone, and which of your pages or accounts it is for. That saves a **draft**. A
  draft reaches nobody; sending it is a separate click.
- **Letting the Marketing desk write it** — in the same composer, pick a product (and
  anything you want mentioned) and press **Ask Marketing**. The desk is claimed, the
  prompt is built from the skills that desk has switched on, your local model writes the
  caption, and it lands in the approval queue with the product's photo on it. Nothing
  reaches a page until you approve it. It also runs itself at 09:00, one promo per floor.
- **Syncing in** — n8n posts to `/api/internal/posts` with the platform and that
  platform's own id. Re-syncing the same post updates the copy here instead of
  duplicating it.
- **Editing** — edit the text in the app and choose which platforms it should go to.
  If the post is already live anywhere, **saving does not publish**: it files an approval
  like any other outbound work, and those platform copies show as *updating*.
- **Sending it out** — a post that is not on a platform yet gets a **Send it out**
  button. That files an approval too; nothing goes out unapproved.
- **Approving** sends it. `workflow_post_sync.json` publishes or edits each copy
  depending on whether that platform already holds one, and reports back per platform, so
  the dashboard shows exactly which copies went out and which did not, with the reason.
- **Rejecting** discards the edit; the live copies are never touched. Rejecting a promo
  the Marketing desk wrote is different: that is feedback on the caption, so the brief
  goes back to the desk with what you said and it rewrites the same post.

The list has a **filter per platform**, so you can work on one channel at a time instead
of scrolling a mixed feed.

### What each platform can actually do

| | Publish a new post | Edit a live post |
| --- | --- | --- |
| **Facebook** | ✅ `/{page-id}/photos` with a picture, `/{page-id}/feed` without | ✅ `POST /{post-id}` |
| **Shopee** | ❌ a listing needs a category, attributes and logistics — create it in Seller Centre | ✅ `product/update_item` |
| **TikTok** | ✅ Content Posting API, needs an image or video | ❌ no edit endpoint exists |
| **Instagram** | ✅ `/{ig-id}/media` then `/media_publish`, needs an image | ❌ captions cannot be edited through the API |
| **Lazada / X** | ❌ not wired | ❌ not wired |

Where a platform cannot do something, the workflow marks that copy **failed with the
reason** instead of skipping it quietly — so the dashboard never shows a post as sent
when it was not.

**Set `PUBLIC_URL`.** Every one of these platforms fetches the picture over HTTP from
its own servers while it builds the post or the listing, so an uploaded photo has to be
on an address they can reach. With `PUBLIC_URL` set, `POST /api/uploads` hands back
`https://your-host/uploads/…`; without it the photo is only a path on your machine, the
senders refuse the copy and say so, and `preflight.js` stops.

**Shopee** needs `SHOPEE_PARTNER_ID`, `SHOPEE_PARTNER_KEY`, `SHOPEE_SHOP_ID` and
`SHOPEE_ACCESS_TOKEN` from the Open Platform console. Every call is signed
`HMAC-SHA256(partner_id + path + timestamp + access_token + shop_id)` under your partner
key. The access token is per shop and expires in hours, so refresh it on a schedule.
`SHOPEE_HOST` switches region or sandbox. The same credentials power the Shopee branch of
the dispatch workflow, which answers buyer chats through `sellerchat/send_message`.

**TikTok** needs `TIKTOK_ACCESS_TOKEN` with `video.publish` / `photo.publish`, an audited
app, and the media URL's domain verified with TikTok. A `.mp4`/`.mov`/`.webm` media URL
goes out as a video, anything else as a photo post.

**Facebook** needs `META_PAGE_ID` to publish something new; editing only needs the post
id it already has.

## Selling: shops, products and listings

A business can connect **several accounts on the same platform** — two Shopee shops and a
Lazada seller account are three separate places the same product can live.

**Connect a shop** in *Connected accounts* on the floor (owners only). Each needs its own
keys:

| Platform | Needs |
| --- | --- |
| Shopee | `partner_id`, `partner_key`, `shop_id`, `access_token` |
| Lazada | `app_key`, `app_secret`, `access_token` |
| TikTok Shop | `app_key`, `app_secret`, `access_token`, `shop_cipher` |
| Facebook / Instagram | `page_access_token` |

Credentials are encrypted with AES-256-GCM before they are stored, and **never come back
to a browser** — the panel shows which fields are set and nothing else. Only the
automation reads them, through a token-gated endpoint that logs every read. Set
`CREDENTIALS_KEY` (32 bytes, base64) before connecting anything:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Each account syncs on its own and can be paused without touching the others.

**Add a product** in *Products*, then **choose which shops carry it**. Listing it files an
approval like any other outbound work; approving it is what creates the listing. Each shop
reports its own result, so you can see that Shopee took it and TikTok refused, with the
reason.

Marketplaces insist on their own category id, a shipping channel and a weight before
they will accept a listing, so those are asked for up front — a product with no category
for Shopee is refused here rather than failing halfway out.

The list filters **per platform and per account**, so two shops on the same marketplace
never get mixed up.

### What each marketplace can do

| | Create a listing | Edit a live one |
| --- | --- | --- |
| **Shopee** | ✅ `product/add_item` | ✅ `product/update_item` |
| **Lazada** | ✅ `/product/create` (XML payload) | ✅ `/product/update` |
| **TikTok Shop** | ✅ `products/202309` | ✅ same endpoint, by id |

Each is signed the way that marketplace documents it: Shopee over
`partner_id + path + timestamp + access_token + shop_id`, Lazada over the path plus its
parameters sorted and concatenated, TikTok Shop over the app secret wrapping the sorted
parameters and the body. The Lazada host follows the account's region.

## Connecting a Facebook or Instagram page

The CRM agent answers Messenger and Instagram DMs. A Meta message is filed as an inbox
thread like a Shopee or Lazada chat, so it has history, the product it is about, and the
same two outcomes: the reply waits for you, or — if you switched that channel on — the
desk sends it itself. See **Letting the desk answer by itself** below.

**1. Make the webhook reachable.** Meta has to be able to call n8n. The production
overlay publishes only `/n8n-webhook/` for that, so your webhook URL is:

```
https://your-domain/n8n-webhook/messenger
```

The n8n editor stays private — reach it over an SSH tunnel.

**2. In the Meta app dashboard** (developers.facebook.com), add the **Messenger**
product, connect your page, and generate a **page access token** with `pages_messaging`.
Copy the **app secret** too.

**3. Put them in `.env`:**

```bash
META_VERIFY_TOKEN=any-string-you-invent
META_APP_SECRET=from-the-app-dashboard
META_PAGE_ACCESS_TOKEN=the-page-token
META_BUSINESS_CODE=BIZ_ELEC        # which business this page belongs to
```

Then `docker compose up -d` so n8n picks them up.

**4. Import `workflows/workflow_messenger_inbound.json`** in the n8n UI and activate it.
Back in the Meta dashboard, add the callback URL above with your verify token and
subscribe the page to the `messages` field. Meta calls the URL once to verify; the
workflow echoes the challenge back.

**5. Import `workflows/workflow_approval_dispatch.json`** (or re-import it if you had the
earlier version) and activate it. That is the half that actually sends: on approval it
posts the text to the Graph API as your page.

Then message your page. The CRM desk picks it up, drafts a reply, and it appears in your
queue. Approve it and it goes out; reject it with feedback and the model rewrites.

A few things worth knowing: Meta's standard messaging window is 24 hours after the
customer's last message, so a draft approved late may be refused by the API. Every
delivery is checked against `X-Hub-Signature-256` using your app secret — if it is wrong
the workflow drops the message rather than answering it. And if a human has paused the
CRM desk, the run aborts with 423 and the conversation is left alone.

Instagram DMs use the same Send API: add the Instagram product to the same app and
subscribe that account.

**Other channels.** `workflow_approval_dispatch.json` routes on
`payload_json.channel`, so adding WhatsApp, Shopee, Viber or email is a matter of adding
a branch to that switch and a sender node. The approval gate stays where it is.

## Letting the desk answer by itself

Everything else in this app waits for you. This is the one thing that does not have to,
because a buyer on Shopee or Messenger who asks "available pa po?" expects an answer in
seconds, and a seller who replies tomorrow has lost the sale.

It is **off on every channel** until you turn it on. In the **Inbox**, under *Let the desk
answer by itself*, there is one switch per channel — Shopee chat, Lazada chat, TikTok DM,
Messenger, Instagram DM, email. Only an **owner** can flip one, and flipping it is written
to the activity log with your email on it.

With a channel on, a buyer message still goes the whole way round — the CRM desk is
claimed, your local model writes the reply from the thread, the product's real price and
the real stock count — and then **the backend decides whether it goes out or waits**.
It waits, exactly as before, when:

- the model said it had to guess, or said a person should take this one;
- the model's answer did not come back in the agreed format at all (no verdict is not a
  yes);
- the buyer's message contained any of the channel's **escalate words** — refund, return,
  cancel, complaint, damaged, scam, lawyer, warranty, *reklamo*, *palit*, *hindi dumating*,
  and `bot` / `human` / `manager`, so a buyer asking who they are talking to always gets a
  person;
- the reply itself **promises something** — a refund, a discount, free delivery, a date, a
  replacement. This one is blunt on purpose and will occasionally hold a perfectly good
  reply. That is the cheap mistake;
- the thread already has **three answers in a row** that nobody read. A buyer still asking
  after three goes is a buyer the model is not helping. Any reply you approve yourself
  resets that count.

What goes out is written down the same way an approved reply is: an approval row that
reached `APPROVED` with `auto` on it instead of your email, both halves in the activity
log, and the message marked **answered by the desk** in the thread, next to the ones marked
*approved by you*. Nothing is hidden from you after the fact.

**Pausing the CRM desk stops all of it, immediately** — that is the stop button, and it
also stops the drafting. Suspending the business does the same.

**Editing the words.** Next to each channel's switch is a **_n_ words** button. It opens
that channel's list: every word as a chip you can take off, and a box to add more — commas
or Enter, so you can paste a dozen at once. Nothing is saved until you press **Save
words**, and **Put the defaults back** restores the set it shipped with, so deleting
"refund" is never a one-way door. A reviewer can read the list; only an owner can change
it. The list is per channel and per business, and `PATCH /api/reply-rules/:id` does the
same thing if you would rather script it.

What it will not do: it does not understand the buyer, it reads words. Someone furious in
words that are not on the list will get a polite automatic answer. Turn it on one channel
at a time, read the inbox for a few days, and add the words your own buyers actually use.

## The server, and what the desks remember

Until now a desk started every job knowing two things: the skills its department has
switched on, and the request in front of it. That was all. You could turn the same draft
down every week with the same sentence and it would write it again, because the sentence
went into one revision and then nowhere.

There is a **server** in the office now — you can see it on the floor, against the
right-hand wall, lights going when the desks are busy — and each desk keeps what it
has learnt on it. Open **Floor** and the panel under the desks shows the lot.

Three kinds:

- **Fact** — something true about the business. *Delivery to Cavite is two working days.*
- **Preference** — how you want the work done. *Open in Tagalog unless the buyer wrote in English.*
- **Correction** — what a reviewer said when they turned a draft down.

**Corrections write themselves.** When you reject a draft, the box has *Keep this so the
desk remembers it next time* ticked. Leave it ticked and your reason is on the server
before the revision is even written; from then on every draft that desk produces is built
with it. Untick it for the genuinely one-off no — wrong customer, my mistake.

You can also teach a desk directly, and telling it the same thing twice replaces the old
version rather than stacking two — so correcting a price is just saying the new one.

Each desk's chip shows how much it holds against the cap (`2/40`). A run carries at most
forty, pinned first, then whatever has been useful most recently. Past that nothing is
deleted — it stays on the server and stays on screen, it just is not read into the next
job. **Pin** what must always be carried. Only an **owner** can **forget** something,
because it changes every future draft from that desk.

What it will not do: it does not work out which memories are *relevant* to the job in
front of it. Every run gets the same top forty, so a desk answering about delivery still
carries what it learnt about pricing. And nothing ages a memory out — `used_count` on
each row tells you which ones no prompt has ever needed, but you are the one who decides.

**Nothing on the server is ever sent anywhere.** A memory is read into a prompt, never
dispatched — which is why writing one needs no approval. What the desk writes *next* is
outbound and goes through the queue exactly as before.

## The Secretary, and the book

The eleventh desk sits at reception and does the one job nobody else on the floor does:
it remembers. Open **Book** (a tab on a phone, a panel on the dashboard) and you get the
business's own record — four kinds of entry, all of them internal:

- **Note** — anything worth remembering. *Supplier rang, galvanised pipe goes up 8% in
  March, quote before then.*
- **Minutes** — what was agreed, and by whom.
- **Handover** — what the next person needs to know to pick this up.
- **Daily record** — written by the desk itself, once a day.

You write the first three. The **daily record** the Secretary writes on its own, and it
is counted rather than composed: how many drafts were approved and turned down, how many
replies went out and how many of those the desk sent by itself, how many buyers wrote,
how many orders and for how much, and which threads nobody has answered yet. The model
never sees it, because a figure a model guessed is worse in a book than no figure at all.
A quiet day says so in a sentence instead of printing a column of noughts. Run it from
n8n on a schedule:

```bash
curl -X POST http://localhost:4000/api/internal/notes/daily \
  -H 'x-internal-token: dev-internal-token' -H 'content-type: application/json' \
  -d '{"business_id":"<uuid>"}'
```

Running it twice rewrites the same day's entry rather than filing a second one.

Any note can be **pinned** to the top, corrected, or (an owner only) thrown away — and
the activity log keeps that it existed either way. A note can be attached to an order, a
product, a buyer or a shop, and the chips under its heading say so; it cannot be attached
to another floor's. Search looks through subjects and bodies.

**Nothing in the book is ever sent anywhere.** It has no channel, no recipient and no
workflow behind it — which is exactly why writing one needs no approval, unlike every
other thing this app writes. A reviewer can write and correct; only an owner can throw
away. A paused Secretary desk or a suspended floor answers 423 and files nothing.

## What a floor pays

Every floor has a subscription from the day it opens. **Only its owner sees it** — a
reviewer on the same floor cannot, and no other floor can even tell it exists. It is on
the **Floor** tab, under the desks: the monthly price in that floor's currency, the plan,
when it started, when the next one is due, and a note from whoever runs the deployment.

The owner reads it; they do not set it. The figures are set in the **Control Room**, by
the person running the deployment, on each floor's card. That is also where you see every
floor's bill side by side.

**Nothing here switches an office off.** A `past due` status is a label, not a lock.
Suspending a floor is still a deliberate press of **Suspend** in the Control Room, and it
stays that way on purpose: a date passing should not cut a seller off in the middle of a
conversation with a buyer.

## Adding another business

Opening one, you **pick which desks it starts with**. The chooser shows them under the
names they will have on that trade — on a food floor, Production reads *Kitchen Agent* —
and all eleven are ticked to begin with. Leaving one off costs nothing: the desk is
created and taken straight back off the floor, so you can put it on later from **Desks**
with its skills and its place intact. It is the desk that left, not a new one.

Two ways. From the Control Room, fill in **Open a new floor** — it creates the business
and its desks and lets you hand the owner an account straight away. Or from the
command line:

```bash
docker compose exec -T postgres psql -U office -d virtual_office \
  -c "INSERT INTO businesses (code, name, business_type) VALUES ('BIZ_CATER', 'Sampaguita Catering', 'food');" \
  -c "SELECT provision_business_agents(id) FROM businesses WHERE code = 'BIZ_CATER';"
```

Both go through the same `provision_business_agents()` function, so every floor is laid
out identically.

### How sign-in works

Passwords are hashed with scrypt (no native dependency). A sign-in creates a row in
`sessions` and sets an `HttpOnly`, `SameSite=Lax` cookie holding a random token; only
the token's SHA-256 is stored. Signing out deletes that row, so the cookie is dead on
the next request — including for an already-open socket. Ten failed attempts for the
same email and IP within 15 minutes are throttled.

Every query is scoped by the signed-in account's businesses, so a crafted
`business_id` returns 403, and another tenant's approval reads as 404.

## Run the parts on their own

```bash
cd backend  && npm install && npm run dev   # needs DATABASE_URL
cd frontend && npm install && npm run dev   # :5173, proxies to :4000
cd frontend && npm run build                # must pass before calling UI work done
```

## Schema changes

The init scripts only run on an **empty** volume. For an existing database,
apply the SQL by hand (it is idempotent):

```bash
docker compose exec -T postgres psql -U office -d virtual_office < database/schema.sql
docker compose exec -T postgres psql -U office -d virtual_office < database/seed.sql
```

Or start over with `docker compose down -v`.

## Try the flow without n8n

`/api/internal/*` is what n8n calls, so you can drive a whole run with curl.

The dashboard routes need a session, but `/api/internal/*` is for n8n and takes
the shared token instead, so you can still drive a whole run with curl.

```bash
TOKEN=dev-internal-token

# 1. Claim the Sales desk (HTTP 423 if a human has paused that agent).
AGENT=$(curl -s -X POST localhost:4000/api/internal/agents/checkout \
  -H "x-internal-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"business_code":"BIZ_ELEC","department":"Sales","task":"Panel upgrade enquiry"}' \
  | python3 -c 'import sys,json; print(json.load(sys.stdin)["agent"]["id"])')

# 2. File a draft for review — the desk turns amber on the dashboard.
curl -s -X POST localhost:4000/api/internal/approvals \
  -H "x-internal-token: $TOKEN" -H 'content-type: application/json' \
  -d "{\"agent_id\":\"$AGENT\",\"payload\":{\"type\":\"sales_reply\",
       \"title\":\"Reply to Mrs. Santos\",
       \"draft\":\"Good day! A 100A panel upgrade is PHP 18,500 all-in.\",
       \"channel\":\"email\",\"recipient\":\"santos@example.com\",
       \"source\":{\"lead_id\":\"LEAD-1\",\"message\":\"How much for a panel upgrade?\"}}}"
```

Then approve or reject it in the dashboard and watch the desk change without a
refresh. Approving calls the n8n dispatch webhook; rejecting replays the lead
webhook with your feedback plus the draft that was turned down.

## Running with no n8n at all

Everything above drives the desks *by hand*. A deployment with nowhere to run a
workflow engine — a free serverless tier, say — can have the backend do both
halves itself. The gate does not move: a desk still files a `PENDING` row, and a
human still approves it.

**The drafting half** is `backend/desks.js`, behind one model endpoint:

```bash
MODEL_BASE_URL=https://api.groq.com/openai/v1   # or http://ollama:11434/v1
MODEL_NAME=openai/gpt-oss-20b                   # or llama3.1
MODEL_API_KEY=...                               # Ollama needs none
```

Then ask any desk for a draft, as the signed-in reviewer rather than as n8n:

```bash
curl -s -X POST localhost:4000/api/agents/$AGENT/ask \
  -H 'content-type: application/json' -b cookies.txt \
  -d '{"brief":"Quote a consumer-unit replacement for a 1990s townhouse"}'
```

It claims the desk, builds the prompt from that desk's enabled skills and its
memory of this business, asks the model, and files the answer for approval —
the same four steps `workflow_sales_lead.json` takes. Any exit releases the
desk, so a model that times out does not leave one stuck on `WORKING`.

**The sending half** is `backend/senders.js`, and it needs no configuration:
with an `N8N_*_WEBHOOK_URL` unset, approving a row sends it from this process
instead. That is every channel the app has — Messenger and Instagram DMs,
Facebook posts, Instagram posts, TikTok posts, buyer chat and listings on
Shopee, Lazada and TikTok Shop, and email with `EMAIL_API_URL` /
`EMAIL_API_KEY` / `EMAIL_FROM` set. Every sender reads the keys of the account
it is sending as, so two Facebook pages or two Shopee shops on one business
stay two of each.

Where a webhook **is** set it still wins, so a customised workflow is never
quietly bypassed.

Two things a seller should know the difference between. **Delete** removes the
listing from the marketplace for good. **Hide** (the Hide button on a product,
`POST /api/products/:id/hide`) keeps the listing and its reviews and just stops
buyers seeing it — right for something out of stock for a fortnight. *Show
again* puts it back. Two caveats worth knowing: on TikTok and Lazada a shown
product goes back through the platform's own review before buyers see it, so
the dashboard is briefly ahead of the shop; and Lazada publishes no "activate"
endpoint, so showing there goes through a product update instead — the
best-supported route available, but the first thing to doubt if it fails.

One thing to know before trusting the marketplaces. The Shopee, Lazada and
TikTok signers are the ones the workflows already use, checked against each
platform's own SDKs and pinned by tests to a base string written out by hand
— but nobody has live seller keys here, so **none has ever had a request
accepted by the real platform**. Watch the first send on a newly connected
shop: a signing mistake comes back as `error_sign` (Shopee),
`IncompleteSignature` (Lazada) or code `105000` (TikTok Shop) in that row's
`last_error`, not as a crash. `node backend/scripts/preflight.js` prints all
of this back to you.

There is no test suite yet. Verify backend changes against a real Postgres —
the realtime path runs on triggers, so mocks prove nothing.

## Layout

| Path | What it is |
| --- | --- |
| `database/schema.sql` | Tables, multi-tenant indexes, NOTIFY triggers. Idempotent. |
| `database/seed.sql` | Two businesses (`BIZ_ELEC`, `BIZ_ITSOL`), eleven agents each. |
| `backend/server.js` | Express + Socket.io. REST for the UI and n8n, realtime fan-out. |
| `backend/db.js` | pg pool, `tx()` helper, reconnecting LISTEN client. |
| `backend/auth.js` | scrypt passwords, Postgres-backed sessions, tenant scope. |
| `backend/secrets.js` | Encrypts the marketplace credentials sellers connect. |
| `backend/model.js` | The one call to a language model. OpenAI-shaped, so Ollama too. |
| `backend/desks.js` | A desk doing a job in-process, when there is no n8n to do it. |
| `backend/senders.js` | Getting an approved thing out, when there is no n8n to send it. |
| `backend/notes.js` | The Secretary's book. Internal only — nothing here is sent. |
| `backend/memory.js` | The office server: what each desk remembers between runs. |
| `backend/scripts/` | `create-user.js`, `reset-password.js`, `transfer-owner.js`. |
| `frontend/src/App.jsx` | Header filter, pending list, state, socket wiring. |
| `frontend/src/Login.jsx` | Email + password form. |
| `frontend/src/ControlRoom.jsx` | The platform operator's portal. |
| `frontend/src/components/PostsPanel.jsx` | Social posts and the per-platform filter. |
| `frontend/src/components/ProductsPanel.jsx` | Catalogue and which shops carry each item. |
| `frontend/src/components/AccountsPanel.jsx` | Connected seller accounts. |
| `frontend/src/components/NotesPanel.jsx` | The book: notes, minutes, handovers, the daily record. |
| `frontend/src/components/MemoryPanel.jsx` | The server: what the desks have learnt. |
| `frontend/src/components/VirtualOfficeCanvas.jsx` | Phaser scene: the floor, and the staff who walk it. |
| `frontend/src/components/ApprovalModal.jsx` | Approve / Reject / Emergency Pause. |
| `workflows/*.json` | n8n exports: sales lead, Messenger inbound, dispatch, post sync, product sync, marketplace chat, order sync, live monitor, marketing. |
| `docker-compose.yml` | postgres, ollama, n8n, backend, frontend on one network. |
| `docker-compose.prod.yml` | Overlay that publishes only the dashboard. |
