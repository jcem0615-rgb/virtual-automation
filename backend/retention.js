// What this deployment keeps, for how long, and the sweep that enforces it.
//
// A policy nobody runs is a paragraph in a README, so the rules are data here
// rather than prose: `POLICY` is the list, `sweepRetention()` applies it, and
// `docs/DATA.md` is generated from the same list so the written policy cannot
// describe a deployment that does something else.
//
// **The line this file does not cross.** Nothing here deletes a business's
// own records. Orders, messages, products, notes, approvals, memory and
// customers are the seller's books, they are what `closed_at` deliberately
// preserves when an office shuts, and a sweep that quietly aged them out
// would be the app destroying its users' data on a timer. Everything below
// is *operational*: rows this app created for its own housekeeping, and the
// one category it should never have been holding in the first place.
//
// So there are two kinds of rule, and the difference matters.
//
//   * **Already expired.** A lapsed session, a spent connect state, a closed
//     throttle window. These are dead the moment their timestamp passes —
//     every reader already ignores them — and deleting them only stops the
//     table growing. No configuration, nothing to decide.
//   * **Held for a period, then not.** An identity document and the audit
//     log. These are real data with a real reason to exist, and the policy
//     is how long that reason lasts. Each has an environment variable, and
//     setting one to 0 turns that rule off for a deployment that has to keep
//     them longer.

/** Days, from an environment variable, falling back to the default. */
const days = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

// How long a decided reset request is kept. The photograph is already gone by
// then — `approve` and `reject` both NULL it — so this is the record of who
// asked and who decided, which is worth keeping for a while and not for ever.
export const KEEP_RESOLVED_RESETS = days('RETAIN_RESOLVED_RESETS_DAYS', 90);

// How long an *undecided* request may hold a photograph of somebody's
// passport. This is the rule that matters most in this file. The queue is
// worked by one person, and a request nobody gets round to deciding keeps a
// government identity document in the database indefinitely — not by anyone's
// decision, just by nobody making one. After this it expires: the image is
// dropped, the row says so, and the person is asked to file again. A shorter
// window than you would like is the right error to make here.
export const KEEP_OPEN_IDS = days('RETAIN_OPEN_ID_DAYS', 30);

// How long the audit trail is kept. Long by default because it is the only
// record of who approved what, and `action_logs.actor` is an email address,
// so it is also the longest-lived personal data in here after the accounts
// themselves.
export const KEEP_LOGS = days('RETAIN_LOGS_DAYS', 365);

/**
 * The rules, in the order they are applied and the order they are published.
 *
 * `sql` returns null when a rule is switched off, which is how a period of 0
 * means "keep indefinitely" rather than "delete everything immediately" — a
 * `now() - interval '0 days'` would be the second of those, and it would be
 * an unpleasant way to find out.
 */
export const POLICY = [
  {
    key: 'sessions',
    holds: 'Sign-in sessions',
    why: 'A hashed cookie token, so a signed-in browser stays signed in.',
    keeps: 'Until it lapses.',
    expired: true,
    sql: () => ['DELETE FROM sessions WHERE expires_at < now()', []],
  },
  {
    key: 'connect_states',
    holds: 'Half-finished shop connections',
    why: 'One single-use value, so a marketplace redirect can be matched to the person who started it.',
    keeps: 'Fifteen minutes.',
    expired: true,
    sql: () => ['DELETE FROM connect_states WHERE expires_at < now()', []],
  },
  {
    key: 'login_attempts',
    holds: 'Failed sign-in counters',
    why: 'An email address and an IP, so ten wrong passwords lock that pair out.',
    keeps: 'Fifteen minutes from the first failure.',
    expired: true,
    sql: () => [
      "DELETE FROM login_attempts WHERE first_at < now() - interval '15 minutes'", []],
  },
  {
    key: 'open_ids',
    holds: 'Identity photographs on undecided reset requests',
    why: 'The operator has to see who is asking before handing over a password.',
    keeps: () => (KEEP_OPEN_IDS
      ? `${KEEP_OPEN_IDS} days, then the image is dropped and the request expires.`
      : 'Indefinitely — RETAIN_OPEN_ID_DAYS is 0 on this deployment.'),
    sql: () => (KEEP_OPEN_IDS ? [
      `UPDATE password_reset_requests
          SET id_image = NULL, id_mime = NULL, status = 'EXPIRED',
              resolved_at = now(),
              resolved_note = 'Expired unread after ${KEEP_OPEN_IDS} days; the ID was deleted.'
        WHERE status = 'OPEN'
          AND created_at < now() - ($1 || ' days')::interval`,
      [String(KEEP_OPEN_IDS)],
    ] : null),
  },
  {
    key: 'resolved_resets',
    holds: 'Decided reset requests',
    why: 'Who asked, when, who decided and why. The document itself is deleted at the decision.',
    keeps: () => (KEEP_RESOLVED_RESETS
      ? `${KEEP_RESOLVED_RESETS} days after the decision.`
      : 'Indefinitely — RETAIN_RESOLVED_RESETS_DAYS is 0 on this deployment.'),
    sql: () => (KEEP_RESOLVED_RESETS ? [
      `DELETE FROM password_reset_requests
        WHERE status <> 'OPEN'
          AND resolved_at IS NOT NULL
          AND resolved_at < now() - ($1 || ' days')::interval`,
      [String(KEEP_RESOLVED_RESETS)],
    ] : null),
  },
  {
    key: 'action_logs',
    holds: 'The activity log',
    why: 'Who approved, rejected, paused or sent what. Named by email address.',
    keeps: () => (KEEP_LOGS
      ? `${KEEP_LOGS} days.`
      : 'Indefinitely — RETAIN_LOGS_DAYS is 0 on this deployment.'),
    sql: () => (KEEP_LOGS ? [
      "DELETE FROM action_logs WHERE created_at < now() - ($1 || ' days')::interval",
      [String(KEEP_LOGS)],
    ] : null),
  },
];

/**
 * A safety net rather than a rule: no decided request may still hold an image.
 *
 * `approve` and `reject` both NULL it in the same statement that resolves the
 * row, so this should never find anything. It runs anyway because the cost of
 * being wrong about that is a passport sitting in a database, and the cost of
 * checking is one indexed UPDATE that matches nothing.
 */
const ORPHANED_IDS = `
  UPDATE password_reset_requests
     SET id_image = NULL, id_mime = NULL
   WHERE status <> 'OPEN' AND id_image IS NOT NULL`;

/**
 * Apply every rule once. Returns what each one removed.
 *
 * Each rule is its own statement rather than one transaction, so a rule that
 * fails — a table a migration has not reached yet, say — does not take the
 * rest of the sweep with it. The result names the failure instead of throwing,
 * because a sweep that stops at the first problem is a sweep that silently
 * stops running.
 */
export async function sweepRetention(q) {
  const swept = {};
  const failures = [];

  for (const rule of POLICY) {
    const statement = rule.sql();
    if (!statement) { swept[rule.key] = null; continue; }   // switched off
    try {
      const { rowCount } = await q(statement[0], statement[1]);
      swept[rule.key] = rowCount;
    } catch (err) {
      swept[rule.key] = null;
      failures.push(`${rule.key}: ${err.message}`);
    }
  }

  try {
    const { rowCount } = await q(ORPHANED_IDS);
    swept.orphaned_ids = rowCount;
  } catch (err) {
    failures.push(`orphaned_ids: ${err.message}`);
  }

  return { swept, failures };
}

/** The policy as the operator reads it: what is held, why, and for how long. */
export const describePolicy = () => POLICY.map((rule) => ({
  key: rule.key,
  holds: rule.holds,
  why: rule.why,
  keeps: typeof rule.keeps === 'function' ? rule.keeps() : rule.keeps,
  enabled: rule.sql() !== null,
}));
