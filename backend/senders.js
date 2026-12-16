// Getting an approved thing to the platform it is addressed to.
//
// This is the other half of desks.js. That one lets a desk write without
// n8n; this one lets what it wrote actually leave the building without n8n.
// Both are for deployments with nowhere to run a workflow engine, and
// neither replaces the workflows — `dispatchApproval()` still prefers an
// `N8N_*_WEBHOOK_URL` wherever one is set, because a workflow a seller has
// customised must keep winning over a default in here.
//
// Three rules carry over from the workflows and are not negotiable:
//
//   1. Every sender reads the credentials of the account it is sending as.
//      Never `$env`, never a deployment-wide page or shop. A message
//      answered as the wrong seller is a tenancy leak with a customer on
//      the other end of it.
//   2. A sender that cannot do the job says so. It reports a readable
//      reason, and the row is marked FAILED. A silently skipped platform
//      looks sent, which is worse than an error.
//   3. Which copy a result belongs to comes from the item that went in,
//      never from the response.
//
// What is here: Meta — Messenger and Instagram DMs, Facebook posts,
// Instagram posts — and email through a provider that takes one POST.
// What is deliberately NOT here: Shopee, Lazada and TikTok Shop. Their APIs
// want HMAC-signed requests whose correctness cannot be established without
// live seller credentials, and a signer that is subtly wrong fails in a way
// that looks like the platform's fault. Those still go through the n8n
// workflows, and ask for them by name rather than failing vaguely.

const GRAPH = process.env.META_GRAPH_URL ?? 'https://graph.facebook.com/v21.0';
const TIMEOUT_MS = Number(process.env.SENDER_TIMEOUT_MS ?? 30_000);

/** The marketplaces whose senders are not implemented in-process. */
const NEEDS_WORKFLOW = {
  shopee: 'workflow_marketplace_chat.json / workflow_product_sync.json',
  lazada: 'workflow_product_sync.json',
  tiktok: 'workflow_product_sync.json',
};

class SendFailed extends Error {}

async function call(url, options, what) {
  const control = new AbortController();
  const timer = setTimeout(() => control.abort(), TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, { ...options, signal: control.signal });
  } catch (err) {
    throw new SendFailed(err.name === 'AbortError'
      ? `${what} did not answer within ${Math.round(TIMEOUT_MS / 1000)}s`
      : `${what} could not be reached: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* some errors are not JSON */ }
  if (!res.ok) {
    const why = body?.error?.message ?? body?.message ?? text.slice(0, 200);
    throw new SendFailed(`${what} refused (${res.status}): ${why}`);
  }
  return body ?? {};
}

const missing = (platform, field) => new SendFailed(
  `the ${platform} account has no ${field} set — connect it again, or add the key`);

// ------------------------------------------------------------------ Meta

/** A reply in a Messenger or Instagram thread, as the page that owns it. */
async function sendMetaDirectMessage({ credentials, conversation, text }) {
  const token = credentials?.page_access_token ?? credentials?.access_token;
  if (!token) throw missing('Meta', 'page access token');
  const recipient = conversation?.buyer_handle ?? conversation?.external_id;
  if (!recipient) {
    throw new SendFailed(
      'this thread has no Meta id for the buyer, so there is nobody to send to');
  }

  const out = await call(`${GRAPH}/me/messages?access_token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      recipient: { id: recipient },
      message: { text: text.slice(0, 2000) },
      messaging_type: 'RESPONSE',
    }),
  }, 'Messenger');
  return { external_id: out.message_id ?? null };
}

/**
 * A post on a Facebook page. With a picture it goes to /photos, which takes
 * the image by URL — the platform fetches it from our server, which is why
 * an upload has to be a full address rather than /uploads/x.jpg. Without
 * one it goes to /feed.
 */
async function sendFacebookPost({ credentials, account, post }) {
  const token = credentials?.page_access_token ?? credentials?.access_token;
  if (!token) throw missing('Facebook', 'page access token');
  const pageId = credentials?.page_id ?? account?.external_id;
  if (!pageId) throw missing('Facebook', 'page id');

  const caption = [post.title, post.body].filter(Boolean).join('\n\n');
  const url = post.media_url
    ? `${GRAPH}/${pageId}/photos`
    : `${GRAPH}/${pageId}/feed`;
  const body = post.media_url
    ? { url: post.media_url, caption, access_token: token }
    : { message: caption, access_token: token };

  const out = await call(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }, 'Facebook');
  return { external_id: out.post_id ?? out.id ?? null };
}

/**
 * Instagram publishes in two calls: build a container, then publish it. A
 * container the platform refused is never published blind, because doing so
 * reports success for a post nobody can see.
 */
async function sendInstagramPost({ credentials, account, post }) {
  const token = credentials?.page_access_token ?? credentials?.access_token;
  if (!token) throw missing('Instagram', 'access token');
  const igId = credentials?.ig_user_id ?? account?.external_id;
  if (!igId) throw missing('Instagram', 'account id');
  if (!post.media_url) {
    throw new SendFailed('Instagram will not take a caption with no picture');
  }

  const container = await call(`${GRAPH}/${igId}/media`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      image_url: post.media_url,
      caption: [post.title, post.body].filter(Boolean).join('\n\n'),
      access_token: token,
    }),
  }, 'Instagram (building the post)');

  if (!container.id) {
    throw new SendFailed('Instagram accepted the picture but gave back no container to publish');
  }

  const published = await call(`${GRAPH}/${igId}/media_publish`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ creation_id: container.id, access_token: token }),
  }, 'Instagram (publishing)');
  return { external_id: published.id ?? null };
}

// ----------------------------------------------------------------- email

/**
 * One POST to a provider that takes JSON — Resend's shape, which Postmark
 * and others are close enough to that EMAIL_API_URL covers them. Unset, an
 * email reply says there is no sender rather than disappearing.
 */
async function sendEmail({ to, subject, text }) {
  const url = process.env.EMAIL_API_URL;
  const key = process.env.EMAIL_API_KEY;
  const from = process.env.EMAIL_FROM;
  if (!url || !key || !from) {
    throw new SendFailed(
      'no email sender is configured: set EMAIL_API_URL, EMAIL_API_KEY and EMAIL_FROM');
  }
  if (!to) throw new SendFailed('this reply has no email address to go to');

  const out = await call(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ from, to: [to], subject: subject || 'Re: your enquiry', text }),
  }, 'the email provider');
  return { external_id: out.id ?? null };
}

// ------------------------------------------------------------- the registry

/** What this process can send without a workflow, for preflight to print. */
export function describeSenders() {
  const email = process.env.EMAIL_API_URL ? 'email' : null;
  return ['Meta DMs', 'Facebook posts', 'Instagram posts', email]
    .filter(Boolean).join(', ') + '; marketplaces still need n8n';
}

/**
 * Send one approved thing. `ctx` carries the reads and the report-backs that
 * server.js and commerce.js own, so nothing here touches the database.
 *
 * Returns `{ ok, results }`. Never throws for a platform refusal — that is a
 * result, reported against the row it belongs to.
 */
export async function sendApproval(ctx, { approval, payload, extra = {} }) {
  const kind = payload?.type;

  if (kind === 'chat_reply' || kind === 'payment_chase') {
    return sendChatReply(ctx, { approval, payload, conversation: extra.conversation });
  }
  if (kind === 'post_publish' || kind === 'post_update' || kind === 'post_promo') {
    return sendPost(ctx, { payload, post: extra.post });
  }
  if (kind === 'product_publish' || kind === 'product_update' || kind === 'product_delist') {
    return {
      ok: false,
      results: [{ error:
        'marketplace listings are not sent in-process: their APIs need signed '
        + 'requests that cannot be verified here. Set N8N_PRODUCT_SYNC_WEBHOOK_URL '
        + 'and run workflow_product_sync.json.' }],
    };
  }
  // sales_reply and anything a desk was simply asked to write.
  return sendDirect(ctx, { approval, payload });
}

async function sendChatReply(ctx, { approval, payload, conversation }) {
  const text = String(payload.draft ?? '').trim();
  const conversationId = payload.conversation_id ?? conversation?.id ?? null;
  if (!conversationId) return sendDirect(ctx, { approval, payload });

  const channel = conversation?.channel ?? payload.channel ?? '';
  const report = (result) => ctx.recordSentMessage({
    conversationId,
    approvalId: approval.id,
    body: text,
    externalId: result.external_id ?? null,
    failed: result.error ?? null,
  });

  try {
    if (channel === 'meta_dm' || channel === 'instagram_dm') {
      const credentials = await ctx.credentialsFor(conversation?.account_id);
      const out = await sendMetaDirectMessage({ credentials, conversation, text });
      await report(out);
      return { ok: true, results: [out] };
    }
    if (channel === 'email') {
      const out = await sendEmail({
        to: payload.recipient ?? conversation?.buyer_handle,
        subject: payload.title,
        text,
      });
      await report(out);
      return { ok: true, results: [out] };
    }
    const marketplace = Object.keys(NEEDS_WORKFLOW).find((p) => channel.startsWith(p));
    throw new SendFailed(marketplace
      ? `${marketplace} chat is not sent in-process — run ${NEEDS_WORKFLOW[marketplace]}`
      : `nothing here knows how to send on "${channel || 'no channel'}"`);
  } catch (err) {
    const error = err instanceof SendFailed ? err.message : `could not send: ${err.message}`;
    await report({ error }).catch(() => {});
    return { ok: false, results: [{ error }] };
  }
}

async function sendPost(ctx, { payload, post }) {
  if (!post) return { ok: false, results: [{ error: 'that post is gone' }] };
  // The targets that went in are what the results belong to — never what
  // comes back. Two pages on one platform are two results.
  const pending = (post.targets ?? []).filter(
    (t) => t.state === 'PUBLISH_PENDING' || t.state === 'UPDATE_PENDING');
  if (!pending.length) return { ok: true, results: [] };

  const results = [];
  for (const target of pending) {
    const editing = target.state === 'UPDATE_PENDING';
    try {
      if (editing && (target.platform === 'instagram' || target.platform === 'tiktok')) {
        throw new SendFailed(`${target.platform} cannot edit a post once it is published`);
      }
      // Named, not defaulted. A platform nobody has written a sender for must
      // refuse by name — falling through to the Facebook one would post a
      // business's caption to the wrong place and call it sent.
      const send = { facebook: sendFacebookPost, instagram: sendInstagramPost }[target.platform];
      if (!send) {
        if (target.platform === 'tiktok') {
          throw new SendFailed(
            'TikTok posting is not sent in-process — run workflow_post_sync.json');
        }
        if (NEEDS_WORKFLOW[target.platform]) {
          throw new SendFailed(
            `${target.platform} takes a listing, not a caption — a post cannot go there`);
        }
        throw new SendFailed(`nothing here knows how to post on ${target.platform}`);
      }

      const credentials = await ctx.credentialsFor(target.account_id);
      const account = await ctx.accountFor(target.account_id);
      const out = await send({ credentials, account, post });

      await ctx.recordPostTarget({
        postId: post.id,
        accountId: target.account_id,
        state: 'PUBLISHED',
        externalId: out.external_id,
      });
      results.push({ account_id: target.account_id, platform: target.platform, ...out });
    } catch (err) {
      const error = err instanceof SendFailed ? err.message : `could not send: ${err.message}`;
      await ctx.recordPostTarget({
        postId: post.id,
        accountId: target.account_id,
        state: 'FAILED',
        error,
      }).catch(() => {});
      results.push({ account_id: target.account_id, platform: target.platform, error });
    }
  }
  return { ok: results.some((r) => !r.error), results };
}

/** A reply with no thread behind it — what a desk was asked to write. */
async function sendDirect(ctx, { payload }) {
  const channel = payload.channel ?? null;
  if (!channel) {
    // Nothing to send it on, and nothing is pretending otherwise. The draft
    // stays approved and readable; it simply was never addressed anywhere.
    return { ok: true, results: [{ note: 'approved — this one had no channel to go out on' }] };
  }
  try {
    if (channel === 'email') {
      const out = await sendEmail({
        to: payload.recipient, subject: payload.title, text: String(payload.draft ?? '').trim(),
      });
      return { ok: true, results: [out] };
    }
    throw new SendFailed(`nothing here knows how to send on "${channel}"`);
  } catch (err) {
    return { ok: false, results: [{ error: err.message }] };
  }
}
