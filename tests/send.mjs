// Getting an approved thing out, with no n8n anywhere.
//
// Driven end to end: a real approval is approved through the real route, and
// the mock platform records what actually arrived. That is deliberate —
// calling the sender functions directly would skip `dispatchApproval()`,
// which is where the "a workflow wins where one is configured" decision
// lives, and skip the recording functions, which are the only way a copy's
// state is ever set.
//
// The assertions people get wrong, and which are therefore the point here:
//
//   * all three marketplaces answer **200 with the refusal in the body**, so
//     a refusal must be recorded as unsent, not as sent;
//   * **hide and delist are different calls**, and each must not reach for
//     the other — the difference is whether a seller's listing still exists;
//   * a rollback puts each row back where it **was**, not where a default
//     would guess.
import { check, section, done, signIn, sql, num, bizId, resetData,
         makeAccount } from './lib.mjs';
import { start, stop, reset, calls, called, neverCalled, behaviour,
         SIGNING } from './mocks.mjs';

await start();
resetData();
const elec = bizId('BIZ_ELEC');
const owner = await signIn('rhea@elecfix.ph');

// Shops whose keys the mock will actually verify, so a signature that is
// wrong fails here the way it would on the real platform.
const shopee = await makeAccount('BIZ_ELEC', 'shopee', 'Shopee Shop', {
  partner_id: '2000000', partner_key: SIGNING.SHOPEE_KEY,
  shop_id: '55512345', access_token: 'sp-token',
});
const lazada = await makeAccount('BIZ_ELEC', 'lazada', 'Lazada Shop', {
  app_key: '123456', app_secret: SIGNING.LAZADA_SECRET,
  access_token: 'laz-token', host: process.env.MOCKS,
}, { region: 'ph' });
const page = await makeAccount('BIZ_ELEC', 'facebook', 'Elecfix Page', {
  page_id: 'page_123', page_access_token: 'fb-token',
});

const newProduct = async (sku) => {
  const r = await owner.post('/api/products', {
    business_id: elec, sku, name: `Breaker ${sku}`, price: 1200, stock: 10,
    // A marketplace fetches the picture over HTTP while it builds the
    // listing, so a product with none is refused before any call is made.
    images: ['http://localhost:5173/uploads/test/breaker.jpg'],
    platform_meta: {
      shopee: { category_id: '100', weight: 1, logistics: [{ logistic_id: 1 }] },
      lazada: { category_id: '200', weight: 1, brand: 'Generic' },
    },
  });
  return r.body?.product?.id ?? r.body?.id;
};
const approvalFor = (type) => sql(`SELECT id FROM approvals
  WHERE payload_json->>'type' = '${type}' AND status='PENDING'
  ORDER BY created_at DESC LIMIT 1`);
const listingState = (productId, accountId) => sql(`SELECT state
  FROM product_listings WHERE product_id='${productId}' AND account_id='${accountId}'`);

section('A listing goes out, signed, and the shop\u2019s own id comes back');
{
  reset();
  const product = await newProduct('SKU-A');
  const pub = await owner.post(`/api/products/${product}/publish`,
    { account_ids: [shopee] });
  check('publishing files an approval rather than calling the shop',
    pub.status < 300 && calls.length === 0,
    `${pub.status}, ${calls.length} platform calls so far`);
  check('…and the copy reads as sending', listingState(product, shopee) === 'PUBLISH_PENDING',
    listingState(product, shopee));

  const approved = await owner.post(`/api/approvals/${approvalFor('product_publish')}/approve`);
  check('approving sends it', approved.status === 200, String(approved.status));
  check('…Shopee was called', called('/api/v2/').length > 0,
    calls.map((c) => c.path).join(', '));
  check('…with a signature the platform accepted',
    called('/api/v2/').every((c) => c.signatureOk === true),
    JSON.stringify(called('/api/v2/').map((c) => c.signatureOk)));
  check('…and the listing is recorded LISTED', listingState(product, shopee) === 'LISTED',
    listingState(product, shopee));
  check('…with the id the shop gave back, which is what makes the next send an edit',
    sql(`SELECT external_id FROM product_listings
          WHERE product_id='${product}' AND account_id='${shopee}'`) === '777');
}

section('A refusal arrives as HTTP 200, and must not read as sent');
{
  reset();
  behaviour.shopeeError = 'error_param';
  const product = await newProduct('SKU-B');
  await owner.post(`/api/products/${product}/publish`, { account_ids: [shopee] });
  await owner.post(`/api/approvals/${approvalFor('product_publish')}/approve`);
  check('Shopee answered 200 with an error in the body',
    called('/api/v2/').length > 0);
  check('…and the copy is FAILED, not LISTED',
    listingState(product, shopee) === 'FAILED', listingState(product, shopee));
  check('…with a reason a person can act on',
    /error_param|refused/i.test(sql(`SELECT coalesce(last_error,'')
      FROM product_listings WHERE product_id='${product}'
        AND account_id='${shopee}'`)),
    sql(`SELECT coalesce(last_error,'') FROM product_listings
          WHERE product_id='${product}' AND account_id='${shopee}'`));
  check('…and it carries no external_id, or the next publish would make a second copy',
    sql(`SELECT external_id IS NULL FROM product_listings
          WHERE product_id='${product}' AND account_id='${shopee}'`) === 't');
  behaviour.shopeeError = null;
}

section('Hiding hides; it does not reach for the deleting call');
{
  reset();
  const product = await newProduct('SKU-C');
  await owner.post(`/api/products/${product}/publish`, { account_ids: [shopee] });
  await owner.post(`/api/approvals/${approvalFor('product_publish')}/approve`);
  check('it is listed first', listingState(product, shopee) === 'LISTED');

  reset();
  const hide = await owner.post(`/api/products/${product}/hide`,
    { account_ids: [shopee] });
  check('hiding files an approval', hide.status < 300,
    `${hide.status} ${hide.body?.error ?? ''}`);
  await owner.post(`/api/approvals/${approvalFor('product_hide')}/approve`);

  check('Shopee\u2019s unlist_item was called', called('unlist_item').length === 1,
    calls.map((c) => c.path).join(', '));
  check('…and delete_item was NOT — a hidden listing still exists',
    neverCalled('delete_item'));
  check('…the copy is HIDDEN, a state of its own',
    listingState(product, shopee) === 'HIDDEN', listingState(product, shopee));
  check('…and it keeps its external_id, so it can come back in one call',
    sql(`SELECT external_id IS NOT NULL FROM product_listings
          WHERE product_id='${product}' AND account_id='${shopee}'`) === 't');

  // A hidden copy still blocks deleting the product.
  const del = await owner.del(`/api/products/${product}`);
  check('deleting the product files a delist rather than dropping the row, '
      + 'because a hidden listing still exists out there',
    del.status < 300 && del.body?.deleted !== true,
    `${del.status} deleted=${del.body?.deleted}`);
  check('…and the product is still in the catalogue meanwhile',
    num(`SELECT count(*) FROM products WHERE id='${product}'`) === 1);
  // Tidy up: turn that delist down so the next section starts clean.
  const pending = approvalFor('product_delist');
  if (pending) await owner.post(`/api/approvals/${pending}/reject`,
    { feedback: 'not now', remember: false });
}

section('Delisting deletes; it does not reach for the hiding call');
{
  reset();
  const product = await newProduct('SKU-D');
  await owner.post(`/api/products/${product}/publish`, { account_ids: [shopee] });
  await owner.post(`/api/approvals/${approvalFor('product_publish')}/approve`);

  reset();
  // Deleting a product that is listed somewhere is what files a delist.
  const delist = await owner.del(`/api/products/${product}`);
  check('deleting a listed product files a delist approval',
    delist.status < 300 && delist.body?.deleted !== true,
    `${delist.status} deleted=${delist.body?.deleted}`);
  await owner.post(`/api/approvals/${approvalFor('product_delist')}/approve`);

  check('Shopee\u2019s delete_item was called', called('delete_item').length === 1,
    calls.map((c) => c.path).join(', '));
  check('…and unlist_item was NOT — this one really removes the listing',
    neverCalled('unlist_item'));
  check('…and the copy is no longer listed',
    ['NOT_LISTED', 'DELISTED', ''].includes(listingState(product, shopee)),
    listingState(product, shopee) || '(row gone)');
}

section('A delist takes hidden copies down too');
{
  reset();
  const product = await newProduct('SKU-E');
  await owner.post(`/api/products/${product}/publish`, { account_ids: [shopee] });
  await owner.post(`/api/approvals/${approvalFor('product_publish')}/approve`);
  await owner.post(`/api/products/${product}/hide`, { account_ids: [shopee] });
  await owner.post(`/api/approvals/${approvalFor('product_hide')}/approve`);
  check('it is hidden', listingState(product, shopee) === 'HIDDEN');

  reset();
  await owner.del(`/api/products/${product}`);
  const a = approvalFor('product_delist');
  check('a hidden copy can still be delisted', a !== '', a ? 'filed' : 'nothing filed');
  if (a) {
    await owner.post(`/api/approvals/${a}/approve`);
    check('…and the deleting call was made for it', called('delete_item').length === 1,
      calls.map((c) => c.path).join(', '));
  }
}

section('A rollback puts the row back where it WAS, not where a default guesses');
{
  reset();
  const product = await newProduct('SKU-F');
  await owner.post(`/api/products/${product}/publish`, { account_ids: [shopee] });
  await owner.post(`/api/approvals/${approvalFor('product_publish')}/approve`);
  await owner.post(`/api/products/${product}/hide`, { account_ids: [shopee] });
  await owner.post(`/api/approvals/${approvalFor('product_hide')}/approve`);
  check('hidden to begin with', listingState(product, shopee) === 'HIDDEN');

  // Turning down a *show* must leave it hidden — the shared rollback would
  // send it to LISTED and claim it is on sale when the shop has it hidden.
  reset();
  await owner.post(`/api/products/${product}/show`, { account_ids: [shopee] });
  const showApproval = approvalFor('product_hide');
  check('showing it files an approval', showApproval !== '');
  await owner.post(`/api/approvals/${showApproval}/reject`,
    { feedback: 'not yet', remember: false });
  check('a rejected SHOW leaves it hidden, not visible',
    listingState(product, shopee) === 'HIDDEN', listingState(product, shopee));
  check('…and nothing was sent to the shop', calls.length === 0,
    calls.map((c) => c.path).join(', '));

  // Turning down a *delist* must also leave it hidden.
  reset();
  await owner.del(`/api/products/${product}`);
  await owner.post(`/api/approvals/${approvalFor('product_delist')}/reject`,
    { feedback: 'changed my mind', remember: false });
  check('a rejected DELIST leaves it hidden too',
    listingState(product, shopee) === 'HIDDEN', listingState(product, shopee));
}

section('A post: the words sent are the ones on the approval');
{
  reset();
  const made = await owner.post('/api/posts', {
    business_id: elec, title: 'Breaker promo',
    body: 'Original caption', account_ids: [page],
  });
  const post = made.body?.post?.id ?? made.body?.id;
  check('a post is created', Boolean(post), `${made.status} ${made.body?.error ?? ''}`);
  check('…saved as a draft, reaching nobody', calls.length === 0);

  await owner.post(`/api/posts/${post}/publish`, { account_ids: [page] });
  await owner.post(`/api/approvals/${approvalFor('post_publish')}/approve`);
  check('Facebook was called', calls.length > 0, calls.map((c) => c.path).join(', '));
  const sent = calls.find((c) => c.body || c.raw);
  check('…with the caption', JSON.stringify(sent?.body ?? sent?.raw ?? '')
    .includes('Original caption'), JSON.stringify(sent?.body ?? '').slice(0, 90));
  check('…and the copy is PUBLISHED',
    sql(`SELECT state FROM social_post_targets WHERE post_id='${post}'`) === 'PUBLISHED',
    sql(`SELECT state FROM social_post_targets WHERE post_id='${post}'`));

  // An edit files the NEW words on the approval and leaves the row alone
  // until the platform has taken them.
  reset();
  await owner.patch(`/api/posts/${post}`, { body: 'Edited caption' });
  const editApproval = approvalFor('post_update');
  check('an edit to a live post files an approval', editApproval !== '');
  check('…and the row still holds the old words until it lands',
    sql(`SELECT body FROM social_posts WHERE id='${post}'`) === 'Original caption',
    sql(`SELECT body FROM social_posts WHERE id='${post}'`));
  await owner.post(`/api/approvals/${editApproval}/approve`);
  const editCall = calls.find((c) => c.body || c.raw);
  check('…the new words are what went out, not the row\u2019s',
    JSON.stringify(editCall?.body ?? editCall?.raw ?? '').includes('Edited caption'),
    JSON.stringify(editCall?.body ?? '').slice(0, 90));
  check('…and it edited the existing post rather than making a second one',
    calls.some((c) => c.path.includes('page_123')),
    calls.map((c) => c.path).join(', '));
}

section('A rejected send never looks sent');
{
  reset();
  const made = await owner.post('/api/posts', {
    business_id: elec, title: 'Never sent promo',
    body: 'Never sent', account_ids: [page],
  });
  const post = made.body?.post?.id ?? made.body?.id;
  check('a post is created', Boolean(post), `${made.status} ${made.body?.error ?? ''}`);
  await owner.post(`/api/posts/${post}/publish`, { account_ids: [page] });
  check('it reads as sending', sql(`SELECT state FROM social_post_targets
          WHERE post_id='${post}'`) === 'PUBLISH_PENDING');
  await owner.post(`/api/approvals/${approvalFor('post_publish')}/reject`,
    { feedback: 'no', remember: false });
  check('turning it down puts it back to not published',
    sql(`SELECT state FROM social_post_targets WHERE post_id='${post}'`) === 'NOT_PUBLISHED',
    sql(`SELECT state FROM social_post_targets WHERE post_id='${post}'`));
  check('…and nothing reached the platform', calls.length === 0);
}

section('Two approvals in flight on one product do not settle each other');
{
  reset();
  const product = await newProduct('SKU-G');
  await owner.post(`/api/products/${product}/publish`,
    { account_ids: [shopee, lazada] });
  await owner.post(`/api/approvals/${approvalFor('product_publish')}/approve`);
  check('both shops carry it',
    listingState(product, shopee) === 'LISTED'
      && listingState(product, lazada) === 'LISTED',
    `${listingState(product, shopee)} / ${listingState(product, lazada)}`);

  // Hide on one shop, edit on the other, both pending at once.
  reset();
  await owner.post(`/api/products/${product}/hide`, { account_ids: [shopee] });
  const hideApproval = approvalFor('product_hide');
  await owner.patch(`/api/products/${product}`, { price: 1300 });
  const editApproval = approvalFor('product_update');
  check('both are in flight at once', hideApproval !== '' && editApproval !== '',
    `hide=${Boolean(hideApproval)} edit=${Boolean(editApproval)}`);

  // Turning down the edit must not settle the hide's copy.
  await owner.post(`/api/approvals/${editApproval}/reject`,
    { feedback: 'no', remember: false });
  check('rejecting the edit leaves the hide\u2019s copy still pending, '
      + 'not sent back to LISTED',
    listingState(product, shopee) === 'UPDATE_PENDING',
    `shopee=${listingState(product, shopee)} lazada=${listingState(product, lazada)}`);

  await owner.post(`/api/approvals/${hideApproval}/approve`);
  check('…and the hide then still has work to do', called('unlist_item').length === 1,
    calls.map((c) => c.path).join(', '));
  check('…ending HIDDEN', listingState(product, shopee) === 'HIDDEN');
}

stop();
done('send');
