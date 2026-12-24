# The suites

459 checks against a real Postgres. There are no mocks of our own code: the
backend under test is the one that ships, talking to a real database, and the
only things stood in for are the outside world — the marketplaces, Meta, the
email provider and the model.

```bash
cd tests
./up.sh                 # everything: database, fixtures, backend, all suites
./up.sh gate.mjs        # one suite
```

`up.sh` stands up Postgres on **5433** (its own cluster, so it cannot touch a
development database), applies `database/schema.sql` and `database/seed.sql`,
makes four accounts, starts the backend on **4100** pointed at the mocks, and
runs each suite in turn. Every suite resets the rows it needs itself and
cleans up at the **start** as well as the end — one crashed run must not
poison the next.

| Suite | What it is for |
| --- | --- |
| `gate.mjs` | The promise: nothing goes out without a PENDING → APPROVED row. Double clicks, paused desks, the internal token. |
| `owner.mjs` | Roles, and scope. Another floor answers **404, not 403** — 403 would confirm the business exists. |
| `ownership.mjs` | One operator, who opens every floor and puts every person on one. Revoking takes the live session with it. |
| `closing.mjs` | Closing an office. Counts every row before and after, because a change that made this a real DELETE would pass a test that only checked the floor had gone. |
| `workflow.mjs` | The inbox, and every hold in `screenReply()` one at a time. |
| `memory.mjs` | What a desk remembers: the cap, the upsert, and learning being gated like working. |
| `customers.mjs` | One person across their threads, their history, and whose they are. |
| `password.mjs` | Changing your own password: the current one is required, the other sessions go, the one that asked stays. |
| `handover.mjs` | Opening a floor with its owner, the temporary password the API enforces, and the forgot-password queue with its ID. |
| `markets.mjs` | The three signers, held to base strings written out by hand. |
| `send.mjs` | The in-process senders, end to end, against mock platforms that verify real signatures. |
| `desk.mjs` | A desk drafting with no n8n, and releasing itself on every exit. |
| `setup.mjs` | The first account on a host with no shell — and why a leaked token cannot mint a second. |
| `tls.mjs` | How this process decides to reach its database, and what it says when that fails. |

## What the mocks are honest about

`mocks.mjs` is not trying to be Shopee. It is trying to be wrong in the ways
the real platforms are wrong:

- **All three marketplaces answer HTTP 200 and put the refusal in the body.**
  A mock that returned 400 would let a sender that only reads the status pass.
- **The signature is verified for real**, with an HMAC computed independently
  of `senders.js`. A sender that signs one thing and sends another fails here.
- **Every request is recorded**, so a test can assert *which* endpoint was
  called. Hiding a listing and deleting one both answer success, and the
  difference is whether a seller's listing still exists.

## What these do not prove

No marketplace signer has ever had a request accepted by the real Shopee,
Lazada or TikTok — nobody here has live seller keys. The mocks verify the
signature against the documented scheme, which catches a mistake in *our*
implementation but not a mistake in our *reading* of the documentation. Watch
the first send on a newly connected shop.

Nothing here covers the dashboard beyond the API it calls: there is no
component or browser test.
