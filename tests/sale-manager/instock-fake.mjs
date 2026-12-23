// In-memory Shopify that answers the In-Stock Converter's GraphQL calls (by operation name)
export const SAMPLE = `<p style="color: red;">Expected Release Date: Q3 2027 (subject to change without notice)</p>
<p style="color: red;">Regular Price: $89.99</p>
<p style="color: red;">Pre-Order Deadline: 2027-01-01</p>
<p style="color: red;">* Post-deadline availability is not guaranteed.<br>* Customer cancellations will incur a fee of 20% of the item's price. In the rare event that an order cannot be fulfilled due to insufficient stock, a full refund will be issued.<br>* Shipping costs will be invoiced once the item is ready for shipment.</p>
<hr>
<p>Command the VIIth Legion on your display shelf.<br><br><span>1/18 Scale Action Figure</span><br><br><br></p>`;
const P = 'gid://shopify/Product/';
const V = 'gid://shopify/ProductVariant/';
export const CHANNELS = ['Online Store', 'Point of Sale', 'Shop', 'Google & YouTube'].map((name, i) => ({ id: 'gid://shopify/Publication/' + (i + 1), name }));

export function preorder(n, extra) {
  const variant = (k, value, price, compareAtPrice, qty) => ({
    id: V + n + k, title: value, sku: 'JT' + n, barcode: '69' + n, price, compareAtPrice, inventoryPolicy: 'CONTINUE', inventoryQuantity: qty, taxable: true,
    selectedOptions: [{ name: 'Payment Option', value }], inventoryItem: { id: 'gid://shopify/InventoryItem/' + n + k, requiresShipping: false, tracked: true, inventoryLevel: { quantities: [{ quantity: qty }] } }
  });
  return {
    id: P + n, title: `[Pre-Order] Figure ${n}`, handle: 'figure-' + n, vendor: 'Joy Toy', status: 'ACTIVE', tags: ['open', 'Pre-Order', 'Warhammer'],
    templateSuffix: 'pre-order', descriptionHtml: SAMPLE,
    options: [{ id: 'gid://shopify/ProductOption/' + n, name: 'Payment Option', position: 1, values: ['Pay in full (Early Bee Price)', 'Pay a 20% non-refundable deposit'] }],
    variants: [variant(1, 'Pay in full (Early Bee Price)', '80.99', '89.99', -5), variant(2, 'Pay a 20% non-refundable deposit', '18.00', null, -2)],
    published: [CHANNELS[0].id, CHANNELS[2].id], ...extra
  };
}

export function backorder(n, extra) {
  const p = preorder(n, {
    title: `[Backorder] Figure ${n}`, templateSuffix: 'backorder', tags: ['Warhammer', '1/18'], descriptionHtml: '<hr><p>The figure.</p>',
    options: [{ id: 'gid://shopify/ProductOption/' + n, name: 'Title', position: 1, values: ['Default Title'] }], ...extra
  });
  p.variants = [{ ...p.variants[0], title: 'Default Title', price: '79.99', compareAtPrice: null, selectedOptions: [{ name: 'Title', value: 'Default Title' }] }];
  return p;
}

export function fakeClient(list) {
  const products = Object.fromEntries(list.map((p) => [p.id, p]));
  const calls = [];
  const fail = {};              // { OperationName: message } fails once
  let nextId = 900;
  const summary = (p) => p && { ...p, totalInventory: p.variants.reduce((n, v) => n + v.inventoryQuantity, 0), featuredMedia: null };
  const ops = {
    InstockScopes: () => ({ currentAppInstallation: { accessScopes: [{ handle: 'write_products' }, { handle: 'write_publications' }, { handle: 'write_inventory' }] } }),
    InstockPublications: () => ({ publications: { nodes: CHANNELS } }),
    // Pages of 2 candidates; the filtering itself is Shopify's
    InstockSearch({ after }) {
      const all = Object.values(products).map(summary);
      const from = Number(after) || 0;
      return { products: { nodes: all.slice(from, from + 2), pageInfo: { hasNextPage: from + 2 < all.length, endCursor: String(from + 2) } } };
    },
    InstockFind: ({ identifier: i }) => ({ productByIdentifier: summary(products[i.id] || Object.values(products).find((p) => p.handle === i.handle)) || null }),
    InstockProduct({ id }) {
      const p = products[id];
      if (!p) return { product: null };
      const { published, variants, ...rest } = p;
      return { product: { ...rest, variants: { nodes: variants, pageInfo: { hasNextPage: false } }, resourcePublicationsV2: { nodes: published.map((x) => ({ isPublished: true, publication: { id: x } })) } } };
    },
    InstockVariants({ productId, variants }) {
      for (const { inventoryItem, ...u } of variants) {
        const v = products[productId].variants.find((x) => x.id === u.id);
        Object.assign(v, u); Object.assign(v.inventoryItem, inventoryItem);
      }
    },
    InstockSetQuantity({ input }) {
      const q = input.quantities[0];
      const v = Object.values(products).flatMap((p) => p.variants).find((x) => x.inventoryItem.id === q.inventoryItemId);
      const level = v.inventoryItem[q.locationId.endsWith('/666') ? 'renfrew' : 'inventoryLevel'].quantities[0];
      if (level.quantity !== q.changeFromQuantity) return 'stale quantity';
      v.inventoryQuantity += q.quantity - level.quantity;
      level.quantity = q.quantity;
    },
    InstockActivate({ item, location, available }) {
      const v = Object.values(products).flatMap((p) => p.variants).find((x) => x.inventoryItem.id === item);
      v.inventoryItem[location.endsWith('/666') ? 'renfrew' : 'inventoryLevel'] = { quantities: [{ quantity: available }] };
    },
    InstockVariantsDelete({ productId, ids }) { const p = products[productId]; p.variants = p.variants.filter((v) => !ids.includes(v.id)); },
    InstockOptionDelete({ productId, options }) {
      const p = products[productId];
      const o = p.options.find((x) => x.id === options[0]);
      p.variants.forEach((v) => { v.selectedOptions = v.selectedOptions.filter((s) => s.name !== o.name); });
      const keys = p.variants.map((v) => JSON.stringify(v.selectedOptions));
      if (new Set(keys).size !== keys.length) return 'would delete variants';
      p.options = p.options.filter((x) => x !== o);
      if (!p.options.length) {
        p.options = [{ id: 'gid://shopify/ProductOption/' + nextId++, name: 'Title', position: 1, values: ['Default Title'] }];
        p.variants.forEach((v) => { v.selectedOptions = [{ name: 'Title', value: 'Default Title' }]; });
      }
    },
    InstockOptionCreate({ productId, options: [o] }) {
      const p = products[productId];
      if (p.options[0].name === 'Title') { p.options = []; p.variants.forEach((v) => { v.selectedOptions = []; }); }
      p.options.splice(o.position - 1, 0, { id: 'gid://shopify/ProductOption/' + nextId++, name: o.name, position: o.position, values: o.values.map((v) => v.name) });
      p.variants.forEach((v) => v.selectedOptions.splice(o.position - 1, 0, { name: o.name, value: o.values[0].name }));
    },
    InstockVariantsCreate({ productId, variants }) {
      for (const { optionValues, inventoryItem: { sku, ...item }, ...v } of variants) {
        products[productId].variants.push({ id: V + nextId++, title: optionValues.map((o) => o.name).join(' / '), sku, inventoryQuantity: 0, ...v, selectedOptions: optionValues.map((o) => ({ name: o.optionName, value: o.name })), inventoryItem: { id: 'gid://shopify/InventoryItem/' + nextId++, ...item, inventoryLevel: null } });
      }
    },
    InstockProductUpdate({ product: { id, ...u } }) {
      if ('templateSuffix' in u) u.templateSuffix = u.templateSuffix || null;
      Object.assign(products[id], u);
    },
    InstockPublish({ id, input }) { const p = products[id]; p.published = [...new Set([...p.published, ...input.map((i) => i.publicationId)])]; },
    InstockUnpublish({ id, input }) { const p = products[id]; p.published = p.published.filter((x) => !input.some((i) => i.publicationId === x)); }
  };
  return {
    store: 'test.myshopify.com', configError: '', products, calls, fail,
    async graphql(query, variables) {
      const name = /(?:query|mutation)\s+(\w+)/.exec(query)[1];
      calls.push([name, structuredClone(variables)]);
      if (fail[name]) { const message = fail[name]; delete fail[name]; throw Object.assign(new Error(message), { name: 'ShopifyError' }); }
      const out = ops[name](variables);
      if (query.startsWith('query')) return structuredClone(out);
      return { payload: { userErrors: typeof out === 'string' ? [{ message: out }] : [] } };
    },
    async addTags(id, tags) { products[id].tags.push(...tags); },
    // The store's automation also drops [Pre-Order] from the title
    async removeTags(id, tags) { const p = products[id]; p.tags = p.tags.filter((t) => !tags.includes(t)); p.title = p.title.replace('[Pre-Order] ', ''); }
  };
}
