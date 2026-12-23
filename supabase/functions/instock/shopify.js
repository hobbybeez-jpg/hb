// Shopify calls of the In-Stock Converter, on top of the Sale Manager's client (same app and token).
// Access scopes needed: read_products, write_products, read_inventory, write_inventory, read_publications, write_publications
import { ShopifyError } from '../sale-manager/shopify.js';
import { kindOf } from './rules.js';

export const QUERIES = {
  search: `query InstockSearch($q: String!, $after: String) {
    products(first: 100, after: $after, query: $q, sortKey: UPDATED_AT, reverse: true) {
      nodes { id title vendor status tags templateSuffix descriptionHtml totalInventory options(first: 3) { name values } featuredMedia { preview { image { url(transform: { maxWidth: 96, maxHeight: 96 }) } } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,
  byIdentifier: `query InstockFind($identifier: ProductIdentifierInput!) {
    productByIdentifier(identifier: $identifier) {
      id title vendor status tags templateSuffix descriptionHtml totalInventory options(first: 3) { name values } featuredMedia { preview { image { url(transform: { maxWidth: 96, maxHeight: 96 }) } } }
    }
  }`,
  publications: `query InstockPublications { publications(first: 50, catalogType: APP) { nodes { id name } } }`,
  product: `query InstockProduct($id: ID!, $location: ID!, $withLocation: Boolean!, $renfrew: ID!, $withRenfrew: Boolean!) {
    product(id: $id) {
      id title handle status tags templateSuffix descriptionHtml
      options { id name position values }
      variants(first: 100) {
        nodes {
          id title sku barcode price compareAtPrice inventoryPolicy inventoryQuantity taxable
          selectedOptions { name value }
          inventoryItem { id requiresShipping tracked inventoryLevel(locationId: $location) @include(if: $withLocation) { quantities(names: ["available"]) { quantity } } renfrew: inventoryLevel(locationId: $renfrew) @include(if: $withRenfrew) { quantities(names: ["available"]) { quantity } } }
        }
        pageInfo { hasNextPage }
      }
      resourcePublicationsV2(first: 50, onlyPublished: false, catalogType: APP) { nodes { isPublished publication { id } } }
    }
  }`,
  updateVariants: `mutation InstockVariants($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) { userErrors { field message } }
  }`,
  createVariants: `mutation InstockVariantsCreate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkCreate(productId: $productId, variants: $variants) { userErrors { field message } }
  }`,
  deleteVariants: `mutation InstockVariantsDelete($productId: ID!, $ids: [ID!]!) {
    productVariantsBulkDelete(productId: $productId, variantsIds: $ids) { userErrors { field message } }
  }`,
  // NON_DESTRUCTIVE: Shopify refuses if any variant would be deleted with the option
  deleteOption: `mutation InstockOptionDelete($productId: ID!, $options: [ID!]!) {
    productOptionsDelete(productId: $productId, options: $options, strategy: NON_DESTRUCTIVE) { userErrors { field message } }
  }`,
  // LEAVE_AS_IS: existing variants get the first value, nothing else is created
  createOption: `mutation InstockOptionCreate($productId: ID!, $options: [OptionCreateInput!]!) {
    productOptionsCreate(productId: $productId, options: $options, variantStrategy: LEAVE_AS_IS) { userErrors { field message } }
  }`,
  updateProduct: `mutation InstockProductUpdate($product: ProductUpdateInput!) {
    productUpdate(product: $product) { userErrors { field message } }
  }`,
  publish: `mutation InstockPublish($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) { userErrors { field message } }
  }`,
  unpublish: `mutation InstockUnpublish($id: ID!, $input: [PublicationInput!]!) {
    publishableUnpublish(id: $id, input: $input) { userErrors { field message } }
  }`
};

// Shopify requires an idempotency key on these, so a retry after a lost response is not counted twice
const setQuantity = (key) => `mutation InstockSetQuantity($input: InventorySetQuantitiesInput!) {
  inventorySetQuantities(input: $input) @idempotent(key: "${key}") { userErrors { field message code } }
}`;
const activate = (key) => `mutation InstockActivate($item: ID!, $location: ID!, $available: Int) {
  inventoryActivate(inventoryItemId: $item, locationId: $location, available: $available) @idempotent(key: "${key}") { userErrors { field message } }
}`;
QUERIES.setQuantity = setQuantity('00000000-0000-0000-0000-000000000000');
QUERIES.activate = activate('00000000-0000-0000-0000-000000000000');

const locationGid = (id) => (/^\d+$/.test(id || '') ? 'gid://shopify/Location/' + id : /^gid:\/\/shopify\/Location\/\d+$/.test(id || '') ? id : '');
const NO_LOCATION = 'gid://shopify/Location/0';
const available = (level) => (level ? level.quantities[0].quantity : null);

// locationId: Marine Drive, renfrewId: Renfrew ('' = not set up)
export function instockShopify(client, locationId, renfrewId) {
  const location = locationGid(locationId);
  const renfrew = locationGid(renfrewId);
  async function mutate(query, variables) {
    const data = await client.graphql(query, variables);
    const errors = (Object.values(data)[0] || {}).userErrors || [];
    if (errors.length) throw new ShopifyError('Shopify: ' + errors.map((e) => e.message).join('; '));
  }
  const summary = (p) => ({
    kind: kindOf(p), id: p.id, title: p.title, vendor: p.vendor || '', status: p.status, tags: p.tags, totalInventory: p.totalInventory,
    image: (p.featuredMedia && p.featuredMedia.preview && p.featuredMedia.preview.image && p.featuredMedia.preview.image.url) || ''
  });
  return {
    hasLocation: !!location,
    hasRenfrew: !!renfrew,
    location,
    renfrew,
    async search(q, after) {
      const { products } = await client.graphql(QUERIES.search, { q, after: after || null });
      return { products: products.nodes.map(summary), next: products.pageInfo.hasNextPage ? products.pageInfo.endCursor : '' };
    },
    async find(identifier) {
      const { productByIdentifier: p } = await client.graphql(QUERIES.byIdentifier, { identifier });
      return p ? summary(p) : null;
    },
    async publications() {
      return (await client.graphql(QUERIES.publications)).publications.nodes;
    },
    async getProduct(id) {
      const { product: p } = await client.graphql(QUERIES.product, { id, location: location || NO_LOCATION, withLocation: !!location, renfrew: renfrew || NO_LOCATION, withRenfrew: !!renfrew });
      if (!p) return null;
      const { variants, resourcePublicationsV2: pubs, ...rest } = p;
      return {
        ...rest,
        variants: variants.nodes.map(({ inventoryItem, ...v }) => ({ 
          ...v, inventoryItemId: inventoryItem.id, requiresShipping: inventoryItem.requiresShipping, tracked: inventoryItem.tracked,
          // available at Marine Drive / Renfrew; null = location not ticked, undefined = not set up
          locationQuantity: available(inventoryItem.inventoryLevel), renfrewQuantity: renfrew ? available(inventoryItem.renfrew) : undefined
        })),
        moreVariants: variants.pageInfo.hasNextPage,
        publishedOn: pubs.nodes.filter((r) => r.isPublished).map((r) => r.publication.id),
        scheduledOn: pubs.nodes.filter((r) => !r.isPublished).map((r) => r.publication.id)
      };
    },
    updateVariants: (productId, variants) => mutate(QUERIES.updateVariants, { productId, variants }),
    createVariants: (productId, variants) => mutate(QUERIES.createVariants, { productId, variants }),
    deleteVariants: (productId, ids) => mutate(QUERIES.deleteVariants, { productId, ids }),
    deleteOption: (productId, optionId) => mutate(QUERIES.deleteOption, { productId, options: [optionId] }),
    createOption: (productId, option) => mutate(QUERIES.createOption, { productId, options: [option] }),
    updateProduct: (product) => mutate(QUERIES.updateProduct, { product }),
    publish: (id, publicationIds) => mutate(QUERIES.publish, { id, input: publicationIds.map((publicationId) => ({ publicationId })) }),
    unpublish: (id, publicationIds) => mutate(QUERIES.unpublish, { id, input: publicationIds.map((publicationId) => ({ publicationId })) }),
    // before: the quantity seen in the preview; Shopify refuses when it changed since. null = not stocked there yet
    setStock: (locationId, inventoryItemId, quantity, before) => (before === null
      ? mutate(activate(crypto.randomUUID()), { item: inventoryItemId, location: locationId, available: quantity })
      : mutate(setQuantity(crypto.randomUUID()), {
        input: { name: 'available', reason: 'correction', quantities: [{ inventoryItemId, locationId, quantity, changeFromQuantity: before }] }
      })),
    addTags: client.addTags,
    removeTags: client.removeTags
  };
}
