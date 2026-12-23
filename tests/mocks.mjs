// Every platform this app sends to, in one process.
//
// The point of these is not to be faithful marketplaces — it is to be
// faithful about the two things that actually bite:
//
//   * all three marketplaces answer **HTTP 200 and put the refusal in the
//     body**, so a mock that returned 400 for a failure would let a sender
//     that only reads the status pass; and
//   * the signature is a real HMAC over a real base string, so a sender that
//     signs one thing and sends another is caught here rather than by a
//     seller.
//
// Each request is recorded so a test can assert *which* endpoint was called —
// the difference between hiding a listing and deleting one is the whole of
// that feature, and both answer success.
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';

const PORT = 4700;
export const calls = [];

const SHOPEE_KEY = 'shopee-partner-key';
const LAZADA_SECRET = 'lazada-app-secret';
const TIKTOK_SECRET = 'tiktok-app-secret';

// The same three schemes senders.js implements, written out independently
// here. If the two ever disagree the test fails, which is the point: a mock
// that imported the signer would agree with a wrong signer.
const shopeeBase = (path, ts, token, shop) =>
  `2000000${path}${ts}${token}${shop}`;

const lazadaBase = (path, params) => path + Object.keys(params)
  .filter((k) => k !== 'sign').sort()
  .map((k) => k + params[k]).join('');

const tiktokBase = (path, params, body) => TIKTOK_SECRET + path
  + Object.keys(params).filter((k) => k !== 'sign' && k !== 'access_token')
      .sort().map((k) => k + params[k]).join('')
  + (body ?? '') + TIKTOK_SECRET;

const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

// Tests flip these to make a platform refuse.
export const behaviour = {
  shopeeError: null,      // string → Shopee puts it in `error`
  lazadaCode: null,       // string → Lazada's non-'0' code
  tiktokCode: null,       // number → TikTok's outer code
  tiktokItemErrors: null, // array  → TikTok's data.errors trap
  metaStatus: null,       // number → Meta's HTTP status (Meta DOES use status)
  modelReply: 'Opo sir, meron po kaming stock. Salamat po!',
  modelEmpty: false,
  modelFail: false,
};

export function reset() {
  calls.length = 0;
  Object.assign(behaviour, {
    shopeeError: null, lazadaCode: null, tiktokCode: null,
    tiktokItemErrors: null, metaStatus: null,
    modelReply: 'Opo sir, meron po kaming stock. Salamat po!',
    modelEmpty: false, modelFail: false,
  });
}

export const called = (pattern) => calls.filter((c) => c.path.includes(pattern));
export const calledOnce = (pattern) => called(pattern).length === 1;
export const neverCalled = (pattern) => called(pattern).length === 0;

const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    const query = Object.fromEntries(url.searchParams);
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
    const entry = { method: req.method, path, query, body, raw,
                    headers: req.headers, signatureOk: null };
    calls.push(entry);

    // ---------------------------------------------------------- the model
    if (path.endsWith('/chat/completions')) {
      if (behaviour.modelFail) return json(res, 500, { error: 'model down' });
      if (behaviour.modelEmpty) {
        return json(res, 200, { choices: [{ message: { content: '' } }] });
      }
      return json(res, 200,
        { choices: [{ message: { content: behaviour.modelReply } }] });
    }

    // --------------------------------------------------------- the email
    if (path === '/email/send') {
      return json(res, 200, { id: 'email-1' });
    }

    // ----------------------------------------------------------- Shopee
    // Signed, and 200-with-an-error-in-the-body on refusal.
    if (path.startsWith('/api/v2/')) {
      const expected = createHmac('sha256', SHOPEE_KEY)
        .update(shopeeBase(path, query.timestamp, query.access_token, query.shop_id))
        .digest('hex');
      entry.signatureOk = expected === query.sign;
      if (!entry.signatureOk) return json(res, 200, { error: 'error_sign' });
      if (behaviour.shopeeError) {
        return json(res, 200, { error: behaviour.shopeeError, message: 'refused' });
      }
      return json(res, 200, { error: '', response: { item_id: 777, message_id: 'sp-m1' } });
    }

    // ----------------------------------------------------------- Lazada
    // UPPER-case hex, every parameter signed, '0' is success.
    //
    // Lazada puts every parameter — system and business alike — in the
    // form-encoded BODY, not the query string, so the mock has to read them
    // from there or it would verify a signature over nothing and reject
    // every correctly signed call.
    if (path.startsWith('/im/') || path.startsWith('/product/')
        || path.startsWith('/message/')) {
      const form = Object.fromEntries(new URLSearchParams(raw));
      const params = { ...query, ...form };
      entry.form = form;
      const expected = createHmac('sha256', LAZADA_SECRET)
        .update(lazadaBase(path, params)).digest('hex').toUpperCase();
      entry.signatureOk = expected === (params.sign ?? query.sign);
      if (!entry.signatureOk) {
        return json(res, 200, { code: 'IncompleteSignature', message: 'bad sign' });
      }
      if (behaviour.lazadaCode) {
        return json(res, 200, { code: behaviour.lazadaCode, message: 'refused' });
      }
      return json(res, 200, { code: '0', data: { item_id: 888 } });
    }

    // ------------------------------------------------------- TikTok Shop
    // Body inside the base string; access_token excluded; the refusal can
    // hide one level down in data.errors.
    if (path.startsWith('/product/') || path.startsWith('/customer_service/')
        || path.startsWith('/api/products') || path.includes('/202309/')) {
      const expected = createHmac('sha256', TIKTOK_SECRET)
        .update(tiktokBase(path, query, raw)).digest('hex');
      entry.signatureOk = expected === query.sign;
      if (!entry.signatureOk) return json(res, 200, { code: 105000, message: 'sign' });
      if (behaviour.tiktokCode) {
        return json(res, 200, { code: behaviour.tiktokCode, message: 'refused' });
      }
      if (behaviour.tiktokItemErrors) {
        return json(res, 200, { code: 0, message: 'Success',
          data: { errors: behaviour.tiktokItemErrors } });
      }
      return json(res, 200, { code: 0, message: 'Success', data: { products: [] } });
    }

    // ---------------------------------------------- TikTok Content Posting
    // No signature at all, Bearer auth, verdict in error.code === 'ok'.
    if (path.startsWith('/v2/post/')) {
      return json(res, 200, { data: { publish_id: 'tt-pub-1' }, error: { code: 'ok' } });
    }

    // ------------------------------------------------------------- Meta
    if (behaviour.metaStatus && behaviour.metaStatus >= 400) {
      return json(res, behaviour.metaStatus,
        { error: { message: 'Meta refused', code: 190 } });
    }
    return json(res, 200, { id: 'meta-1', post_id: 'page_123' });
  });
});

export const SIGNING = { SHOPEE_KEY, LAZADA_SECRET, TIKTOK_SECRET };

export function start() {
  return new Promise((r) => server.listen(PORT, '127.0.0.1', () => r(PORT)));
}
export function stop() { server.close(); }

if (process.argv[1]?.endsWith('mocks.mjs')) {
  await start();
  console.log(`mocks on ${PORT}`);
}
