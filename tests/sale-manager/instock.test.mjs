// In-Stock Converter: description rules, and conversion / undo end to end (real Postgres, in-memory Shopify)
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { cleanDescription } from '../../supabase/functions/instock/rules.js';
import { handle, parseLinks, searchQuery } from '../../supabase/functions/instock/core.js';
import { CHANNELS, SAMPLE, backorder, fakeClient, preorder } from './instock-fake.mjs';

const BLACK = '<p>Command the VIIth Legion on your display shelf.<br><br><span>1/18 Scale Action Figure</span><br><br><br></p>';
const P1 = 'gid://shopify/Product/1';

test('敘述：刪除紅字和分隔線，黑字原封不動', () => {
  const r = cleanDescription(SAMPLE);
  assert.equal(r.status, 'removed');
  assert.equal(r.html, BLACK);
  assert.equal(r.regularPrice, '89.99');
  assert.equal(r.removed.length, 6);
  assert.deepEqual(r.left, []);
});

test('敘述：另一種結尾、各種紅色寫法、包在 div 裡、同一段用 br 分隔', () => {
  const before = 'Expected Release Date: Q1 2027<br>Regular Price: $1,089.99<br>*Shipping costs will be invoiced before shipment.';
  for (const open of ['<p style="color:#ff0000">', '<p style="color: rgb(255, 0, 0);">', '<p><span style="background-color: #fff; color: #FF2A00;">', '<p><font color="red">', '<p>']) {
    const r = cleanDescription(`${open}${before}</p><p>&nbsp;</p>${BLACK}`);
    assert.deepEqual([r.status, r.html, r.regularPrice], ['removed', BLACK, '1089.99'], open);
  }
  const wrapped = cleanDescription(`<div class="d">${SAMPLE}</div>`);
  assert.equal(wrapped.html, `<div class="d">${BLACK}</div>`);
  const inline = cleanDescription(`<p><span style="color:red">${before}</span><br><br>Black text</p>`);
  assert.equal(inline.html, '<p>Black text</p>');
});

test('敘述：不確定時不刪', () => {
  // black text or a picture in the middle, no ending line, black text in the same element
  const [first, ...rest] = SAMPLE.split('\n');
  assert.equal(cleanDescription([first, '<p>Black product info</p>', ...rest].join('\n')).status, 'unsure');
  assert.equal(cleanDescription([first, '<p><img src="a.jpg"></p>', ...rest].join('\n')).status, 'unsure');
  assert.equal(cleanDescription(SAMPLE.replace('Shipping costs will be invoiced', 'Something else')).status, 'unsure');
  assert.equal(cleanDescription(`<p>Expected Release Date: Q1<br>Great figure<br>* Shipping costs will be invoiced before shipment.</p>`).status, 'unsure');
  assert.equal(cleanDescription(BLACK).status, 'none');
  assert.equal(cleanDescription(null).status, 'none');
  // red text further down is reported, not deleted
  const r = cleanDescription(SAMPLE + '<p style="color:red">Limited!</p>');
  assert.deepEqual([r.status, r.left], ['removed', ['Limited!']]);
});

test('搜尋與商品網址', () => {
  assert.match(searchQuery(''), /^status:active,draft AND \(tag:"Pre-Order" OR .*has_only_default_variant:false OR inventory_total:<=0\)$/);
  assert.equal(searchQuery('joy OR "x'), 'status:active,draft AND (joy* OR sku:joy* OR barcode:joy*) AND (x* OR sku:x* OR barcode:x*)');
  assert.equal(parseLinks('gundam'), null);
  assert.deepEqual(parseLinks('https://admin.shopify.com/store/hb/products/12?x=1\nhttps://hobby-bee.com/collections/a/products/fig-1 https://x.com/').map((l) => l.identifier),
    [{ id: 'gid://shopify/Product/12' }, { handle: 'fig-1' }, undefined]);
});

async function world(list = [preorder(1)], { password = true } = {}) {
  const pg = new PGlite({ extensions: { pgcrypto } });
  await pg.exec('create schema extensions; create extension pgcrypto with schema extensions;');
  for (const f of ['20261023000001_sale_manager.sql', '20261223000001_instock.sql']) await pg.exec(readFileSync(new URL('../../supabase/migrations/' + f, import.meta.url), 'utf8'));
  if (password) await pg.exec("insert into sale.settings (key, value) values ('pw_access', extensions.crypt('staff-pw', extensions.gen_salt('bf', 4)))");
  const db = { transaction: (fn) => pg.transaction((tx) => fn({ query: async (text, params) => (await tx.query(text, params || [])).rows })) };
  const shopify = fakeClient(list);
  const call = (fn, args, extra) => handle(db, fn, args || {}, { code: 'staff-pw', user: 'Amy', client: '1.2.3.4', shopify, locationId: '555', renfrewId: '666', ...extra });
  const convert = async (prices, id = P1, stock) => {
    const { fingerprint, stockFingerprint } = await call('preview', { productId: id });
    return call('convert', { productId: id, fingerprint, stockFingerprint, prices, stock });
  };
  return { pg, shopify, call, convert, product: shopify.products[P1] };
}

test('轉現貨：全部項目，再還原', async () => {
  const { shopify, call, convert } = await world();
  const original = structuredClone(shopify.products[P1]);
  const preview = await call('preview', { productId: P1 });
  assert.deepEqual([preview.plan.blockers, preview.plan.warnings], [[], []]);
  assert.deepEqual(preview.plan.inventory, { full: -5, deposit: -2, total: -7 });
  assert.ok(!shopify.calls.some(([name]) => !['InstockProduct', 'InstockPublications'].includes(name)));   // read only

  const r = await convert();
  assert.deepEqual([r.status, r.notes, r.inventory.total], ['DONE', [], -7]);
  const p = shopify.products[P1];
  assert.deepEqual([...p.published].sort(), [CHANNELS[0].id, CHANNELS[1].id, CHANNELS[3].id]);
  assert.equal(p.templateSuffix, null);
  assert.deepEqual(p.tags, ['Warhammer']);
  assert.equal(p.descriptionHtml, BLACK);
  assert.deepEqual(p.options.map((o) => o.name), ['Title']);
  assert.equal(p.variants.length, 1);
  const v = p.variants[0];
  assert.deepEqual([v.id, v.sku, v.price, v.compareAtPrice, v.inventoryPolicy, v.inventoryItem.requiresShipping, v.inventoryQuantity],
    [original.variants[0].id, 'JT1', '89.99', null, 'DENY', true, -5]);

  const u = await call('undo', { id: r.id });
  assert.equal(u.status, 'UNDONE');
  assert.match(u.notes.join(), /deposit variant was -2/);
  const back = shopify.products[P1];
  assert.deepEqual([back.title, back.descriptionHtml, back.templateSuffix, [...back.tags].sort(), [...back.published].sort()],
    [original.title, original.descriptionHtml, 'pre-order', [...original.tags].sort(), original.published]);
  const shape = (x) => x.variants.map((y) => [y.selectedOptions, y.sku, y.barcode, y.price, y.compareAtPrice, y.inventoryPolicy, y.inventoryItem.requiresShipping, y.inventoryItem.tracked]);
  assert.deepEqual(shape(back), shape(original));
  await assert.rejects(call('undo', { id: r.id }), /already undone/);
  assert.equal((await convert()).status, 'DONE');                      // can be converted again
  assert.equal((await call('history')).records.length, 2);
});

test('價格：預設 Regular Price、不一致要提醒、可以手動輸入', async () => {
  const mismatch = preorder(1);
  mismatch.variants[0].compareAtPrice = '95.99';
  const none = preorder(2);
  none.variants[0].compareAtPrice = null;
  const { call, convert, shopify } = await world([mismatch, none]);
  const a = await call('preview', { productId: P1 });
  assert.equal(a.plan.variants[0].price, '89.99');
  assert.match(a.plan.warnings.join(), /89\.99.*95\.99/);
  const b = await call('preview', { productId: '2' });
  assert.equal(b.plan.variants[0].price, '89.99');
  assert.equal(b.plan.warnings.length, 0);
  const id = mismatch.variants[0].id;
  await assert.rejects(convert({ [id]: 'abc' }), /valid price/);
  await convert({ [id]: '92.5' });
  assert.equal(shopify.products[P1].variants[0].price, '92.50');
});

test('Marine Drive 庫存：填了才改、變動要重新確認、失敗只提醒', async () => {
  const { call, convert, shopify } = await world([preorder(1), preorder(2), preorder(3)]);
  const v = (n) => shopify.products['gid://shopify/Product/' + n].variants[0];
  const qty = (n) => v(n).inventoryItem.inventoryLevel.quantities[0].quantity;
  await assert.rejects(convert({}, P1, { [v(1).id]: '1.5' }), /whole number/);
  const r = await convert({}, P1, { [v(1).id]: '3' });
  assert.deepEqual([r.status, r.notes, r.stock, qty(1)], ['DONE', [], [{ label: '', from: -5, to: 3 }], 3]);
  assert.equal(shopify.calls.findLast(([name]) => !['InstockProduct', 'InstockPublications'].includes(name))[0], 'InstockSetQuantity');   // the last change
  assert.match((await call('undo', { id: r.id })).notes.join(), /set to 3 .*-5 before/);
  assert.equal(qty(1), 3);

  // a new order after the preview
  const { fingerprint, stockFingerprint } = await call('preview', { productId: '2' });
  v(2).inventoryQuantity = -6;
  await assert.rejects(call('convert', { productId: '2', fingerprint, stockFingerprint, stock: { [v(2).id]: '0' } }), /stock changed/);
  shopify.fail.InstockSetQuantity = 'Shopify: no access';
  const failed = await convert({}, '2', { [v(2).id]: '0' });
  assert.equal(failed.status, 'DONE');
  assert.match(failed.notes.join(), /Could not set the stock.*not 0/);
  assert.equal(qty(2), -5);

  // not stocked at the location yet; 0 is a number, not blank
  v(3).inventoryItem.inventoryLevel = null;
  assert.deepEqual((await convert({}, '3', { [v(3).id]: '0' })).notes, []);
  assert.equal(qty(3), 0);
});

test('Renfrew 負數歸 0（沒填 Marine Drive 也會），正數不動', async () => {
  const at = (p, md, renfrew) => { const v = p.variants[0]; v.inventoryQuantity = md + renfrew; v.inventoryItem.inventoryLevel = { quantities: [{ quantity: md }] }; v.inventoryItem.renfrew = { quantities: [{ quantity: renfrew }] }; return p; };
  const { convert, call, shopify } = await world([at(preorder(1), 0, -1), at(preorder(2), -2, -1), at(preorder(3), 0, 4)]);
  const v = (n) => shopify.products['gid://shopify/Product/' + n].variants[0];
  const renfrew = (n) => v(n).inventoryItem.renfrew.quantities[0].quantity;
  const r = await convert({}, P1, { [v(1).id]: '2' });
  assert.deepEqual([r.notes, r.renfrew, renfrew(1), v(1).inventoryQuantity], [[], [{ label: '', from: -1, to: 0 }], 0, 2]);
  assert.match((await call('undo', { id: r.id })).notes.join(), /Renfrew was set to 0 .*-1 before/);
  assert.deepEqual([(await convert({}, '2')).notes, renfrew(2), v(2).inventoryQuantity], [[], 0, -2]);
  assert.deepEqual([(await convert({}, '3')).renfrew, renfrew(3)], [[], 4]);
});

test('Backorder：改 template、標題、銷售管道，敘述和價格不動；再還原', async () => {
  const { convert, call, shopify } = await world([backorder(1), backorder(2, { title: 'Figure 2', descriptionHtml: SAMPLE })]);
  const original = structuredClone(shopify.products[P1]);
  const { plan } = await call('preview', { productId: P1 });
  assert.deepEqual([plan.kind, plan.newTitle, plan.blockers, plan.warnings], ['backorder', 'Figure 1', [], []]);
  const r = await convert({}, P1, { [original.variants[0].id]: '4' });
  assert.deepEqual([r.status, r.notes, r.kind, r.inventory.total], ['DONE', [], 'backorder', -5]);
  const p = shopify.products[P1];
  assert.deepEqual([p.title, p.templateSuffix, p.descriptionHtml, p.tags], ['Figure 1', null, original.descriptionHtml, original.tags]);
  assert.ok(!p.published.includes(CHANNELS[2].id) && p.published.length === 3);
  const v = p.variants[0];
  assert.deepEqual([v.price, v.inventoryPolicy, v.inventoryItem.requiresShipping, v.inventoryItem.inventoryLevel.quantities[0].quantity], ['79.99', 'DENY', true, 4]);
  assert.match((await call('preview', { productId: P1 })).plan.blockers.join(), /does not look like/);
  assert.equal((await call('undo', { id: r.id })).status, 'UNDONE');
  assert.deepEqual([p.title, p.templateSuffix], [original.title, 'backorder']);
  // found by its template only; red text is reported, never deleted
  const two = await call('preview', { productId: '2' });
  assert.deepEqual([two.plan.kind, two.plan.newTitle, two.plan.warnings.length], ['backorder', null, 1]);
  await convert({}, '2');
  assert.equal(shopify.products['gid://shopify/Product/2'].descriptionHtml, SAMPLE);
});

test('搜尋：沒有 tag 和 [Pre-Order] 的預購也找得到，現貨不列', async () => {
  const plain = { title: 'Figure', tags: [], templateSuffix: null, descriptionHtml: '<p>x</p>' };
  const single = (n, extra) => Object.assign(backorder(n), plain, extra);
  const { call, convert, shopify } = await world([
    single(1), single(2),                                   // in stock: not listed
    preorder(3, plain),                                     // only the Payment Option is left
    single(4, { templateSuffix: 'pre-order' }), single(5, { descriptionHtml: SAMPLE }), single(6, { title: '[Pre-Order] Figure' }),
    single(7, { templateSuffix: 'backorder' }), backorder(8)
  ]);
  const ids = async (args) => (await call('search', args)).products.map((p) => Number(p.id.split('/').pop()));
  assert.deepEqual(await ids({ text: '' }), [3, 4, 5, 6, 7, 8]);
  assert.deepEqual(await ids({ text: 'fig', kind: 'preorder' }), [3, 4, 5, 6]);
  assert.deepEqual(await ids({ text: '', kind: 'backorder' }), [7, 8]);
  // the store's automation does not run without the tag, so the title is changed here
  const r = await convert({}, '6');
  assert.deepEqual([r.status, r.notes, shopify.products['gid://shopify/Product/6'].title], ['DONE', [], 'Figure']);
  assert.deepEqual((await convert({}, '3')).notes, []);
  assert.deepEqual(await ids({ text: '', kind: 'preorder' }), [4, 5]);
});

test('沒勾 Renfrew 時勾選（庫存 0）；重試時不重複勾；沒設定 Renfrew 時不動', async () => {
  const { convert, call, shopify } = await world();
  const item = shopify.products[P1].variants[0].inventoryItem;
  shopify.fail.InstockActivate = 'Shopify: boom';
  const r = await convert();
  assert.match(r.notes.join(), /Could not set the stock at Renfrew.*still not ticked/);
  assert.match((await call('undo', { id: r.id })).notes.join(), /stays ticked/);
  assert.deepEqual((await convert()).notes, []);
  assert.deepEqual(item.renfrew, { quantities: [{ quantity: 0 }] });
  assert.equal(shopify.calls.filter(([name]) => name === 'InstockActivate').length, 2);
  assert.ok(shopify.calls.filter(([name]) => name === 'InstockActivate').every(([, v]) => v.location === 'gid://shopify/Location/666'));

  const none = await world();
  const { fingerprint } = await none.call('preview', { productId: P1 }, { renfrewId: '' });
  assert.deepEqual((await none.call('convert', { productId: P1, fingerprint }, { renfrewId: '' })).notes, []);
  assert.ok(!none.shopify.calls.some(([name]) => name === 'InstockActivate'));
});

test('還有其他選項（尺寸）時保留；款式不對應時不能轉', async () => {
  const p = preorder(1);
  p.options.unshift({ id: 'gid://shopify/ProductOption/77', name: 'Size', position: 1, values: ['S', 'L'] });
  p.options[1].position = 2;
  p.variants = ['S', 'L'].flatMap((size, i) => p.variants.map((v) => ({ ...structuredClone(v), id: v.id + i, selectedOptions: [{ name: 'Size', value: size }, ...v.selectedOptions] })));
  const { convert, call, shopify } = await world([p]);
  const r = await convert();
  assert.deepEqual([r.status, r.inventory], ['DONE', { full: -10, deposit: -4, total: -14 }]);
  assert.deepEqual(shopify.products[P1].variants.map((v) => [v.selectedOptions[0].value, v.selectedOptions.length, v.price]), [['S', 1, '89.99'], ['L', 1, '89.99']]);
  assert.equal((await call('undo', { id: r.id })).status, 'UNDONE');
  assert.equal(shopify.products[P1].variants.length, 4);
  shopify.products[P1].variants.splice(0, 1);
  assert.match((await call('preview', { productId: P1 })).plan.blockers.join(), /no matching/);
});

test('中途失敗：可以 Retry 或 Undo，未完成前不能重新轉換', async () => {
  for (const step of ['InstockVariantsDelete', 'InstockOptionDelete', 'InstockProductUpdate']) {
    const { shopify, call, convert } = await world();
    shopify.fail[step] = 'Shopify: boom';
    const r = await convert();
    assert.deepEqual([r.status, r.error], ['ERROR', 'Shopify: boom'], step);
    await assert.rejects(convert(), /not finished/);
    assert.equal((await call('retry', { id: r.id })).status, 'DONE');
    assert.equal(shopify.products[P1].descriptionHtml, BLACK);
  }
  const { shopify, call, convert } = await world();
  shopify.fail.InstockOptionDelete = 'Shopify: boom';
  const r = await convert();
  shopify.fail.InstockVariantsCreate = 'Shopify: boom';
  assert.equal((await call('undo', { id: r.id })).status, 'UNDO_ERROR');
  assert.equal((await call('retry', { id: r.id })).status, 'UNDONE');
  assert.equal(shopify.products[P1].variants.length, 2);
});

test('單一銷售管道失敗不影響其他管道，並留下提醒', async () => {
  const { shopify, convert } = await world();
  const real = shopify.graphql;
  shopify.graphql = (q, v) => {
    if (q.includes('publishablePublish(') && v.input.some((i) => i.publicationId === CHANNELS[3].id)) throw Object.assign(new Error('refused'), { name: 'ShopifyError' });
    return real(q, v);
  };
  const r = await convert();
  assert.equal(r.status, 'DONE');
  assert.match(r.notes.join(), /Could not publish on Google/);
  assert.ok(shopify.products[P1].published.includes(CHANNELS[1].id));
});

test('預覽後商品被改過要重新確認；新訂單造成的庫存變動不影響', async () => {
  const { shopify, call } = await world();
  const { fingerprint } = await call('preview', { productId: P1 });
  shopify.products[P1].tags.push('new');
  await assert.rejects(call('convert', { productId: P1, fingerprint }), /changed in Shopify/);
  shopify.products[P1].tags.pop();
  shopify.products[P1].variants[0].inventoryQuantity = -6;
  assert.equal((await call('convert', { productId: P1, fingerprint })).inventory.total, -8);
});

test('還原時不覆蓋轉換後手動改過的敘述；現貨商品不能轉', async () => {
  const { shopify, call, convert } = await world();
  const r = await convert();
  assert.match((await call('preview', { productId: P1 })).plan.blockers.join(), /does not look like a pre-order/);
  shopify.products[P1].descriptionHtml = '<p>Edited</p>';
  assert.match((await call('undo', { id: r.id })).notes.join(), /edited after/);
  assert.equal(shopify.products[P1].descriptionHtml, '<p>Edited</p>');
});

test('密碼：沒設定員工密碼不能用；輸錯不能用', async () => {
  const open = await world(undefined, { password: false });
  await assert.rejects(open.call('ping'), /needs a staff password/);
  const { call, pg } = await world();
  await assert.rejects(call('ping', {}, { code: 'nope' }), /Incorrect/);
  assert.equal((await pg.query('select count(*)::int as n from sale.auth_failures')).rows[0].n, 1);
  await assert.rejects(call('convert', { productId: P1 }, { user: '' }), /name/);
  await assert.rejects(call('constructor'), /Unknown action/);
  assert.deepEqual((await call('shopifyTest')).channels, CHANNELS.map((c) => c.name));
  assert.equal((await call('search', { text: 'https://hobby-bee.com/products/figure-1 https://hobby-bee.com/products/zzz' })).notFound.length, 1);
});
