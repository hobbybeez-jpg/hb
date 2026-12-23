// In-Stock Converter rules: what has to change on a pre-order or backorder product. No network or database access here.

export const PREORDER_TAGS = ['pre-order', 'open'];      // removed when present (any upper/lower case)
export const EXCLUDED_CHANNEL = 'shop';                  // every sales channel is ticked except this one
const FULL = /\bpay\s+in\s+full\b/i;
const DEPOSIT = /\bdeposit\b/i;
const PREORDER_TEMPLATE = /pre[-_]?order|back[-_]?order/i;
const BACKORDER_TEMPLATE = /back[-_]?order/i;
const PREORDER_TITLE = /^\s*\[\s*pre[-\s]?order\s*\]\s*/i;
const BACKORDER_TITLE = /^\s*\[\s*back[-\s]?order\s*\]\s*/i;

// ---------- description ----------

const START = /^\W*(expected release date|regular price|pre-?order deadline)\s*:/i;
const END = /^\W*shipping costs? will be invoiced\b/i;
// The pre-order lines, for descriptions where they are not marked red
const KNOWN = [
  START, END,
  /^\W*post-deadline availability is not guaranteed\W*$/i,
  /^\W*customer cancellations will incur a fee\b/i,
  /^\W*in the rare event that an order cannot be fulfilled\b/i
];
const VOID = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'source', 'wbr', 'col', 'embed']);
const BLOCK = new Set(['p', 'div', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'tr', 'td', 'th', 'tbody', 'thead', 'section', 'article', 'blockquote', 'hr']);
const MEDIA = new Set(['img', 'iframe', 'video', 'object', 'embed', 'table', 'svg', 'script', 'style']);

function decode(s) {
  return s.replace(/&(nbsp|#160|#xa0);/gi, ' ').replace(/&#0*39;|&apos;|&rsquo;/gi, "'").replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&amp;/gi, '&').replace(/\u00a0/g, ' ');
}

function isRed(value) {
  const c = value.trim().toLowerCase().replace(/\s*!important$/, '');
  if (c === 'red') return true;
  let rgb = null;
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(c);
  if (m) rgb = (m[1].length === 3 ? [...m[1]].map((x) => x + x) : m[1].match(/../g)).map((x) => parseInt(x, 16));
  else if ((m = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/.exec(c))) rgb = m.slice(1, 4).map(Number);
  return !!rgb && rgb[0] >= 180 && rgb[1] <= 80 && rgb[2] <= 80;
}

// true / false when this tag sets a text color, null when it does not
function tagColor(attrs) {
  const style = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
  const css = style && /(?:^|;)\s*color\s*:\s*([^;]+)/i.exec(decode(style[1] || style[2] || ''));
  if (css) return isRed(css[1]);
  const font = /(?:^|\s)color\s*=\s*["']?([^"'\s>]+)/i.exec(attrs);
  return font ? isRed(font[1]) : null;
}

// Small tolerant HTML tree that remembers where each node is in the source, so the rest stays byte for byte the same
function parse(html) {
  const root = { tag: '#root', start: 0, end: html.length, red: false, children: [] };
  const stack = [root];
  const top = () => stack[stack.length - 1];
  const closeTo = (i, end) => { while (stack.length > i) stack.pop().end = end; };
  const re = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|[^<]+|</g;
  let m;
  while ((m = re.exec(html))) {
    const start = m.index;
    const end = re.lastIndex;
    const tag = m[2] && m[2].toLowerCase();
    if (!tag) {
      if (!m[0].startsWith('<!--')) top().children.push({ tag: '#text', start, end, red: top().red, text: decode(m[0]).replace(/\s+/g, ' '), children: [] });
      continue;
    }
    if (m[1]) {
      for (let i = stack.length - 1; i > 0; i--) if (stack[i].tag === tag) { closeTo(i + 1, start); stack.pop().end = end; break; }
      continue;
    }
    if (BLOCK.has(tag) && top().tag === 'p') closeTo(stack.length - 1, start);
    const color = tagColor(m[3]);
    const node = { tag, start, end, red: color === null ? top().red : color, children: [] };
    top().children.push(node);
    if (!VOID.has(tag) && !/\/\s*$/.test(m[3])) stack.push(node);
  }
  closeTo(1, html.length);
  return root;
}

// Lines of text as a reader sees them: [{ text, red }] without blank lines
function linesOf(nodes) {
  const lines = [];
  let cur = { text: '', red: true };
  const flush = () => { const text = cur.text.replace(/\s+/g, ' ').trim(); if (text) lines.push({ text, red: cur.red }); cur = { text: '', red: true }; };
  const walk = (n) => {
    if (n.tag === '#text') { cur.text += n.text; if (n.text.trim() && !n.red) cur.red = false; return; }
    if (n.tag === 'br' || BLOCK.has(n.tag)) flush();
    n.children.forEach(walk);
    if (BLOCK.has(n.tag)) flush();
  };
  nodes.forEach(walk);
  flush();
  return lines;
}

const hasMedia = (n) => MEDIA.has(n.tag) || n.children.some(hasMedia);
const isKnown = (text) => KNOWN.some((re) => re.test(text));
const isPreorderNode = (n) => !hasMedia(n) && linesOf([n]).every((l) => l.red || isKnown(l.text));
const isBlank = (n) => n.tag !== 'hr' && !hasMedia(n) && !linesOf([n]).length;

// The run of sibling nodes from "Expected Release Date" to "Shipping costs will be invoiced…", or null when unsure
function locate(nodes) {
  const has = (n, re) => linesOf([n]).some((l) => re.test(l.text));
  const a = nodes.findIndex((n) => has(n, START));
  if (a < 0) return null;
  const b = nodes.findIndex((n, i) => i >= a && has(n, END));
  if (b < 0) return null;
  if (nodes.slice(a, b + 1).every(isPreorderNode)) {
    // Also the divider line below it, and blank lines around that
    let last = b;
    let i = b + 1;
    let hr = false;
    while (i < nodes.length && (isBlank(nodes[i]) || (nodes[i].tag === 'hr' && !hr))) {
      if (nodes[i].tag === 'hr') hr = true;
      last = i++;
    }
    return { start: nodes[a].start, end: nodes[last].end };
  }
  return a === b ? locate(nodes[a].children) : null;
}

// status: 'removed' (html = what is left), 'none' (no pre-order text), 'unsure' (left as it is; needs a person)
export function cleanDescription(html) {
  const source = String(html || '');
  const nodes = parse(source).children;
  const all = linesOf(nodes);
  const priceLine = all.map((l) => /^\W*regular price\s*:\s*(?:CAD\s*)?\$?\s*([\d,]+(?:\.\d{1,2})?)/i.exec(l.text)).find(Boolean);
  const regularPrice = priceLine ? money(priceLine[1].replace(/,/g, '')) : null;
  const suspicious = (lines) => lines.filter((l) => l.red || isKnown(l.text)).map((l) => l.text);
  const region = locate(nodes);
  if (!region) {
    const left = suspicious(all);
    return { status: left.length ? 'unsure' : 'none', html: source, removed: [], left, keptStart: all.slice(0, 3).map((l) => l.text), regularPrice };
  }
  const rest = (source.slice(0, region.start) + source.slice(region.end)).trim();
  const kept = linesOf(parse(rest).children);
  return {
    status: 'removed', html: rest,
    removed: linesOf(parse(source.slice(region.start, region.end)).children).map((l) => l.text),
    left: suspicious(kept), keptStart: kept.slice(0, 3).map((l) => l.text), regularPrice
  };
}

// ---------- plan ----------

// '89.9' -> '89.90'; null when it is not a price above 0
export function money(value) {
  const s = String(value == null ? '' : value).trim();
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(s) || Number(s) <= 0) return null;
  return Number(s).toFixed(2);
}

const optionValue = (variant, name) => (variant.selectedOptions.find((o) => o.name === name) || {}).value || '';
const otherOptions = (variant, name) => JSON.stringify(variant.selectedOptions.filter((o) => o.name !== name).map((o) => [o.name, o.value]));

const paymentOption = (product) => product.options.find((o) => o.values.some((v) => FULL.test(v) || DEPOSIT.test(v))) || null;
const isPreorderTag = (t) => t.trim().toLowerCase() === 'pre-order';

// 'backorder', 'preorder' or '' (neither). The tag and the title alone are not enough: some pre-orders lost their
// Pre-Order tag, and with it [Pre-Order] in the title
export function kindOf(product) {
  const template = product.templateSuffix || '';
  if (BACKORDER_TITLE.test(product.title) || BACKORDER_TEMPLATE.test(template)) return 'backorder';
  if (product.tags.some(isPreorderTag) || PREORDER_TITLE.test(product.title) || PREORDER_TEMPLATE.test(template)
    || paymentOption(product) || /pre-?order\s+deadline\s*:/i.test(product.descriptionHtml || '')) return 'preorder';
  return '';
}

// product: from getProduct(). publications: [{ id, name }]. prices: { [variantId]: price typed by the user }
// stock: { [variantId]: available quantity typed by the user for the Marine Drive location } (blank = no change)
// `blockers` stop the conversion; `warnings` need a look first.
export function planConversion(product, publications, prices, stock) {
  const blockers = [];
  const warnings = [];
  const typed = prices || {};
  const typedStock = stock || {};
  // A backorder product keeps its description, and [Backorder] is taken off its title here
  // ([Pre-Order] is taken off by an automation in the store when the tag goes, so only without the tag it is done here)
  const backorder = kindOf(product) === 'backorder';
  let description = cleanDescription(product.descriptionHtml);
  if (backorder) {
    const found = [...description.removed, ...description.left];
    if (found.length) warnings.push('The description has red or pre-order text. The description of a backorder product is not changed; please check it in Shopify.');
    const kept = description.status === 'removed' ? description.removed.concat(description.keptStart).slice(0, 3) : description.keptStart;
    description = { ...description, status: 'skipped', removed: [], left: found, keptStart: kept, regularPrice: null };
  }
  const prefix = BACKORDER_TITLE.test(product.title) ? BACKORDER_TITLE : PREORDER_TITLE.test(product.title) && !product.tags.some(isPreorderTag) ? PREORDER_TITLE : null;
  const newTitle = prefix ? product.title.replace(prefix, '').trim() : null;
  if (newTitle === '') blockers.push('The product title has no name after the [ ] part. Please fix it in Shopify.');

  // Payment Option: keep "Pay in full", delete the deposit
  const option = paymentOption(product);
  let keep = product.variants;
  let drop = [];
  if (option) {
    const value = (v) => optionValue(v, option.name);
    keep = product.variants.filter((v) => FULL.test(value(v)));
    drop = product.variants.filter((v) => !FULL.test(value(v)) && DEPOSIT.test(value(v)));
    const unknown = product.variants.filter((v) => !keep.includes(v) && !drop.includes(v));
    const keys = keep.map((v) => otherOptions(v, option.name));
    if (unknown.length) blockers.push(`"${option.name}" has a value that is neither "Pay in full" nor a deposit: ${unknown.map(value).join(', ')}.`);
    else if (!keep.length) blockers.push(`"${option.name}" has no "Pay in full" variant to keep.`);
    else if (new Set(keys).size !== keys.length) blockers.push(`More than one "Pay in full" variant for the same product. Please fix the variants in Shopify first.`);
    else if (drop.some((v) => !keys.includes(otherOptions(v, option.name)))) blockers.push('A deposit variant has no matching "Pay in full" variant. Please fix the variants in Shopify first.');
  }
  if (product.moreVariants) blockers.push('This product has more than 100 variants. Please convert it in Shopify.');

  const label = (v) => v.selectedOptions.filter((o) => (!option || o.name !== option.name) && o.value !== 'Default Title').map((o) => o.value).join(' / ');
  const variants = keep.map((v) => {
    const now = money(v.price);
    const compare = money(v.compareAtPrice);
    const regular = keep.length === 1 ? description.regularPrice : null;
    let suggested = now;
    const original = compare && Number(compare) > Number(now || 0) ? compare : null;
    if (regular) {
      suggested = regular;
      if (original && original !== regular) warnings.push(`The description says Regular Price $${regular} but the compare-at price is $${original}. Please check the price.`);
      else if (Number(regular) < Number(now)) warnings.push(`Regular Price in the description ($${regular}) is lower than the current price ($${now}). Please check the price.`);
    } else if (original) {
      suggested = original;
      if (backorder) warnings.push(`Compare-at price $${original} is used as the new price. Please check the price.`);
    } else if (option) {
      warnings.push(`${label(v) ? label(v) + ': ' : ''}original price not found (no compare-at price). Please check the price.`);
    }
    const has = Object.prototype.hasOwnProperty.call(typed, v.id);
    const price = has ? money(typed[v.id]) : suggested;
    if (!price) blockers.push(`Please enter a valid price${label(v) ? ' for ' + label(v) : ''}.`);
    const entry = String(typedStock[v.id] == null ? '' : typedStock[v.id]).trim();
    const quantity = /^-?\d{1,5}$/.test(entry) ? Number(entry) : null;
    if (entry && quantity === null) blockers.push(`Please enter a whole number for the stock${label(v) ? ' of ' + label(v) : ''}.`);
    else if (entry && !v.tracked) blockers.push('Shopify does not track the stock of this product, so it cannot be set. Leave the stock blank.');
    return { inventoryItemId: v.inventoryItemId, stock: quantity, oldStock: v.locationQuantity,
      // Renfrew: a number below 0 (orders counted there) goes to 0, and the location is ticked when it is not
      oldRenfrew: v.renfrewQuantity, resetRenfrew: v.renfrewQuantity === null || (v.tracked && v.renfrewQuantity < 0), tracked: v.tracked, otherStock: (Number(v.inventoryQuantity) || 0) - (v.locationQuantity || 0) - (v.renfrewQuantity || 0),
      id: v.id, label: label(v), sku: v.sku || '', barcode: v.barcode || '', price, oldPrice: v.price, oldCompareAtPrice: v.compareAtPrice, oldInventoryPolicy: v.inventoryPolicy, oldRequiresShipping: v.requiresShipping };
  });

  // Pre-ordered units: both variants together, normally 0 or negative
  const sum = (list) => list.reduce((n, v) => n + (Number(v.inventoryQuantity) || 0), 0);
  const inventory = { full: sum(keep), deposit: sum(drop), total: sum(keep) + sum(drop) };
  if (product.variants.some((v) => Number(v.inventoryQuantity) > 0)) warnings.push('A variant has stock above 0, so the number of ordered units may not be right.');

  if (description.status === 'unsure') warnings.push('The pre-order text in the description was not recognized for sure, so the description will NOT be changed. Please edit it in Shopify.');
  else if (description.status === 'removed' && description.left.length) warnings.push('Some red or pre-order text will still be in the description. Please check it.');

  const removeTags = product.tags.filter((t) => PREORDER_TAGS.includes(t.trim().toLowerCase()));
  const suffix = product.templateSuffix || '';
  const resetTemplate = PREORDER_TEMPLATE.test(suffix);
  if (suffix && !resetTemplate) warnings.push(`Theme template is "${suffix}", not pre-order or backorder. It will not be changed.`);

  const isShop = (p) => p.name.trim().toLowerCase() === EXCLUDED_CHANNEL;
  const on = new Set(product.publishedOn);
  const publish = publications.filter((p) => !isShop(p) && !on.has(p.id));
  const unpublish = publications.filter((p) => isShop(p) && (on.has(p.id) || product.scheduledOn.includes(p.id)));
  if (!publications.some(isShop)) warnings.push('No sales channel named "Shop" was found, so every channel will be ticked.');
  if (product.status !== 'ACTIVE') warnings.push(`Product status is ${product.status.toLowerCase()}. It will not be changed, and customers cannot see the product until it is active.`);

  if (!backorder && !option && !newTitle && !removeTags.length && !resetTemplate && description.status === 'none') blockers.push('This does not look like a pre-order or backorder product (no payment option, tag, template, [Backorder] title or pre-order text).');

  return {
    blockers, warnings, variants, inventory,
    option: option ? { id: option.id, name: option.name, position: option.position, values: option.values } : null,
    deleteVariants: drop.map((v) => ({ id: v.id, title: v.title })),
    description: { status: description.status, removed: description.removed, left: description.left, keptStart: description.keptStart },
    descriptionHtml: description.status === 'removed' ? description.html : null,
    kind: backorder ? 'backorder' : 'preorder', oldTitle: product.title, newTitle,
    resetTemplate, oldTemplate: suffix, removeTags,
    channels: publications.map((p) => ({ name: p.name, before: on.has(p.id), after: !isShop(p) })),
    publish, unpublish
  };
}

// Identifies the product as shown in the preview. Stock is left out (orders keep coming in), and so is the title
// (an automation in the store changes it).
export function fingerprintSource(product, publications) {
  return JSON.stringify([
    product.id, product.status, product.templateSuffix || '', [...product.tags].sort(), product.descriptionHtml,
    product.options.map((o) => [o.id, o.name, o.values]),
    product.variants.map((v) => [v.id, v.title, v.price, v.compareAtPrice, v.inventoryPolicy, v.requiresShipping]),
    [...product.publishedOn].sort(), publications.map((p) => [p.id, p.name]).sort()
  ]);
}

// Stock as shown in the preview: checked only when the user typed a new quantity
export function stockSource(product) {
  return JSON.stringify(product.variants.map((v) => [v.id, v.inventoryQuantity, v.locationQuantity, v.renfrewQuantity]));
}

// What did not end up as planned, read back from Shopify after the conversion
export function verifyConversion(product, plan) {
  const notes = [];
  for (const want of plan.variants) {
    const v = product.variants.find((x) => x.id === want.id);
    const name = want.label ? want.label + ': ' : '';
    if (!v) { notes.push(`${name}the kept variant is no longer there.`); continue; }
    if (money(v.price) !== want.price) notes.push(`${name}price is $${v.price}, not $${want.price}.`);
    if (v.compareAtPrice != null && Number(v.compareAtPrice) > 0) notes.push(`${name}compare-at price is still set.`);
    if (v.inventoryPolicy !== 'DENY') notes.push(`${name}"Sell when out of stock" is still on.`);
    if (want.stock != null && v.locationQuantity !== want.stock) notes.push(`${name}stock at Marine Drive is ${v.locationQuantity == null ? 'not set' : v.locationQuantity}, not ${want.stock}. Please check it in Shopify.`);
    if (want.resetRenfrew && want.oldRenfrew === null && v.renfrewQuantity == null) notes.push(`${name}Vancouver (Renfrew) is still not ticked as a location.`);
    else if (want.resetRenfrew && want.oldRenfrew !== null && v.renfrewQuantity !== 0) notes.push(`${name}stock at Renfrew is ${v.renfrewQuantity == null ? 'not set' : v.renfrewQuantity}, not 0. Please check it in Shopify.`);
    if (!v.requiresShipping) notes.push(`${name}shipping is still off.`);
  }
  if (plan.option && product.options.some((o) => o.id === plan.option.id)) notes.push(`"${plan.option.name}" is still there.`);
  if (plan.newTitle && product.title !== plan.newTitle) notes.push(`The title is still "${product.title}".`);
  if (plan.resetTemplate && product.templateSuffix) notes.push(`Theme template is still "${product.templateSuffix}".`);
  const tags = product.tags.filter((t) => PREORDER_TAGS.includes(t.trim().toLowerCase()));
  if (tags.length) notes.push(`Tag still there: ${tags.join(', ')}.`);
  for (const p of plan.publish) if (!product.publishedOn.includes(p.id)) notes.push(`Not published on ${p.name}.`);
  for (const p of plan.unpublish) if (product.publishedOn.includes(p.id)) notes.push(`Still published on ${p.name}.`);
  if (plan.description.status === 'unsure') notes.push('The description was not changed. Please remove the pre-order text in Shopify.');
  return notes;
}
