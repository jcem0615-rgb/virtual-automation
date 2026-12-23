// The three marketplace signers, held to a base string written out by hand.
//
// This is the suite where the obvious test is worthless. Signing with the
// signer and checking it equals itself proves nothing; each of these schemes
// has a trap that yields a *plausible* signature rather than an error, so the
// expected base string is spelled out here character by character and the
// HMAC computed independently.
//
// The traps, one per platform:
//   * Shopee signs five fields that are all strings of digits, so swapping
//     two of them still produces a valid-looking signature.
//   * Lazada sorts and signs EVERY parameter, so one added later and left out
//     of the sort breaks every call after it — and the hex is UPPER case,
//     where Shopee's is lower.
//   * TikTok puts the request body inside the base string, so a sender that
//     re-serialises the body signs one thing and sends another; and it
//     excludes access_token, which rides in a header.
import { createHmac } from 'node:crypto';
import { check, section, done } from './lib.mjs';

const REPO = process.env.REPO
  ?? new URL('../', import.meta.url).pathname.replace(/\/$/, '');
const { signShopee, signLazada, signTikTok } = await import(`${REPO}/backend/senders.js`);

const hmac = (key, base, upper = false) => {
  const d = createHmac('sha256', key).update(base).digest('hex');
  return upper ? d.toUpperCase() : d;
};

section('Shopee: a bare concatenation, seconds, lower-case hex');
{
  const partnerId = '2000123';
  const key = 'partner-key';
  const path = '/api/v2/product/get_item_list';
  const ts = 1700000000;              // seconds, not milliseconds
  const token = 'tok-abc';
  const shopId = '55512345';

  // partner id | path | timestamp | access token | shop id — in that order,
  // nothing between them.
  const base = `${partnerId}${path}${ts}${token}${shopId}`;
  const expected = hmac(key, base);

  const got = signShopee({ partnerId, partnerKey: key, path, timestamp: ts,
    accessToken: token, shopId });
  check('it matches the hand-written base string', got === expected,
    `${String(got).slice(0, 16)}… vs ${expected.slice(0, 16)}…`);
  check('…and it is lower-case hex', got === got.toLowerCase());
  check('…64 hex characters', /^[0-9a-f]{64}$/.test(got));

  // The trap: every field is digits, so a transposition still signs.
  const swapped = signShopee({ partnerId: shopId, partnerKey: key, path,
    timestamp: ts, accessToken: token, shopId: partnerId });
  check('swapping partner id and shop id gives a DIFFERENT signature, '
      + 'so the order is really being honoured', swapped !== got);

  check('a different timestamp changes it',
    signShopee({ partnerId, partnerKey: key, path, timestamp: ts + 1,
      accessToken: token, shopId }) !== got);
  check('a different path changes it',
    signShopee({ partnerId, partnerKey: key, path: '/api/v2/product/delete_item',
      timestamp: ts, accessToken: token, shopId }) !== got);
  check('a different key changes it',
    signShopee({ partnerId, partnerKey: 'other', path, timestamp: ts,
      accessToken: token, shopId }) !== got);
}

section('Lazada: path then every parameter sorted, UPPER-case hex, millis');
{
  const secret = 'app-secret';
  const path = '/im/message/send';
  const params = {
    app_key: '123456',
    timestamp: '1700000000000',        // milliseconds
    sign_method: 'sha256',
    access_token: 'laz-token',
    session_id: 's-1',
    template_id: '1',
  };

  // Path, then name+value for every parameter sorted by name, `sign` excluded.
  const base = path + Object.keys(params).sort()
    .map((k) => k + params[k]).join('');
  const expected = hmac(secret, base, true);

  const got = signLazada({ appSecret: secret, path, params });
  check('it matches the hand-written base string', got === expected,
    `${String(got).slice(0, 16)}… vs ${expected.slice(0, 16)}…`);
  check('…and it is UPPER-case hex, unlike Shopee\u2019s', got === got.toUpperCase());

  // The trap: the sort covers ALL parameters, so one added later must change
  // the signature or every call after it breaks.
  const withExtra = signLazada({ appSecret: secret, path,
    params: { ...params, item_id: '999' } });
  check('a parameter added later changes the signature, so none is skipped',
    withExtra !== got);

  // `sign` itself is never part of what is signed.
  const withSign = signLazada({ appSecret: secret, path,
    params: { ...params, sign: 'ABCDEF' } });
  check('a `sign` already in the params is excluded from the base string',
    withSign === got);

  // Order of the keys as given must not matter — only the sorted order does.
  const shuffled = Object.fromEntries(Object.entries(params).reverse());
  check('the parameters are sorted, not taken in the order given',
    signLazada({ appSecret: secret, path, params: shuffled }) === got);
}

section('TikTok Shop: the secret wraps the whole thing, body included');
{
  const secret = 'tts-secret';
  const path = '/product/202309/products';
  const body = '{"product_ids":["123"]}';
  const params = {
    app_key: 'k1',
    timestamp: '1700000000',           // seconds
    shop_cipher: 'cipher-1',
    access_token: 'tts-token',         // excluded: it rides in a header
  };

  const signed = Object.keys(params)
    .filter((k) => k !== 'sign' && k !== 'access_token')
    .sort().map((k) => k + params[k]).join('');
  const base = `${secret}${path}${signed}${body}${secret}`;
  const expected = hmac(secret, base);

  const got = signTikTok({ appSecret: secret, path, params, body });
  check('it matches the hand-written base string', got === expected,
    `${String(got).slice(0, 16)}… vs ${expected.slice(0, 16)}…`);
  check('…lower-case hex', got === got.toLowerCase());

  // The trap: access_token must NOT be signed, because it is sent as a header.
  const withoutToken = signTikTok({ appSecret: secret, path, body,
    params: { app_key: 'k1', timestamp: '1700000000', shop_cipher: 'cipher-1' } });
  check('dropping access_token from the params changes nothing — '
      + 'it was never signed', withoutToken === got);

  // The other trap: the body is inside the base string, byte for byte.
  const otherBody = signTikTok({ appSecret: secret, path, params,
    body: '{"product_ids":["456"]}' });
  check('a different body changes the signature', otherBody !== got);
  const respaced = signTikTok({ appSecret: secret, path, params,
    body: '{"product_ids": ["123"]}' });   // one space more
  check('…and so does re-serialising the same object with different spacing, '
      + 'which is why the sender signs the exact bytes it sends',
    respaced !== got);

  const noBody = signTikTok({ appSecret: secret, path, params });
  check('a call with no body still signs', typeof noBody === 'string'
    && /^[0-9a-f]{64}$/.test(noBody));
  check('…and differs from one with a body', noBody !== got);
}

section('The three schemes really are different');
{
  const same = { path: '/x', ts: 1700000000 };
  const a = signShopee({ partnerId: '1', partnerKey: 'k', path: same.path,
    timestamp: same.ts, accessToken: 't', shopId: '2' });
  const b = signLazada({ appSecret: 'k', path: same.path,
    params: { timestamp: String(same.ts) } });
  const c = signTikTok({ appSecret: 'k', path: same.path,
    params: { timestamp: String(same.ts) } });
  check('no two agree, so none is quietly standing in for another',
    new Set([a, b.toLowerCase(), c]).size === 3);
  check('…and each is a pure function — the same input twice gives the same answer',
    signShopee({ partnerId: '1', partnerKey: 'k', path: same.path,
      timestamp: same.ts, accessToken: 't', shopId: '2' }) === a);
}

done('markets');
