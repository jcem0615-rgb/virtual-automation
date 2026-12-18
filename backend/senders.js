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
// What is here: every channel this app has. Meta — Messenger and Instagram
// DMs, Facebook posts, Instagram posts — email through a provider that takes
// one POST, and all three marketplaces: Shopee, Lazada and TikTok Shop, for
// buyer chat and for listings, plus TikTok posts. Nothing is left to a
// workflow any more. Taking a listing down is a *permanent* removal on each;
// see the note above `removeShopeeListing` for the call every platform has
// beside it that only hides a listing instead.
//
// About the three signers, because this is the part that is worth
// distrusting. They are not invented here. Each is the same signer the
// shipped workflows already use — `Send On Shopee`, `Send On Lazada` and
// `Send On TikTok` in workflow_marketplace_chat.json, `Build Shopee Item`,
// `Build Lazada Product` and `Build TikTok Shop Product` in
// workflow_product_sync.json, `Prepare TikTok Post` in
// workflow_post_sync.json — moved into this process so there is one
// behaviour rather than two. Each scheme was checked against independent SDK
// implementations before being copied, and `signShopee`, `signLazada` and
// `signTikTok` are exported so a test can hold each to a fixed known answer.
//
// What that does NOT establish is that the platforms accept the result.
// Nobody here has live seller credentials, so no signer has ever had a
// request accepted by the real Shopee, Lazada or TikTok. A signer that is
// subtly wrong fails in a way that looks like the platform's fault, so the
// first real send on a new shop is worth watching, and `last_error` on the
// row is where the platform's own words end up.

import { createHmac } from 'node:crypto';

const GRAPH = process.env.META_GRAPH_URL ?? 'https://graph.facebook.com/v21.0';
const TIMEOUT_MS = Number(process.env.SENDER_TIMEOUT_MS ?? 30_000);

/** Shopee's own host, overridable per shop for the sandbox. */
const SHOPEE_HOST = process.env.SHOPEE_HOST ?? 'https://partner.shopeemobile.com';

/**
 * TikTok is two different APIs behind one connected account, and conflating
 * them is the easy mistake. TikTok **Shop** — chat and listings — is the
 * signed Partner API on one host, authenticated with `x-tts-access-token`.
 * Putting a **post** up is the Content Posting API on another host, with no
 * signature at all and a plain Bearer token. Same seller, same row in
 * `platform_accounts`, nothing else in common.
 */
const TIKTOK_SHOP_HOST = process.env.TIKTOK_SHOP_HOST ?? 'https://open-api.tiktokglobalshop.com';
const TIKTOK_CONTENT_HOST = process.env.TIKTOK_CONTENT_HOST ?? 'https://open.tiktokapis.com';
const TIKTOK_VERSION = '202309';

/**
 * Lazada is one API per country, and a seller's shop lives in exactly one of
 * them — `platform_accounts.region` is which. Signing correctly against the
 * wrong country's host still gets refused, so this is not cosmetic.
 */
const LAZADA_HOSTS = {
  ph: 'https://api.lazada.com.ph/rest',
  sg: 'https://api.lazada.sg/rest',
  my: 'https://api.lazada.com.my/rest',
  th: 'https://api.lazada.co.th/rest',
  id: 'https://api.lazada.co.id/rest',
  vn: 'https://api.lazada.vn/rest',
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

/**
 * Which copies this approval is for.
 *
 * A pending state alone is not the answer. Two approvals can be in flight
 * against one post or one product at the same time — hide this shop, edit
 * that one — and each names its own copies: `targets` on a post,
 * `account_ids` on a listing, `listings` on a hide. Acting on every pending
 * row instead would apply one approval's verb to the other's copies, and
 * leave the second approval with nothing pending to do.
 *
 * This is what `One Item Per Account` does in the sync workflows, including
 * the fall back to `platforms` for rows filed before copies were named, and
 * then to everything pending for rows that named neither.
 */
function approvalCovers(payload) {
  const named = new Set([
    ...(payload?.targets ?? []).map((t) => t.account_id),
    ...(payload?.account_ids ?? []),
    ...(payload?.listings ?? []).map((l) => l.account_id),
  ].filter(Boolean));
  if (named.size) return (row) => named.has(row.account_id);

  const platforms = Array.isArray(payload?.platforms) ? payload.platforms : [];
  if (platforms.length) return (row) => platforms.includes(row.platform);
  return () => true;
}

/** A reply in a Messenger or Instagram thread, as the page that owns it. */
async function sendMetaDirectMessage({ credentials, conversation, text }) {
  const token = credentials?.page_access_token ?? credentials?.access_token;
  if (!token) throw missing('Meta', 'page access token');
  const recipient = conversation?.buyer_handle ?? conversation?.external_id;
  if (!recipient) {
    throw new SendFailed(
      'this thread has no Meta id for the buyer, so there is nobody to send to');
  }

  // The token goes in the body, not the query string, as it does for the
  // Facebook and Instagram senders below. A URL is the part of a request
  // most likely to be written down by something in the middle — an egress
  // proxy, a platform access log, an error report — and a page token is
  // long-lived and lets its holder read and answer as the seller.
  const out = await call(`${GRAPH}/me/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      recipient: { id: recipient },
      message: { text: text.slice(0, 2000) },
      messaging_type: 'RESPONSE',
      access_token: token,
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
async function sendFacebookPost({ credentials, account, post, target }) {
  const token = credentials?.page_access_token ?? credentials?.access_token;
  if (!token) throw missing('Facebook', 'page access token');
  const caption = [post.title, post.body].filter(Boolean).join('\n\n');

  // Facebook is the one platform here that can change a post after it is
  // up, and an edit is the post's own id — not another write to the page.
  // Posting to the page again would leave the original where it was with
  // the old words and put a second copy beside it, and the id this returns
  // would then overwrite the only handle we had on the first one.
  if (target?.external_id) {
    await call(`${GRAPH}/${target.external_id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: caption, access_token: token }),
    }, 'Facebook (editing the post)');
    return { external_id: String(target.external_id) };
  }

  const pageId = credentials?.page_id ?? account?.external_id;
  if (!pageId) throw missing('Facebook', 'page id');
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

// ------------------------------------------------------- the marketplaces
// Two platforms that will not take a request unless it is signed, and two
// different schemes. Both signers are pure: path and parameters in, a
// string out, no clock and no network of their own, so a test can pin them
// to a known answer.

/**
 * Shopee, shop level. The base string is a bare concatenation in exactly
 * this order — partner id, API path, timestamp, access token, shop id —
 * HMAC-SHA256 under the partner key, lower-case hex. Order is the whole
 * thing: every field is a string of digits, so a transposition still
 * produces a plausible-looking signature that Shopee refuses as error_sign.
 *
 * `timestamp` is SECONDS, and Shopee rejects a skew of more than a few
 * minutes, which is worth knowing when a signature "randomly" starts
 * failing on a host whose clock has drifted.
 */
export function signShopee({ path, partnerId, partnerKey, timestamp, accessToken, shopId }) {
  const base = `${partnerId}${path}${timestamp}${accessToken}${shopId}`;
  return createHmac('sha256', String(partnerKey)).update(base).digest('hex');
}

/**
 * Lazada. Every parameter of the request — system and business alike, minus
 * `sign` itself — sorted by name, concatenated as name then value with no
 * separator, with the API path in front; HMAC-SHA256 under the app secret,
 * UPPER-case hex.
 *
 * Two traps. The sort is over *all* parameters, so a business parameter
 * added later and not included silently breaks every later call. And the
 * case is upper: Lazada's own SDKs emit upper, and while a server comparing
 * hex case-insensitively would accept either, nothing promises it does.
 */
export function signLazada({ path, params, appSecret }) {
  const base = path + Object.keys(params)
    .filter((name) => name !== 'sign' && params[name] !== undefined && params[name] !== null)
    .sort()
    .map((name) => name + params[name])
    .join('');
  return createHmac('sha256', String(appSecret)).update(base).digest('hex').toUpperCase();
}

/** Lazada takes its products as XML, so anything interpolated is escaped. */
const xmlEscape = (value) => String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Where this seller's Lazada shop actually is. Exported so a test can hold
 * the mapping, because a correctly signed call to the wrong country is still
 * refused and the mistake reads as a signing problem.
 */
export function lazadaHost(credentials, account) {
  if (credentials?.host) return credentials.host;
  const region = String(account?.region ?? 'PH').toLowerCase();
  return LAZADA_HOSTS[region] ?? LAZADA_HOSTS.ph;
}

/** A signed Shopee call, with the five query parameters it always carries. */
async function callShopee({ credentials, path, body, what }) {
  for (const field of ['partner_id', 'partner_key', 'shop_id', 'access_token']) {
    if (!credentials?.[field]) throw missing('Shopee', field.replace(/_/g, ' '));
  }
  const host = credentials.host ?? SHOPEE_HOST;
  const timestamp = Math.floor(Date.now() / 1000);
  const sign = signShopee({
    path,
    partnerId: credentials.partner_id,
    partnerKey: credentials.partner_key,
    timestamp,
    accessToken: credentials.access_token,
    shopId: credentials.shop_id,
  });
  const query = new URLSearchParams({
    partner_id: String(credentials.partner_id),
    timestamp: String(timestamp),
    access_token: String(credentials.access_token),
    shop_id: String(credentials.shop_id),
    sign,
  });

  const out = await call(`${host}${path}?${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }, what);
  // Shopee answers 200 with an `error` field rather than an HTTP status, so
  // a run that only checked the status would record a refusal as sent.
  if (out.error) {
    throw new SendFailed(`${what} refused: ${out.error}${out.message ? ` — ${out.message}` : ''}`);
  }
  return out.response ?? out;
}

/**
 * A signed Lazada call. Everything travels as form parameters, which is
 * also what is signed — so the signature is computed over the same object
 * that is sent, never a subset of it.
 */
async function callLazada({ credentials, account, path, params, what }) {
  for (const field of ['app_key', 'app_secret', 'access_token']) {
    if (!credentials?.[field]) throw missing('Lazada', field.replace(/_/g, ' '));
  }
  const all = {
    app_key: credentials.app_key,
    access_token: credentials.access_token,
    sign_method: 'sha256',
    timestamp: String(Date.now()),
    ...params,
  };
  const sign = signLazada({ path, params: all, appSecret: credentials.app_secret });
  const body = new URLSearchParams({ ...all, sign });

  const out = await call(`${lazadaHost(credentials, account)}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body: body.toString(),
  }, what);
  // Lazada answers 200 and puts the verdict in `code`, where '0' is success.
  if (out.code !== undefined && String(out.code) !== '0') {
    const why = out.detail?.[0]?.message ?? out.message ?? JSON.stringify(out).slice(0, 200);
    throw new SendFailed(`${what} refused (${out.code}): ${why}`);
  }
  return out.data ?? out;
}

/** A reply in a Shopee buyer chat, as that shop. */
async function sendShopeeChat({ credentials, conversation, text }) {
  const toId = conversation?.buyer_handle ?? conversation?.external_id;
  if (!toId) throw new SendFailed('this thread has no Shopee id for the buyer');
  const out = await callShopee({
    credentials,
    path: '/api/v2/sellerchat/send_message',
    body: {
      to_id: Number(toId),
      message_type: 'text',
      content: { text: text.slice(0, 2000) },
    },
    what: 'Shopee chat',
  });
  return { external_id: out?.message_id ? String(out.message_id) : null };
}

/**
 * A reply in a Lazada buyer chat. Lazada threads a message onto a session
 * rather than addressing a person, so `external_id` — the thread id the
 * inbox filed the buyer's message under — is what identifies it.
 */
async function sendLazadaChat({ credentials, account, conversation, text }) {
  const sessionId = conversation?.external_id;
  if (!sessionId) {
    throw new SendFailed('this thread has no Lazada session id, so there is nothing to reply to');
  }
  const out = await callLazada({
    credentials,
    account,
    path: '/im/message/send',
    params: { session_id: String(sessionId), template_id: '1', txt: text.slice(0, 2000) },
    what: 'Lazada chat',
  });
  return { external_id: out?.message_id ? String(out.message_id) : null };
}

/** What a marketplace needs to know about a product, from our row. */
function listingFields(product, platform) {
  const meta = (product.platform_meta ?? {})[platform] ?? {};
  return {
    sku: product.sku,
    name: String(product.name ?? ''),
    description: String(product.description ?? ''),
    price: Number(product.price),
    stock: Number(product.stock ?? 0),
    weight: Number(product.weight_kg ?? 0.5),
    images: product.images ?? [],
    meta,
  };
}

/** Create or edit this product's listing in one Shopee shop. */
async function sendShopeeListing({ credentials, product, listing }) {
  const p = listingFields(product, 'shopee');
  const creating = !listing.external_id;
  const common = {
    item_name: p.name.slice(0, 120),
    description: p.description.slice(0, 3000),
    item_sku: p.sku,
    original_price: p.price,
    normal_stock: p.stock,
    weight: p.weight,
    image: { image_id_list: p.meta.image_ids ?? [], image_url_list: p.images },
  };
  const body = creating
    ? {
      ...common,
      category_id: Number(p.meta.category_id),
      // Shopee refuses a listing with no channel to ship it on.
      logistic_info: (p.meta.logistic_ids ?? []).map((id) => ({
        logistic_id: Number(id), enabled: true,
      })),
      attribute_list: p.meta.attributes ?? [],
      ...(p.meta.brand_id ? { brand: { brand_id: Number(p.meta.brand_id) } } : {}),
      ...(p.meta.dimension ? { dimension: p.meta.dimension } : {}),
      condition: p.meta.condition ?? 'NEW',
      item_status: 'NORMAL',
    }
    : { item_id: Number(listing.external_id), ...common };

  const out = await callShopee({
    credentials,
    path: creating ? '/api/v2/product/add_item' : '/api/v2/product/update_item',
    body,
    what: creating ? 'Shopee (creating the listing)' : 'Shopee (updating the listing)',
  });
  return { external_id: String(out?.item_id ?? listing.external_id ?? '') || null };
}

/**
 * Create or edit this product's listing in one Lazada shop. Lazada takes the
 * product as XML inside a form field, and that XML is one of the parameters
 * the signature covers — so it is built before signing, not after.
 */
async function sendLazadaListing({ credentials, account, product, listing }) {
  const p = listingFields(product, 'lazada');
  const creating = !listing.external_id;
  const esc = xmlEscape;

  const images = p.images.map((url) => `<Image>${esc(url)}</Image>`).join('');
  const attributes = Object.entries(p.meta.attributes ?? {})
    .map(([name, value]) => `<${name}>${esc(value)}</${name}>`).join('');
  const payload = `<?xml version="1.0" encoding="UTF-8"?>
<Request><Product>
  ${creating ? '' : `<ItemId>${esc(listing.external_id)}</ItemId>`}
  <PrimaryCategory>${esc(p.meta.category_id ?? '')}</PrimaryCategory>
  <Images>${images}</Images>
  <Attributes>
    <name>${esc(p.name)}</name>
    <description>${esc(p.description)}</description>
    <brand>${esc(p.meta.brand ?? 'No Brand')}</brand>
    ${attributes}
  </Attributes>
  <Skus><Sku>
    <SellerSku>${esc(p.sku)}</SellerSku>
    <quantity>${p.stock}</quantity>
    <price>${p.price}</price>
    <package_weight>${p.weight}</package_weight>
    <package_length>${esc(p.meta.length_cm ?? 10)}</package_length>
    <package_width>${esc(p.meta.width_cm ?? 10)}</package_width>
    <package_height>${esc(p.meta.height_cm ?? 10)}</package_height>
    <Images>${images}</Images>
  </Sku></Skus>
</Product></Request>`;

  const out = await callLazada({
    credentials,
    account,
    path: creating ? '/product/create' : '/product/update',
    params: { payload },
    what: creating ? 'Lazada (creating the listing)' : 'Lazada (updating the listing)',
  });
  return { external_id: String(out?.item_id ?? listing.external_id ?? '') || null };
}

/**
 * TikTok Shop. The base string wraps the app secret around everything: the
 * secret, the API path, the query parameters sorted as name+value, the
 * request body verbatim, then the secret again. HMAC-SHA256 under that same
 * secret, lower-case hex.
 *
 * `access_token` is excluded along with `sign` — it travels in a header, not
 * the query, and signing it produces a signature TikTok will not reproduce.
 * The body goes in as the exact string that is sent, which is why
 * `callTikTokShop()` serialises once and both signs and sends that.
 */
export function signTikTok({ path, params, body = '', appSecret }) {
  const sorted = Object.keys(params)
    .filter((name) => name !== 'sign' && name !== 'access_token'
      && params[name] !== undefined && params[name] !== null)
    .sort()
    .map((name) => name + params[name])
    .join('');
  const base = `${appSecret}${path}${sorted}${body}${appSecret}`;
  return createHmac('sha256', String(appSecret)).update(base).digest('hex');
}

/** A signed TikTok Shop call: signature in the query, token in a header. */
async function callTikTokShop({ credentials, path, method = 'POST', body, what }) {
  for (const field of ['app_key', 'app_secret', 'access_token', 'shop_cipher']) {
    if (!credentials?.[field]) throw missing('TikTok Shop', field.replace(/_/g, ' '));
  }
  const host = credentials.host ?? TIKTOK_SHOP_HOST;
  const params = {
    app_key: credentials.app_key,
    shop_cipher: credentials.shop_cipher,
    timestamp: String(Math.floor(Date.now() / 1000)),
    version: TIKTOK_VERSION,
  };
  const payload = body === undefined ? '' : JSON.stringify(body);
  const sign = signTikTok({ path, params, body: payload, appSecret: credentials.app_secret });

  const out = await call(`${host}${path}?${new URLSearchParams({ ...params, sign })}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-tts-access-token': String(credentials.access_token),
    },
    ...(body === undefined ? {} : { body: payload }),
  }, what);
  // Like the other two, TikTok Shop answers 200 and puts the verdict in the
  // body — `code` 0 is success, anything else is a refusal.
  if (out.code !== undefined && Number(out.code) !== 0) {
    throw new SendFailed(`${what} refused (${out.code}): ${out.message ?? 'no reason given'}`);
  }
  // And one level deeper: a batch call answers `code: 0, message: 'Success'`
  // while `data.errors` lists the items it would not touch, each with its own
  // code — "You can't edit other sellers' products" arrives that way. A
  // sender that stopped at the outer code would record those as done.
  const failed = out.data?.errors;
  if (Array.isArray(failed) && failed.length) {
    const first = failed[0];
    throw new SendFailed(
      `${what} refused (${first.code ?? 'no code'}): ${first.message ?? 'no reason given'}`);
  }
  return out.data ?? out;
}

/** A reply in a TikTok Shop buyer chat, on the conversation it belongs to. */
async function sendTikTokChat({ credentials, conversation, text }) {
  const conversationId = conversation?.external_id;
  if (!conversationId) {
    throw new SendFailed('this thread has no TikTok conversation id, so there is nothing to reply to');
  }
  const out = await callTikTokShop({
    credentials,
    path: `/customer_service/${TIKTOK_VERSION}/conversations/${conversationId}/messages`,
    // `content` is itself a JSON string, not an object — TikTok reads the
    // message out of a string field, and an object there is rejected.
    body: { type: 'TEXT', content: JSON.stringify({ content: text.slice(0, 2000) }) },
    what: 'TikTok Shop chat',
  });
  return { external_id: out?.message_id ? String(out.message_id) : null };
}

/** Create or edit this product's listing in one TikTok Shop. */
async function sendTikTokListing({ credentials, product, listing }) {
  const p = listingFields(product, 'tiktok');
  const creating = !listing.external_id;
  const out = await callTikTokShop({
    credentials,
    path: creating
      ? `/product/${TIKTOK_VERSION}/products`
      : `/product/${TIKTOK_VERSION}/products/${listing.external_id}`,
    method: creating ? 'POST' : 'PUT',
    body: {
      title: p.name.slice(0, 255),
      description: `<p>${p.description}</p>`,
      category_id: String(p.meta.category_id ?? ''),
      ...(p.meta.brand_id ? { brand_id: String(p.meta.brand_id) } : {}),
      main_images: p.images.map((uri) => ({ uri })),
      skus: [{
        seller_sku: p.sku,
        price: { amount: String(p.price), currency: product.currency ?? 'PHP' },
        inventory: [{
          warehouse_id: String(p.meta.warehouse_id ?? ''),
          quantity: p.stock,
        }],
      }],
      package_weight: { value: String(p.weight), unit: 'KILOGRAM' },
    },
    what: creating
      ? 'TikTok Shop (creating the listing)'
      : 'TikTok Shop (updating the listing)',
  });
  return { external_id: String(out?.product_id ?? listing.external_id ?? '') || null };
}

/**
 * A post on TikTok, which is the other API entirely: no signature, a Bearer
 * token, and `PULL_FROM_URL` so TikTok fetches the media from our server —
 * the same reason an upload has to be a full address rather than a path.
 *
 * There is no endpoint to change a post once it is live, which `sendPost()`
 * refuses before reaching here, and nothing to post without media.
 */
async function sendTikTokPost({ credentials, post }) {
  const token = credentials?.access_token;
  if (!token) throw missing('TikTok', 'access token');
  if (!post.media_url) {
    throw new SendFailed('TikTok needs an image or a video; this post has no media');
  }
  const isVideo = /\.(mp4|mov|webm)(\?|$)/i.test(post.media_url);
  const host = credentials.content_host ?? TIKTOK_CONTENT_HOST;

  const out = await call(
    `${host}/v2/post/publish/${isVideo ? 'video' : 'content'}/init/`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify({
        post_info: {
          title: String(post.title ?? '').slice(0, 90),
          description: String(post.body ?? '').slice(0, 4000),
          privacy_level: process.env.TIKTOK_PRIVACY_LEVEL ?? 'PUBLIC_TO_EVERYONE',
        },
        source_info: isVideo
          ? { source: 'PULL_FROM_URL', video_url: post.media_url }
          : { source: 'PULL_FROM_URL', photo_cover_index: 0, photo_images: [post.media_url] },
        post_mode: 'DIRECT_POST',
        media_type: isVideo ? 'VIDEO' : 'PHOTO',
      }),
    }, 'TikTok');

  // This API reports in an `error` object whose code is 'ok' when nothing
  // went wrong, so an empty-looking answer is not the same as a success.
  const code = out?.error?.code;
  if (code && code !== 'ok') {
    throw new SendFailed(`TikTok refused it (${code}): ${out.error.message ?? 'no reason given'}`);
  }
  return { external_id: out?.data?.publish_id ? String(out.data.publish_id) : null };
}

/**
 * Hide or show this product's listing in one Shopee shop.
 *
 * One call does both directions: `unlist_item` takes an `item_list` of
 * `{item_id, unlist}`, so hiding is `unlist: true` and showing again is
 * `unlist: false`. The listing and its item id stay put either way, which is
 * the whole difference from `delete_item` below.
 */
async function setShopeeListingHidden({ credentials, listing, hidden }) {
  if (!listing.external_id) {
    throw new SendFailed(
      `this shop has no Shopee item id for the product, so there is nothing to ${hidden ? 'hide' : 'show'}`);
  }
  const out = await callShopee({
    credentials,
    path: '/api/v2/product/unlist_item',
    body: { item_list: [{ item_id: Number(listing.external_id), unlist: hidden }] },
    what: hidden ? 'Shopee (hiding the listing)' : 'Shopee (showing the listing)',
  });
  // Shopee reports per item here, so a failure for the one item we sent is
  // inside the list rather than in the top-level `error`.
  const refused = (out?.failure_list ?? []).find((f) => f.failed_reason || f.failed_error);
  if (refused) {
    throw new SendFailed(
      `Shopee would not ${hidden ? 'hide' : 'show'} it: `
      + `${refused.failed_reason ?? refused.failed_error}`);
  }
  return { external_id: String(listing.external_id) };
}

/**
 * Hide or show this product's listing in one TikTok Shop.
 *
 * Two endpoints rather than a flag: `products/deactivate` hides, and the
 * product's status becomes `Seller_deactivated`; `products/activate` shows it
 * again. Worth knowing about the second one — TikTok puts an activated
 * product back through its own audit, so the status becomes `Pending` and it is not
 * visible the moment this returns. The row reads LISTED because that is what
 * was asked for and accepted; TikTok's own audit is the gap.
 */
async function setTikTokListingHidden({ credentials, listing, hidden }) {
  if (!listing.external_id) {
    throw new SendFailed(
      `this shop has no TikTok product id, so there is nothing to ${hidden ? 'hide' : 'show'}`);
  }
  await callTikTokShop({
    credentials,
    path: `/product/${TIKTOK_VERSION}/products/${hidden ? 'deactivate' : 'activate'}`,
    body: { product_ids: [String(listing.external_id)] },
    what: hidden ? 'TikTok Shop (hiding the listing)' : 'TikTok Shop (showing the listing)',
  });
  return { external_id: String(listing.external_id) };
}

/**
 * Hide or show this product's listing in one Lazada shop. The two directions
 * use different endpoints, which is Lazada's doing rather than ours.
 *
 * **Hiding** is `/product/deactivate` — purpose-built, and it skips the
 * quality check. Note its parameter name: `apiRequestBody`, not the `payload`
 * that `/product/create` and `/product/update` take. The signature covers
 * whichever name is sent, so the wrong one fails as a signature error.
 *
 * **Showing** has no endpoint of its own: Lazada publishes no
 * `/product/activate`, and deactivate is one-way. The way back is the older
 * one it was built to simplify — `/product/update` carrying a SKU whose
 * `Status` is `active`. Four things line that up: Lazada's own announcement
 * of deactivate says sellers previously used UpdateProduct to activate and
 * deactivate and that the new endpoint skips the QC check; `/product/update`
 * documents a response `item_status` of Active, InActive or Pending QC;
 * `/products/get` returns per-SKU `Status: active` and filters on `inactive`;
 * and a production multichannel integration implements exactly this XML to
 * toggle a listing on and off. None of that is a request-side field list from
 * Lazada, which is behind a sign-in, so this is the least-guessed thing
 * available rather than a confirmed one.
 *
 * The asymmetry has a consequence worth knowing: going back through
 * `/product/update` means the quality check, so the product can land in
 * `Pending QC` rather than visible straight away — the same shape as TikTok's
 * activate.
 */
async function setLazadaListingHidden({ credentials, account, product, listing, hidden }) {
  if (!hidden) {
    if (!product?.sku) {
      throw new SendFailed('this product has no seller sku, so Lazada has nothing to key the change on');
    }
    await callLazada({
      credentials,
      account,
      path: '/product/update',
      params: {
        payload: '<?xml version="1.0" encoding="UTF-8"?>'
          + `<Request><Product><Skus><Sku><SellerSku>${xmlEscape(product.sku)}</SellerSku>`
          + '<Status>active</Status></Sku></Skus></Product></Request>',
      },
      what: 'Lazada (showing the listing)',
    });
    return { external_id: listing.external_id ? String(listing.external_id) : null };
  }
  if (!listing.external_id) {
    throw new SendFailed('this shop has no Lazada item id for the product, so there is nothing to hide');
  }
  await callLazada({
    credentials,
    account,
    path: '/product/deactivate',
    params: {
      apiRequestBody:
        `<Request><Product><ItemId>${String(listing.external_id)}</ItemId></Product></Request>`,
    },
    what: 'Lazada (hiding the listing)',
  });
  return { external_id: String(listing.external_id) };
}

/**
 * Take this product's listing off one Shopee shop — permanently.
 *
 * Shopee has two calls here and they are not interchangeable:
 * `unlist_item` takes an `item_list` of `{item_id, unlist}` and only hides a
 * listing, while `delete_item` takes one `item_id` and is documented as
 * "permanently delete". This app's delist means the shop should no longer
 * carry the product at all — the row goes once every shop confirms — so
 * `delete_item` is the matching call, as Lazada's `/product/remove` is.
 * If a "hide it for now" action is ever wanted, `unlist_item` is what it
 * would use; do not quietly swap one for the other.
 */
async function removeShopeeListing({ credentials, listing }) {
  if (!listing.external_id) {
    throw new SendFailed('this shop has no Shopee item id for the product, so there is nothing to remove');
  }
  await callShopee({
    credentials,
    path: '/api/v2/product/delete_item',
    body: { item_id: Number(listing.external_id) },
    what: 'Shopee (removing the listing)',
  });
  return { external_id: null };
}

/**
 * Take this product's listing off one TikTok Shop — permanently.
 *
 * Same pair as Shopee: `POST /product/202309/products/deactivate` hides,
 * `DELETE /product/202309/products` deletes, and delete is what a delist
 * means here. The body takes up to 20 ids; one goes out because one listing
 * is one shop's copy, and a result belongs to the row that went in.
 */
async function removeTikTokListing({ credentials, listing }) {
  if (!listing.external_id) {
    throw new SendFailed('this shop has no TikTok product id, so there is nothing to remove');
  }
  await callTikTokShop({
    credentials,
    path: `/product/${TIKTOK_VERSION}/products`,
    method: 'DELETE',
    body: { product_ids: [String(listing.external_id)] },
    what: 'TikTok Shop (removing the listing)',
  });
  return { external_id: null };
}

/** Take this product's listing back off one Lazada shop. */
async function removeLazadaListing({ credentials, account, product }) {
  await callLazada({
    credentials,
    account,
    path: '/product/remove',
    params: { seller_sku_list: JSON.stringify([product.sku]) },
    what: 'Lazada (removing the listing)',
  });
  return { external_id: null };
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
  return ['Meta DMs', 'Facebook posts', 'Instagram posts',
    'Shopee chat and listings', 'Lazada chat and listings',
    'TikTok Shop chat and listings', 'TikTok posts', email]
    .filter(Boolean).join(', ')
    + '; a delist removes the listing, hiding keeps it, on all three';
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
  if (kind === 'product_publish' || kind === 'product_update'
      || kind === 'product_delist' || kind === 'product_hide') {
    const action = kind === 'product_delist' ? 'delist'
      : kind === 'product_hide' ? (payload.hidden === false ? 'show' : 'hide')
        : 'list';
    return sendListings(ctx, { payload, product: extra.product, action });
  }
  // sales_reply and anything a desk was simply asked to write.
  return sendDirect(ctx, { approval, payload });
}

async function sendChatReply(ctx, { approval, payload, conversation }) {
  const text = String(payload.draft ?? '').trim();
  const conversationId = payload.conversation_id ?? conversation?.id ?? null;
  if (!conversationId) {
    // A chase is addressed to an order, and these marketplaces do not let a
    // seller open a conversation — only reply inside one. With no thread
    // there is genuinely nowhere to put it, so say which buyer and on which
    // shop rather than falling through to "nothing knows how to send on
    // shopee_chat", which reads like a missing sender.
    const channel = payload.channel ?? '';
    if (channel && channel !== 'email') {
      return { ok: false, results: [{ error:
        `${channel.replace(/_/g, ' ')} only takes a reply inside a thread the buyer `
        + `started, and ${payload.recipient ?? 'this buyer'} has none on this shop — `
        + 'chase them from their conversation in the inbox, or on the order itself' }] };
    }
    return sendDirect(ctx, { approval, payload });
  }

  const channel = conversation?.channel ?? payload.channel ?? '';
  // The thread's own account first: it is the page or shop the buyer wrote
  // to, and answering as anyone else is the tenancy leak this file opens by
  // warning about. `payload.account_id` is the fallback for a chase, which
  // names the shop the order was placed on.
  const accountId = conversation?.account_id ?? payload.account_id ?? null;
  const report = (result) => ctx.recordSentMessage({
    conversationId,
    approvalId: approval.id,
    body: text,
    externalId: result.external_id ?? null,
    failed: result.error ?? null,
  });

  try {
    if (channel === 'meta_dm' || channel === 'instagram_dm') {
      const credentials = await ctx.credentialsFor(accountId);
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
    const marketplaceChat = {
      shopee_chat: sendShopeeChat,
      lazada_chat: sendLazadaChat,
      tiktok_dm: sendTikTokChat,
    }[channel];
    if (marketplaceChat) {
      const credentials = await ctx.credentialsFor(accountId);
      const account = await ctx.accountFor(accountId);
      const out = await marketplaceChat({ credentials, account, conversation, text });
      await report(out);
      return { ok: true, results: [out] };
    }
    throw new SendFailed(`nothing here knows how to send on "${channel || 'no channel'}"`);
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
  const covers = approvalCovers(payload);
  const pending = (post.targets ?? []).filter(
    (t) => (t.state === 'PUBLISH_PENDING' || t.state === 'UPDATE_PENDING') && covers(t));
  if (!pending.length) return { ok: true, results: [] };

  // The words that were approved are the ones on the approval, not the ones
  // on the row. An edit to a live post files the new text as `draft` and
  // deliberately leaves `social_posts.body` alone until the platforms have
  // taken it, so a sender reading the row would send the caption the seller
  // just changed away from — the request succeeds and nothing visibly
  // happens. The sync workflow sends `payload.draft` for the same reason.
  const approved = { ...post, body: payload?.draft ?? post.body };

  const results = [];
  // What the platform took, waiting to be written down. Reporting is a
  // separate step from sending so a database that blinks cannot be recorded
  // as a platform that refused.
  const sent = [];
  for (const target of pending) {
    // An id means the platform already holds this copy, so this is an edit —
    // the same test the workflow makes. Going by the pending state instead
    // would re-publish a copy that failed on its way back to us and leave
    // two of it out there.
    const editing = Boolean(target.external_id);
    try {
      if (editing && (target.platform === 'instagram' || target.platform === 'tiktok')) {
        throw new SendFailed(`${target.platform} cannot edit a post once it is published`);
      }
      // Named, not defaulted. A platform nobody has written a sender for must
      // refuse by name — falling through to the Facebook one would post a
      // business's caption to the wrong place and call it sent.
      const send = {
        facebook: sendFacebookPost,
        instagram: sendInstagramPost,
        tiktok: sendTikTokPost,
      }[target.platform];
      if (!send) {
        if (target.platform === 'shopee' || target.platform === 'lazada') {
          throw new SendFailed(
            `${target.platform} takes a listing, not a caption — a post cannot go there`);
        }
        throw new SendFailed(`nothing here knows how to post on ${target.platform}`);
      }

      const credentials = await ctx.credentialsFor(target.account_id);
      const account = await ctx.accountFor(target.account_id);
      const out = await send({ credentials, account, post: approved, target });

      // The platform has it. From here a failure is ours, not the platform's,
      // and the two must not be confused: writing FAILED now would lose the
      // id that came back, and because create-or-edit is decided by
      // `external_id`, the next publish would put a *second* copy on the page.
      // Left pending it reads "sending", which is the honest answer — the send
      // happened and we could not write it down.
      sent.push({ target, out });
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

  for (const { target, out } of sent) {
    try {
      await ctx.recordPostTarget({
        postId: post.id,
        accountId: target.account_id,
        state: 'PUBLISHED',
        externalId: out.external_id,
      });
    } catch (err) {
      // Say it on the result rather than on the row: the copy is live, and
      // the row staying PUBLISH_PENDING is what stops a retry duplicating it.
      const where = results.find((r) => r.account_id === target.account_id);
      if (where) where.unrecorded = `${target.platform} took it (${out.external_id ?? 'no id'})`
        + `, but writing that down failed: ${err.message}`;
      console.error('[send] post went out but could not be recorded:', err.message);
    }
  }
  return { ok: results.some((r) => !r.error), results };
}

/**
 * Send this product to each shop whose listing is waiting on it.
 *
 * The same rule as `sendPost`: the listings that were PUBLISH_PENDING or
 * UPDATE_PENDING when this started are what the results belong to, because
 * a response carries nothing of ours. Two Shopee shops on one business are
 * two listings and two results, never one overwriting the other.
 *
 * Whether a shop is being told to create or to edit comes from whether that
 * listing already has the platform's own id — not from the approval kind, so
 * a product published to a second shop later still creates there while
 * updating where it is already live.
 */
async function sendListings(ctx, { payload, product, action }) {
  if (!product) return { ok: false, results: [{ error: 'that product is gone' }] };
  const covers = approvalCovers(payload);
  const pending = (product.listings ?? []).filter(
    (l) => (l.state === 'PUBLISH_PENDING' || l.state === 'UPDATE_PENDING') && covers(l));
  if (!pending.length) return { ok: true, results: [] };

  const delisting = action === 'delist';
  // Where each copy lands when the marketplace accepts it. A hidden listing
  // is still the shop's, which is why it is not NOT_LISTED.
  const settled = { delist: 'NOT_LISTED', hide: 'HIDDEN', show: 'LISTED', list: 'LISTED' }[action];

  const results = [];
  // Taken by the marketplace, not yet written down. Separate from the send
  // for the same reason as in sendPost, and it matters most on a delist: the
  // listing is already gone from the shop, so recording FAILED there would
  // block the pending product delete over a database error.
  const done = [];
  for (const listing of pending) {
    try {
      const send = pickListingSender(listing.platform, action);
      const credentials = await ctx.credentialsFor(listing.account_id);
      const account = await ctx.accountFor(listing.account_id);
      const out = await send({ credentials, account, product, listing, hidden: action === 'hide' });

      done.push({ listing, out });
      results.push({ account_id: listing.account_id, platform: listing.platform, ...out });
    } catch (err) {
      const error = err instanceof SendFailed ? err.message : `could not send: ${err.message}`;
      await ctx.recordProductListing({
        productId: product.id,
        accountId: listing.account_id,
        state: 'FAILED',
        error,
        delisting,
      }).catch(() => {});
      results.push({ account_id: listing.account_id, platform: listing.platform, error });
    }
  }

  for (const { listing, out } of done) {
    try {
      await ctx.recordProductListing({
        productId: product.id,
        accountId: listing.account_id,
        state: settled,
        externalId: delisting ? null : out.external_id,
        delisting,
      });
    } catch (err) {
      const where = results.find((r) => r.account_id === listing.account_id);
      if (where) where.unrecorded = `${listing.platform} did it, but writing that `
        + `down failed: ${err.message}`;
      console.error('[send] listing changed but could not be recorded:', err.message);
    }
  }
  return { ok: results.some((r) => !r.error), results };
}

/**
 * Named, not defaulted, for the same reason the post senders are: a platform
 * nobody has written a sender for must refuse by name rather than be handed
 * to whichever sender happens to be first.
 */
function pickListingSender(platform, action) {
  const byAction = {
    list: { shopee: sendShopeeListing, lazada: sendLazadaListing, tiktok: sendTikTokListing },
    delist: { shopee: removeShopeeListing, lazada: removeLazadaListing, tiktok: removeTikTokListing },
    hide: { shopee: setShopeeListingHidden, lazada: setLazadaListingHidden,
      tiktok: setTikTokListingHidden },
    show: { shopee: setShopeeListingHidden, lazada: setLazadaListingHidden,
      tiktok: setTikTokListingHidden },
  }[action] ?? {};
  const send = byAction[platform];
  if (send) return send;
  throw new SendFailed(`nothing here knows how to ${action === 'list' ? 'list' : action} on ${platform}`);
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
