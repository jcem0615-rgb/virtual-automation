// The person on the other end, and who looks after them.
//
// Until now a buyer existed only as a name on a thread. The same person
// writing from a Shopee shop on Monday and a Facebook page on Friday was two
// conversations with nothing joining them, so nobody could answer the two
// questions a shop floor actually asks: *what have we said to this person
// before*, and *whose customer is this*.
//
// Three readers and one writer live here:
//
//   * a **customer's history** — every thread they have on any channel, every
//     message in one run, and the orders that look like theirs;
//   * a **desk's customers** — the ones it was given and the ones it has
//     actually worked for, which are not the same list and are not merged
//     into one;
//   * a **desk's history** — what that desk has filed, and what became of it;
//   * assigning a customer to a desk, which is an owner's call.
//
// What is NOT here, on purpose. None of this is outbound: a customer row is
// read into a screen, never sent, so like a note it has no channel, no
// recipient and no dispatch, and must not grow one. Replying to a customer is
// still the inbox, still a draft, still the gate. And nothing here decides
// who answers: assigning a desk records an intention for people to read, it
// does not route a reply or hand the work to that desk. The CRM desk still
// answers the inbox. If this ever starts *choosing* the replier, it has
// become routing and needs the thought that routing deserves.

/**
 * Who a thread is from, as one stable string.
 *
 * `buyer_handle` is the platform's own id and is the real identity; a display
 * name is not, because people rename themselves and marketplaces abbreviate.
 * The prefix keeps the two apart: without it a buyer whose name happened to
 * equal somebody else's handle would silently merge two strangers into one
 * customer, and all of one person's history would appear under the other.
 *
 * This is the one definition. The schema's backfill spells out the same rule
 * in SQL, and if either changes the other has to.
 */
export const identityOf = ({ handle, name }) => (String(handle ?? '').trim()
  ? `h:${String(handle).trim()}`
  : `n:${String(name ?? 'Buyer').trim().toLowerCase()}`);

export function registerCustomers(app, ctx) {
  const {
    q, tx, wrap, HttpError, assertUuid, businessClause, scopeFor, requireOwner,
    assertInScope, logAction, requireUser,
  } = ctx;

  app.use('/api/customers', requireUser);

  const CUSTOMER_COLUMNS = `
    cu.id, cu.business_id, cu.account_id, cu.identity, cu.name, cu.note,
    cu.agent_id, cu.assigned_at, cu.first_seen_at, cu.last_seen_at,
    acc.label AS account_label, acc.platform AS account_platform,
    ag.department AS desk_department, ag.name AS desk_name,
    ag.role_title AS desk_role_title, ag.removed_at AS desk_removed_at,
    u.email AS assigned_by_email,
    (SELECT count(*)::int FROM conversations c WHERE c.customer_id = cu.id) AS threads,
    (SELECT count(*)::int FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
      WHERE c.customer_id = cu.id) AS messages,
    (SELECT count(*)::int FROM conversations c
      WHERE c.customer_id = cu.id AND c.status <> 'CLOSED' AND c.unread > 0) AS unread`;

  const CUSTOMER_JOINS = `
    FROM customers cu
    LEFT JOIN platform_accounts acc ON acc.id = cu.account_id
    LEFT JOIN agents ag ON ag.id = cu.agent_id
    LEFT JOIN users u ON u.id = cu.assigned_by`;

  /**
   * Find or make the customer a thread belongs to, inside the caller's
   * transaction — the inbound route writes the conversation and the customer
   * together or not at all, so a buyer can never end up with a thread and no
   * customer, or the reverse.
   *
   * The upsert also moves `last_seen_at` and takes the newest spelling of the
   * name, because a marketplace that starts sending "Maria Santos" instead of
   * "Maria S." is the same person telling us more.
   */
  async function resolveCustomer(client, { businessId, accountId, handle, name }) {
    const identity = identityOf({ handle, name });
    const { rows } = await client.query(
      `INSERT INTO customers (business_id, account_id, identity, name)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (business_id,
                    COALESCE(account_id, '00000000-0000-0000-0000-000000000000'::uuid),
                    identity)
       DO UPDATE SET last_seen_at = now(),
                     name = COALESCE(NULLIF(EXCLUDED.name, ''), customers.name)
       RETURNING id`,
      [businessId, accountId ?? null, identity,
       String(name ?? 'Buyer').slice(0, 200)],
    );
    return rows[0].id;
  }
  ctx.customers = { resolveCustomer };

  // ------------------------------------------------------------- reading

  /** The floor's customers, newest contact first. */
  app.get('/api/customers', wrap(async (req, res) => {
    const scope = scopeFor(req.user, req.query.business_id);
    const where = businessClause(scope, { column: 'cu.business_id' });
    const params = [...where.params];
    let extra = '';

    // `desk` narrows to one desk's people. 'none' is the useful opposite:
    // the customers nobody has been given, which is the list an owner
    // actually works through.
    const desk = req.query.desk;
    if (desk === 'none') {
      extra += ' AND cu.agent_id IS NULL';
    } else if (desk) {
      params.push(assertUuid(desk, 'agent_id'));
      extra += ` AND cu.agent_id = $${params.length}`;
    }
    const search = String(req.query.q ?? '').trim();
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      extra += ` AND (lower(cu.name) LIKE $${params.length}`
             + ` OR lower(cu.identity) LIKE $${params.length})`;
    }
    params.push(Math.min(Number(req.query.limit) || 100, 200));

    const { rows } = await q(
      `SELECT ${CUSTOMER_COLUMNS} ${CUSTOMER_JOINS}
        WHERE ${where.sql}${extra}
        ORDER BY cu.last_seen_at DESC
        LIMIT $${params.length}`,
      params,
    );
    res.json({ customers: rows });
  }));

  async function readCustomer(id) {
    assertUuid(id, 'customer_id');
    const { rows } = await q(
      `SELECT ${CUSTOMER_COLUMNS} ${CUSTOMER_JOINS} WHERE cu.id = $1`, [id]);
    return rows[0] ?? null;
  }

  /**
   * One customer, whole: their threads, every message across all of them in
   * the order they happened, and the orders that look like theirs.
   *
   * The messages are deliberately one list rather than per thread. A person
   * who asks about a price on Shopee and chases it on Messenger has had one
   * conversation as far as they are concerned, and reading it as two is how
   * a floor answers a question it already answered.
   */
  app.get('/api/customers/:id', wrap(async (req, res) => {
    const customer = await readCustomer(req.params.id);
    if (!customer) throw new HttpError(404, 'customer not found');
    assertInScope(req.user, customer.business_id);

    const { rows: threads } = await q(
      `SELECT c.id, c.channel, c.external_id, c.status, c.unread,
              c.last_message_at, c.created_at, c.order_id,
              acc.label AS account_label, acc.platform AS account_platform,
              p.name AS product_name,
              (SELECT count(*)::int FROM messages m WHERE m.conversation_id = c.id) AS messages
         FROM conversations c
         LEFT JOIN platform_accounts acc ON acc.id = c.account_id
         LEFT JOIN products p ON p.id = c.product_id
        WHERE c.customer_id = $1
        ORDER BY c.last_message_at DESC`, [customer.id]);

    // Who answered, and whether a person read it first: `sent_automatically`
    // is read off the approval that let it out, so the line a desk sent by
    // itself under reply_rules says so here too.
    const { rows: messages } = await q(
      `SELECT m.id, m.conversation_id, m.direction, m.body, m.sent_at,
              m.sent_automatically, m.created_at, c.channel,
              acc.label AS account_label,
              a.resolved_by, ag.department AS desk_department, ag.name AS desk_name
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         LEFT JOIN platform_accounts acc ON acc.id = c.account_id
         LEFT JOIN approvals a ON a.id = m.approval_id
         LEFT JOIN agents ag ON ag.id = a.agent_id
        WHERE c.customer_id = $1
        ORDER BY m.created_at
        LIMIT 500`, [customer.id]);

    // Orders are the honest weak link: an order carries a buyer's *name* and
    // no handle, so the only ones we can be certain about are those a thread
    // names outright. The rest are matched on name within the same shop and
    // said to be matched that way, rather than presented as fact.
    const { rows: orders } = await q(
      `SELECT o.id, o.order_no, o.external_id, o.status, o.total, o.currency,
              o.placed_at, o.source,
              (o.id IN (SELECT order_id FROM conversations
                         WHERE customer_id = $1 AND order_id IS NOT NULL))
                AS linked_by_thread
         FROM orders o
        WHERE o.business_id = $2
          AND (o.id IN (SELECT order_id FROM conversations
                         WHERE customer_id = $1 AND order_id IS NOT NULL)
            OR (o.account_id IS NOT DISTINCT FROM $3
                AND lower(o.buyer_name) = lower($4)))
        ORDER BY o.placed_at DESC
        LIMIT 100`,
      [customer.id, customer.business_id, customer.account_id, customer.name]);

    res.json({
      customer,
      threads,
      messages,
      orders,
      orders_note: 'An order carries a buyer name and no platform id, so only '
        + 'the ones a thread names are certain; the rest match on name within '
        + 'the same shop.',
    });
  }));

  // ------------------------------------------------- who handles whom

  /**
   * Give a customer to a desk, or take them back off it.
   *
   * An owner's call, like pausing a desk or toggling a skill: it is a
   * standing decision about how the floor is run, not a judgement on one
   * draft, which is what a reviewer is here for.
   *
   * It records an intention. It does not route anything — the CRM desk still
   * answers the inbox, and a reply still goes through the gate.
   */
  app.put('/api/customers/:id/desk', wrap(async (req, res) => {
    const customer = await readCustomer(req.params.id);
    if (!customer) throw new HttpError(404, 'customer not found');
    assertInScope(req.user, customer.business_id);
    requireOwner(req.user, customer.business_id);

    const agentId = assertUuid(req.body?.agent_id, 'agent_id');
    // The desk has to be on this floor and on the floor at all: handing a
    // customer to a desk that was taken off would read as covered when
    // nobody is covering them.
    const { rows: desk } = await q(
      `SELECT id, department, name FROM agents
        WHERE id = $1 AND business_id = $2 AND removed_at IS NULL`,
      [agentId, customer.business_id]);
    if (!desk[0]) throw new HttpError(404, 'no such desk on this floor');

    await tx(async (client) => {
      await client.query(
        `UPDATE customers SET agent_id = $2, assigned_by = $3, assigned_at = now()
          WHERE id = $1`, [customer.id, agentId, req.user.id]);
      await logAction(client, {
        businessId: customer.business_id,
        agentId,
        action: 'CUSTOMER_ASSIGNED',
        actor: req.user.email,
        actorUserId: req.user.id,
        detail: { customer: customer.name, desk: desk[0].department },
      });
    });
    res.json({ ok: true, customer: await readCustomer(customer.id) });
  }));

  app.delete('/api/customers/:id/desk', wrap(async (req, res) => {
    const customer = await readCustomer(req.params.id);
    if (!customer) throw new HttpError(404, 'customer not found');
    assertInScope(req.user, customer.business_id);
    requireOwner(req.user, customer.business_id);
    if (!customer.agent_id) throw new HttpError(409, 'nobody is handling them yet');

    await tx(async (client) => {
      await client.query(
        `UPDATE customers SET agent_id = NULL, assigned_by = NULL, assigned_at = NULL
          WHERE id = $1`, [customer.id]);
      await logAction(client, {
        businessId: customer.business_id,
        agentId: customer.agent_id,
        action: 'CUSTOMER_UNASSIGNED',
        actor: req.user.email,
        actorUserId: req.user.id,
        detail: { customer: customer.name, desk: customer.desk_department },
      });
    });
    res.json({ ok: true, customer: await readCustomer(customer.id) });
  }));

  // --------------------------------------------------- a desk's own pages
  // Mounted under /api/agents because that is what they are about, and the
  // requireUser already on that prefix covers them.

  /**
   * The customers a desk has, in the two senses that are not the same thing.
   *
   * `assigned` is who it was given — an intention, true the moment somebody
   * decides it. `worked` is who it has actually drafted for, read back out of
   * the approvals it filed, so it is a fact and it can be empty on a desk
   * that was given plenty. Keeping them apart is the point: merged into one
   * list, "this desk's customers" would quietly mean neither.
   */
  app.get('/api/agents/:id/customers', wrap(async (req, res) => {
    const agentId = assertUuid(req.params.id, 'agent_id');
    const { rows: agent } = await q(
      `SELECT id, business_id, department, name FROM agents WHERE id = $1`, [agentId]);
    if (!agent[0]) throw new HttpError(404, 'agent not found');
    assertInScope(req.user, agent[0].business_id);

    const { rows: assigned } = await q(
      `SELECT ${CUSTOMER_COLUMNS} ${CUSTOMER_JOINS}
        WHERE cu.agent_id = $1 ORDER BY cu.last_seen_at DESC LIMIT 200`, [agentId]);

    // Worked = this desk filed an approval on a thread of theirs. That is the
    // only honest link: a desk's name is on the draft, so the customer it was
    // for is the one on the conversation that draft answered.
    const { rows: worked } = await q(
      `SELECT ${CUSTOMER_COLUMNS},
              (SELECT count(*)::int FROM approvals a2
                 JOIN conversations c2 ON c2.id = (a2.payload_json->>'conversation_id')::uuid
                WHERE a2.agent_id = $1 AND c2.customer_id = cu.id) AS drafts,
              (SELECT max(a2.created_at) FROM approvals a2
                 JOIN conversations c2 ON c2.id = (a2.payload_json->>'conversation_id')::uuid
                WHERE a2.agent_id = $1 AND c2.customer_id = cu.id) AS last_draft_at
         ${CUSTOMER_JOINS}
        WHERE cu.id IN (
                SELECT c.customer_id FROM approvals a
                  JOIN conversations c
                    ON c.id = (a.payload_json->>'conversation_id')::uuid
                 WHERE a.agent_id = $1 AND c.customer_id IS NOT NULL)
        ORDER BY cu.last_seen_at DESC LIMIT 200`, [agentId]);

    res.json({ agent: agent[0], assigned, worked });
  }));

  /**
   * What this desk has done, as one timeline.
   *
   * Two sources, because neither alone is the story. `approvals` is the work
   * it produced and what a person decided about it — the part a seller cares
   * about. `action_logs` is everything else that happened to it: paused,
   * resumed, released, taken off the floor. Merged and ordered, that reads as
   * a work record rather than two tables.
   *
   * Only an owner or a reviewer on that floor can read it: it carries draft
   * titles, which are tenant content, so the platform operator must never see
   * this — and does not, holding no membership anywhere.
   */
  app.get('/api/agents/:id/history', wrap(async (req, res) => {
    const agentId = assertUuid(req.params.id, 'agent_id');
    const { rows: agent } = await q(
      `SELECT id, business_id, department, name, role_title, status, removed_at
         FROM agents WHERE id = $1`, [agentId]);
    if (!agent[0]) throw new HttpError(404, 'agent not found');
    assertInScope(req.user, agent[0].business_id);
    const limit = Math.min(Number(req.query.limit) || 60, 200);

    const { rows: drafts } = await q(
      `SELECT a.id, a.status, a.created_at, a.resolved_at, a.resolved_by,
              a.payload_json->>'type'  AS kind,
              a.payload_json->>'title' AS title,
              a.feedback,
              c.customer_id,
              cu.name AS customer_name
         FROM approvals a
         LEFT JOIN conversations c
                ON c.id = (a.payload_json->>'conversation_id')::uuid
         LEFT JOIN customers cu ON cu.id = c.customer_id
        WHERE a.agent_id = $1
        ORDER BY a.created_at DESC
        LIMIT $2`, [agentId, limit]);

    const { rows: events } = await q(
      `SELECT l.id, l.action, l.actor, l.detail, l.created_at
         FROM action_logs l
        WHERE l.agent_id = $1
        ORDER BY l.created_at DESC
        LIMIT $2`, [agentId, limit]);

    // What the desk's record adds up to. Counted in SQL rather than from the
    // page above, or a desk with more than `limit` drafts would report the
    // totals of its most recent few and look better or worse than it is.
    const { rows: tally } = await q(
      `SELECT count(*)::int AS filed,
              count(*) FILTER (WHERE status = 'APPROVED')::int AS approved,
              count(*) FILTER (WHERE status = 'REJECTED')::int AS rejected,
              count(*) FILTER (WHERE status = 'PENDING')::int  AS waiting,
              count(*) FILTER (WHERE resolved_by = 'auto')::int AS sent_by_itself,
              min(created_at) AS first_filed_at,
              max(created_at) AS last_filed_at
         FROM approvals WHERE agent_id = $1`, [agentId]);

    res.json({ agent: agent[0], tally: tally[0], drafts, events });
  }));
}
