// In-Stock Converter backend logic.
// preview  = read a product and show what would change (changes nothing)
// convert  = back the product up in sale.conversions, change it in Shopify, then read it back and check
// retry    = continue a conversion / undo that stopped half way
// undo     = put a converted product back to pre-order / backorder from the backup
//
// Call: handle(db, fn, args, { code, user, client, shopify }) - same interface as ../sale-manager/core.js,
// and the same staff password, lockout and Shopify app.

import { UserError, checkAccess, cleanText, recordFailure, requireShopify, requireUser, setting, shopifyMessage, wholeNumber } from '../sale-manager/core.js';
import { fingerprintSource, planConversion, stockSource, verifyConversion } from './rules.js';
import { instockShopify } from './shopify.js';

// A product being changed is held for this long (a crashed request frees it after that)
const CLAIM_MINUTES = 3;
const MAX_LINKS = 30;
// One search request reads candidates until it has this many products or has used this much time; the page asks on
const SEARCH_RESULTS = 50;
const SEARCH_MS = 8000;

export async function handle(db, fn, args, ctx) {
  const action = Object.prototype.hasOwnProperty.call(ACTIONS, fn) ? ACTIONS[fn] : null;
  if (!action) throw new UserError('Unknown action: ' + fn);
  const context = {
    code: String(ctx.code || ''), user: cleanText(ctx.user, 40), client: cleanText(ctx.client, 64), shopify: ctx.shopify || null, locationId: String(ctx.locationId || '').trim(), renfrewId: String(ctx.renfrewId || '').trim()
  };
  try {
    await db.transaction(async (tx) => {
      // Unlike the Sale Manager, every change here needs only the staff password, so it must exist
      if (!(await setting(tx, 'pw_access'))) throw new UserError('This tool needs a staff password. Please set one in Sale Manager > Settings first.', 'NO_PASSWORD');
      await checkAccess(tx, context);
    });
    return await action(db, args && typeof args === 'object' ? args : {}, context);
  } catch (error) {
    if (error && error.authKey) await recordFailure(db, context.client, error.authKey);
    if (error && error.name === 'ShopifyError') throw new UserError(error.message);
    throw error;
  }
}

function shopifyOf(ctx) {
  return instockShopify(requireShopify(ctx), ctx.locationId, ctx.renfrewId);
}

function productGid(value) {
  const id = String(value || '').replace(/^gid:\/\/shopify\/Product\//, '');
  if (!/^\d{1,20}$/.test(id)) throw new UserError('Product is missing.');
  return 'gid://shopify/Product/' + id;
}

async function sha256(text) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function readProduct(api, id) {
  const [product, publications] = await Promise.all([api.getProduct(id), api.publications()]);
  if (!product) throw new UserError('This product is not in Shopify anymore.');
  return { product, publications };
}

// Product links -> identifiers; null when the text is not links
export function parseLinks(text) {
  const parts = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.some((p) => /^https?:\/\//i.test(p))) return null;
  return parts.map((part) => {
    let path;
    try { path = decodeURIComponent(new URL(part).pathname); } catch { return { part }; }
    const admin = /^\/(?:store\/[^/]+|admin)\/products\/(\d+)/.exec(path);
    if (admin) return { part, identifier: { id: 'gid://shopify/Product/' + admin[1] } };
    const shop = /\/products\/([^/]+)/.exec(path);
    return shop ? { part, identifier: { handle: shop[1] } } : { part };
  });
}

// Candidates in Shopify; kindOf() then decides. With words: every product that contains them all (title, vendor, …,
// SKU or barcode). Without: products with a pre-order tag / backorder title, with more than one variant (Payment Option),
// or with no stock (pre-orders and backorders are 0 or below; their theme template cannot be searched)
export function searchQuery(text) {
  const words = (String(text || '').match(/[\p{L}\p{N}]+/gu) || []).filter((w) => !/^(and|or|not)$/i.test(w)).slice(0, 8);
  return ['status:active,draft', ...(words.length
    ? words.map((w) => `(${w}* OR sku:${w}* OR barcode:${w}*)`)
    : ['(tag:"Pre-Order" OR title:backorder* OR has_only_default_variant:false OR inventory_total:<=0)'])].join(' AND ');
}

// ---------- the work in Shopify ----------
// Every step looks at the product as it is now and skips what is already done, so it can run again after a failure

async function setChannels(api, productId, publish, unpublish, notes) {
  for (const [method, list, verb] of [['publish', publish, 'publish on'], ['unpublish', unpublish, 'remove from']]) {
    if (!list.length) continue;
    try {
      await api[method](productId, list.map((p) => p.id));
    } catch (error) {
      if (error.name !== 'ShopifyError') throw error;
      // One channel can refuse a product: do the others anyway
      for (const p of list) {
        try { await api[method](productId, [p.id]); } catch (e) { notes.push(`Could not ${verb} ${p.name}: ${shopifyMessage(e)}`); }
      }
    }
  }
}

async function applyConversion(api, product, plan) {
  const notes = [];
  const present = new Set(product.variants.map((v) => v.id));
  if (plan.variants.some((v) => !present.has(v.id))) throw new UserError('The "Pay in full" variant is no longer in Shopify. Please check the product.');
  await api.updateVariants(product.id, plan.variants.map((v) => ({
    id: v.id, price: v.price, compareAtPrice: null, inventoryPolicy: 'DENY', inventoryItem: { requiresShipping: true }
  })));
  const drop = plan.deleteVariants.filter((v) => present.has(v.id)).map((v) => v.id);
  if (drop.length) await api.deleteVariants(product.id, drop);
  if (plan.option && product.options.some((o) => o.id === plan.option.id)) await api.deleteOption(product.id, plan.option.id);
  const update = { id: product.id };
  if (plan.descriptionHtml != null) update.descriptionHtml = plan.descriptionHtml;
  if (plan.resetTemplate) update.templateSuffix = '';
  if (plan.newTitle) update.title = plan.newTitle;
  if (Object.keys(update).length > 1) await api.updateProduct(update);
  await setChannels(api, product.id, plan.publish, plan.unpublish, notes);
  if (plan.removeTags.length) await api.removeTags(product.id, plan.removeTags);
  // Last, so a conversion that stopped half way never leaves stock for sale
  const now = new Map(product.variants.map((v) => [v.id, v]));
  const stock = plan.variants.flatMap((v) => [
    ...(v.resetRenfrew && !(v.oldRenfrew === null && now.get(v.id).renfrewQuantity !== null) ? [['Renfrew', api.renfrew, v, v.tracked ? 0 : null, v.oldRenfrew]] : []),
    ...(v.stock != null ? [['Marine Drive', api.location, v, v.stock, v.oldStock]] : [])
  ]);
  for (const [name, locationId, v, quantity, before] of stock) {
    try { await api.setStock(locationId, v.inventoryItemId, quantity, before); } catch (e) { notes.push(`Could not set the stock at ${name}: ${shopifyMessage(e)}`); }
  }
  const after = await api.getProduct(product.id);
  if (!after) throw new UserError('This product is not in Shopify anymore.');
  return { notes: [...new Set([...notes, ...verifyConversion(after, plan)])], after };
}

const withoutTag = (title) => title.replace(/^\s*\[\s*(pre|back)[-\s]?order\s*\]\s*/i, '').trim();

async function applyUndo(api, product, before, plan, afterHtml) {
  const notes = [];
  const kept = plan.variants.filter((v) => product.variants.some((x) => x.id === v.id));
  if (kept.length !== plan.variants.length) throw new UserError('The kept variant is no longer in Shopify, so this cannot be undone automatically.');
  const option = plan.option;
  if (option) {
    const current = product.options.find((o) => o.name === option.name);
    const values = [...new Set(before.variants.map((v) => (v.selectedOptions.find((o) => o.name === option.name) || {}).value))];
    const deleted = before.variants.filter((v) => plan.deleteVariants.some((d) => d.id === v.id));
    const deposit = new Set(deleted.map((v) => v.selectedOptions.find((o) => o.name === option.name).value));
    // The first value goes to the variant that was kept
    values.sort((a, b) => deposit.has(a) - deposit.has(b));
    if (!current) await api.createOption(product.id, { name: option.name, position: option.position, values: values.map((name) => ({ name })) });
    const key = (v) => JSON.stringify(v.selectedOptions.map((o) => [o.name, o.value]).sort());
    const have = new Set((await api.getProduct(product.id)).variants.map(key));
    const missing = deleted.filter((v) => !have.has(key(v)));
    if (missing.length) {
      await api.createVariants(product.id, missing.map((v) => ({
        optionValues: v.selectedOptions.map((o) => ({ optionName: o.name, name: o.value })),
        price: v.price, compareAtPrice: v.compareAtPrice, inventoryPolicy: v.inventoryPolicy, taxable: v.taxable,
        ...(v.barcode ? { barcode: v.barcode } : {}),
        inventoryItem: { requiresShipping: v.requiresShipping, tracked: v.tracked, ...(v.sku ? { sku: v.sku } : {}) }
      })));
    }
    if (deleted.length) notes.push(`Stock of the deposit variant was ${deleted.reduce((n, v) => n + (Number(v.inventoryQuantity) || 0), 0)} before. Please enter it in Shopify.`);
  }
  for (const v of kept.filter((x) => x.stock != null)) {
    notes.push(`Stock at Marine Drive${v.label ? ` (${v.label})` : ''} was set to ${v.stock} by the conversion (${v.oldStock == null ? 'not stocked' : v.oldStock} before). It was not changed back.`);
  }
  for (const v of kept.filter((x) => x.resetRenfrew)) {
    if (v.oldRenfrew == null) { notes.push('Vancouver (Renfrew) stays ticked as a location.'); continue; }
    notes.push(`Stock at Renfrew${v.label ? ` (${v.label})` : ''} was set to 0 by the conversion (${v.oldRenfrew} before). It was not changed back.`);
  }
  await api.updateVariants(product.id, kept.map((v) => ({
    id: v.id, price: v.oldPrice, compareAtPrice: v.oldCompareAtPrice, inventoryPolicy: v.oldInventoryPolicy, inventoryItem: { requiresShipping: v.oldRequiresShipping }
  })));
  if (plan.removeTags.length) await api.addTags(product.id, plan.removeTags);
  const update = { id: product.id };
  if (plan.resetTemplate) update.templateSuffix = plan.oldTemplate;
  if (product.title !== before.title && product.title === withoutTag(before.title)) update.title = before.title;
  if (plan.descriptionHtml != null && product.descriptionHtml !== before.descriptionHtml) {
    if (afterHtml == null || product.descriptionHtml === afterHtml) update.descriptionHtml = before.descriptionHtml;
    else notes.push('The description was edited after the conversion, so it was left as it is.');
  }
  if (Object.keys(update).length > 1) await api.updateProduct(update);
  await setChannels(api, product.id, plan.unpublish, plan.publish, notes);
  return { notes };
}

// ---------- records ----------

const COLUMNS = `id, product_id, title, status, before, plan, notes, error, by_name, created_at, finished_at, undone_by, undone_at,
  attempt_at > now() - make_interval(mins => ${CLAIM_MINUTES}) as busy`;

function recordOut(r) {
  return {
    id: Number(r.id), productId: r.product_id, title: r.title, status: r.status, notes: r.notes || [], error: r.error || '', busy: !!r.busy,
    kind: r.plan.kind || 'preorder', inventory: r.plan.inventory, prices: r.plan.variants.map((v) => ({ label: v.label, from: v.oldPrice, to: v.price })),
    stock: r.plan.variants.filter((v) => v.stock != null).map((v) => ({ label: v.label, from: v.oldStock, to: v.stock })),
    renfrew: r.plan.variants.filter((v) => v.resetRenfrew).map((v) => ({ label: v.label, from: v.oldRenfrew, to: 0 })),
    by: r.by_name || '', at: r.created_at, finishedAt: r.finished_at, undoneBy: r.undone_by || '', undoneAt: r.undone_at
  };
}

async function loadRecord(tx, id, lock) {
  const rows = await tx.query(`select ${COLUMNS}, after_html from sale.conversions where id = $1${lock ? ' for update' : ''}`, [id]);
  if (!rows.length) throw new UserError('Record not found.');
  return rows[0];
}

// Holds the record, runs the Shopify work, saves the outcome
async function run(db, api, id, direction) {
  const record = await db.transaction((tx) => loadRecord(tx, id));
  let failure = null;
  let result = null;
  try {
    const product = await api.getProduct(record.product_id);
    if (!product) throw new UserError('This product is not in Shopify anymore.');
    result = direction === 'undo'
      ? await applyUndo(api, product, record.before, record.plan, record.after_html)
      : await applyConversion(api, product, record.plan);
  } catch (error) {
    failure = shopifyMessage(error);
  }
  const ok = !failure;
  const status = direction === 'undo' ? (ok ? 'UNDONE' : 'UNDO_ERROR') : (ok ? 'DONE' : 'ERROR');
  return db.transaction(async (tx) => {
    await tx.query(
      `update sale.conversions set status = $2, error = $3, notes = $4::text::jsonb, attempt_at = null, finished_at = now(),
         after_html = coalesce($5, after_html) where id = $1`,
      [id, status, failure, JSON.stringify(ok ? result.notes : []), ok && result.after ? result.after.descriptionHtml : null]);
    return recordOut(await loadRecord(tx, id));
  });
}

const ACTIONS = {
  async ping(db, args, ctx) {
    const s = ctx.shopify;
    return { ok: true, shopify: s ? { connected: !s.configError, store: s.store, error: s.configError || '' } : { connected: false, store: '', error: '' } };
  },

  // Reads the sales channels and one product. Changes nothing.
  async shopifyTest(db, args, ctx) {
    const api = shopifyOf(ctx);
    const [publications, scopes] = await Promise.all([
      api.publications(),
      ctx.shopify.graphql('query InstockScopes { currentAppInstallation { accessScopes { handle } } }')
    ]);
    const have = scopes.currentAppInstallation.accessScopes.map((s) => s.handle);
    const missing = ['write_products', 'write_publications', 'write_inventory'].filter((s) => !have.includes(s));
    if (missing.length) throw new UserError(`The Shopify app is missing these access scopes: ${missing.join(', ')}.`);
    if (!api.hasLocation) throw new UserError('The secret SHOPIFY_FROM_LOCATION_ID (Marine Drive location ID) is missing in Supabase.');
    if (!api.hasRenfrew) throw new UserError('The secret SHOPIFY_TO_LOCATION_ID (Renfrew location ID) is missing in Supabase.');
    return { channels: publications.map((p) => p.name) };
  },

  async search(db, { text, after, kind }, ctx) {
    const api = shopifyOf(ctx);
    const links = parseLinks(text);
    if (!links) {
      const query = searchQuery(text);
      const until = Date.now() + SEARCH_MS;
      const out = { products: [], next: after ? String(after) : '', checked: 0 };
      do {
        const page = await api.search(query, out.next);
        out.products.push(...page.products.filter((p) => p.kind && (!kind || p.kind === kind)));
        out.checked += page.products.length;
        out.next = page.next;
      } while (out.next && out.products.length < SEARCH_RESULTS && Date.now() < until);
      return out;
    }
    if (links.length > MAX_LINKS) throw new UserError(`At most ${MAX_LINKS} links at a time.`);
    const found = await Promise.all(links.map(async (l) => ({ ...l, product: l.identifier ? await api.find(l.identifier) : null })));
    const byId = new Map(found.filter((f) => f.product).map((f) => [f.product.id, f.product]));
    return { products: [...byId.values()], next: '', notFound: found.filter((f) => !f.product).map((f) => f.part) };
  },

  async preview(db, { productId }, ctx) {
    const api = shopifyOf(ctx);
    const { product, publications } = await readProduct(api, productGid(productId));
    const { descriptionHtml, ...plan } = planConversion(product, publications);
    return { id: product.id, title: product.title, status: product.status, fingerprint: await sha256(fingerprintSource(product, publications)), stockFingerprint: await sha256(stockSource(product)), hasLocation: api.hasLocation, plan };
  },

  async convert(db, { productId, fingerprint, stockFingerprint, prices, stock }, ctx) {
    const user = requireUser(ctx);
    const api = shopifyOf(ctx);
    const { product, publications } = await readProduct(api, productGid(productId));
    if (await sha256(fingerprintSource(product, publications)) !== fingerprint) {
      throw new UserError('This product was changed in Shopify after the preview. Please review it again.', 'CHANGED');
    }
    const plan = planConversion(product, publications, prices && typeof prices === 'object' ? prices : {}, stock && typeof stock === 'object' ? stock : {});
    if (plan.blockers.length) throw new UserError(plan.blockers.join(' '));
    if (plan.variants.some((v) => v.stock != null)) {
      if (!api.hasLocation) throw new UserError('The Marine Drive location is not set up, so the stock cannot be set. Leave it blank.');
      if (await sha256(stockSource(product)) !== stockFingerprint) throw new UserError('The stock changed after the preview (maybe a new order). Please review it again.', 'CHANGED');
    }
    const id = await db.transaction(async (tx) => {
      const rows = await tx.query(
        `insert into sale.conversions (product_id, title, status, before, plan, by_name, attempt_at)
         values ($1, $2, 'RUNNING', $3::text::jsonb, $4::text::jsonb, $5, now())
         on conflict (product_id) where status in ('RUNNING', 'ERROR', 'UNDOING', 'UNDO_ERROR') do nothing returning id`,
        [product.id, product.title, JSON.stringify(product), JSON.stringify(plan), user]);
      if (!rows.length) throw new UserError('An earlier conversion of this product is not finished. Please open History and press Retry or Undo.');
      return Number(rows[0].id);
    });
    return run(db, api, id, 'convert');
  },

  async retry(db, { id }, ctx) {
    requireUser(ctx);
    const api = shopifyOf(ctx);
    const rid = wholeNumber(id, 'Record');
    const direction = await db.transaction(async (tx) => {
      const r = await loadRecord(tx, rid, true);
      if (r.busy) throw new UserError('This product is being changed right now. Please wait a moment.');
      if (!['RUNNING', 'ERROR', 'UNDOING', 'UNDO_ERROR'].includes(r.status)) throw new UserError('This record is already finished.');
      const undo = r.status.startsWith('UNDO');
      await tx.query('update sale.conversions set status = $2, attempt_at = now() where id = $1', [rid, undo ? 'UNDOING' : 'RUNNING']);
      return undo ? 'undo' : 'convert';
    });
    return run(db, api, rid, direction);
  },

  async undo(db, { id }, ctx) {
    const user = requireUser(ctx);
    const api = shopifyOf(ctx);
    const rid = wholeNumber(id, 'Record');
    await db.transaction(async (tx) => {
      const r = await loadRecord(tx, rid, true);
      if (r.busy) throw new UserError('This product is being changed right now. Please wait a moment.');
      if (r.status === 'UNDONE') throw new UserError('This conversion was already undone.');
      const newer = await tx.query("select 1 from sale.conversions where product_id = $1 and id > $2 and status <> 'UNDONE'", [r.product_id, rid]);
      if (newer.length) throw new UserError('This product was converted again later. Please undo the newest record.');
      await tx.query("update sale.conversions set status = 'UNDOING', attempt_at = now(), undone_by = $2, undone_at = now() where id = $1", [rid, user]);
    });
    return run(db, api, rid, 'undo');
  },

  async history(db, { before }) {
    return db.transaction(async (tx) => {
      const rows = await tx.query(`select ${COLUMNS} from sale.conversions where $1::bigint = 0 or id < $1::bigint order by id desc limit 51`, [Number(before) || 0]);
      return { records: rows.slice(0, 50).map(recordOut), more: rows.length > 50 };
    });
  }
};
