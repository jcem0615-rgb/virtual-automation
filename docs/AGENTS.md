# Running the desks on your own computer

The dashboard and its database are deployed. The two things that cannot be —
n8n, which needs a process that stays alive, and Ollama, which needs several
gigabytes of RAM holding a model — run on your machine instead.

That is the whole arrangement. It costs nothing, and the price is that the
desks only think while your computer is on. The dashboard does not care: a
person can still write, approve, reject and read a quiet office. Nothing
breaks when you close the lid; the agents simply stop producing work.

```
your computer                         the internet
┌────────────────────┐                ┌──────────────────────────┐
│  ollama  (model)   │                │  dashboard + backend     │
│  n8n     (desks)   │ ──── https ──► │  (one origin)            │
│  cloudflared       │ ◄─── https ─── │  Postgres (Supabase)     │
└────────────────────┘                └──────────────────────────┘
```

Both arrows matter, and only one of them works by itself. n8n reaching the
deployed backend is ordinary outbound https. The backend reaching n8n is not:
it cannot see a port on your laptop, so approving a draft would call a webhook
that is not there and the approval would sit `APPROVED` with nothing sent.
`cloudflared` is what closes that loop.

## 1 — What you need

Docker Desktop, and about **8 GB of RAM free** for the model. `llama3.1` is an
8-billion-parameter model; below roughly 6 GB it will either refuse to load or
swap so hard the desk times out. If your machine is tight, `llama3.2:3b` works
and is noticeably worse at Tagalog.

## 2 — Point it at your deployment

In the repository root, make a `.env`:

```bash
BACKEND_URL=https://virtual-automation-frontend.vercel.app
INTERNAL_TOKEN=<exactly what the deployment uses>
OLLAMA_MODEL=llama3.1
```

`INTERNAL_TOKEN` must match the deployed backend **character for character**.
It is the only thing standing between the open internet and `/api/internal/*`,
and if it differs every call a desk makes comes back 401 — the floor will look
busy and file nothing.

## 3 — Start them

```bash
docker compose -f docker-compose.agents.yml up -d
docker compose -f docker-compose.agents.yml exec ollama ollama pull llama3.1
```

The pull is a few gigabytes and happens once.

## 4 — Find your public address

```bash
docker compose -f docker-compose.agents.yml logs tunnel | grep trycloudflare
```

You want a line like `https://odd-words-here.trycloudflare.com`. That is the
local n8n, reachable from anywhere.

Put it in `.env` as `N8N_PUBLIC_URL` and restart, so n8n stops advertising its
webhooks as `localhost`:

```bash
echo 'N8N_PUBLIC_URL=https://odd-words-here.trycloudflare.com' >> .env
docker compose -f docker-compose.agents.yml up -d
```

**This address changes every time the tunnel restarts.** That is the one real
nuisance here. See *A permanent address* below once you are past trying it.

## 5 — Import the workflows and switch them on

```bash
docker compose -f docker-compose.agents.yml exec n8n \
  n8n import:workflow --separate --input=/workflows
```

Then open <http://localhost:5678> and **activate each one**. Importing does not
activate; an inactive workflow has no webhook and the backend's call 404s.

## 6 — Tell the deployment where the desks are

On the host (Vercel: Settings → Environment Variables), set these to the
tunnel address, then redeploy:

| Variable | Value |
| --- | --- |
| `N8N_RETRY_WEBHOOK_URL` | `<tunnel>/webhook/sales-lead` |
| `N8N_DISPATCH_WEBHOOK_URL` | `<tunnel>/webhook/approval-dispatch` |
| `N8N_POST_SYNC_WEBHOOK_URL` | `<tunnel>/webhook/post-sync` |
| `N8N_PRODUCT_SYNC_WEBHOOK_URL` | `<tunnel>/webhook/product-sync` |
| `N8N_CHAT_WEBHOOK_URL` | `<tunnel>/webhook/chat-reply` |
| `N8N_LIVE_WEBHOOK_URL` | `<tunnel>/webhook/live-sync` |
| `N8N_MARKETING_WEBHOOK_URL` | `<tunnel>/webhook/marketing-post` |

Unset, the backend does not pretend. Four of these — dispatch, post sync, chat
and product sync — fall through to the senders in the backend's own process,
which between them cover every channel the app has: Messenger, Instagram,
Facebook pages, TikTok, email, and chat and listings on all three
marketplaces. The other three have nothing behind them, so an approval under
one of those is recorded as having nowhere to go rather than looking sent.
Note that a delist sent from this process deletes the listing, while Hide
keeps it and only stops buyers seeing it. Either way a workflow wins wherever its variable is set, so
setting these is what puts your own n8n back in charge — which is also how you
get the marketplace senders that have actually been run against the real
platforms, rather than the in-process ones that have not.

## 7 — Prove the loop

Ask the Marketing desk for a caption from the dashboard, or poke the sales
webhook by hand:

```bash
curl -X POST https://<tunnel>/webhook/sales-lead \
  -H 'content-type: application/json' \
  -d '{"business_code":"BIZ_ELEC","customer_name":"Test Buyer",
       "message":"How much to rewire a two-bedroom unit?"}'
```

Within a minute the Sales desk should go `WORKING` on the floor and a draft
should appear in the queue. If the desk moves and no draft arrives, the model
is the slow part — watch it with
`docker compose -f docker-compose.agents.yml logs -f n8n`.

## When it does not work

**Desk never moves.** The backend could not reach n8n. Check the tunnel is up
and that the `N8N_*_WEBHOOK_URL` variables match the current address — after a
tunnel restart they will not.

**Desk goes WORKING and stays there.** n8n reached the backend but something
after that failed. A desk left `WORKING` is the known failure mode the
workflows guard against with `release`, so this usually means the model never
answered. Check RAM.

**Everything 401s.** `INTERNAL_TOKEN` does not match the deployment.

**Ollama is killed or the container restarts.** Not enough memory. Raise
Docker Desktop's memory limit, or use a smaller model.

## A permanent address

A quick tunnel gets a new URL on every restart, and seven environment
variables have to follow it. A **named** Cloudflare tunnel keeps one address
for good and needs a free account:

```bash
cloudflared tunnel login
cloudflared tunnel create virtual-office
cloudflared tunnel route dns virtual-office n8n.yourdomain.com
```

Then replace the `tunnel` service's command with
`tunnel run --token <your token>` and set the webhook variables once.

## When you outgrow it

The moment you want the desks working while your laptop is shut, this stops
being the right shape. `docker-compose.prod.yml` runs the whole office —
backend, Postgres, n8n, Ollama — on one host. You also get instant updates
back, because a long-lived backend can hold the `LISTEN` connection and the
socket that a serverless one cannot. Budget for the RAM the model needs; that
is the real cost, not the web tier.
