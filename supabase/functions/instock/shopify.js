// Shopify calls of the In-Stock Converter, on top of the Sale Manager's client (same app and token).
// Access scopes needed: read_products, write_products, read_inventory, read_publications, write_publications
import { ShopifyError } from '../sale-manager/shopify.js';

export const QUERIES = {
  search: `query InstockSearch($q: String!, $after: String) {
    products(first: 50, after: $after, query: $q, sortKey: UPDATED_AT, reverse: true) {
      nodes { id title vendor status tags totalInventory featuredMedia { preview { image { url(transform: { maxWidth: 96, maxHeight: 96 }) } } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,
  byIdentifier: `query InstockFind($identifier: ProductIdentifierInput!) {
    productByIdentifier(identifier: $identifier) {
      id title vendor status tags totalInventory featuredMedia { preview { image { url(transform: { maxWidth: 96, maxHeight: 96 }) } } }
    }
  }`,
  publications: `query InstockPublications { publications(first: 50, catalogType: APP) { nodes { id name } } }`,
  product: `query InstockProduct($id: ID!) {
    product(id: $id) {
      id title handle status tags templateSuffix descriptionHtml
      options { id name position values }
      variants(first: 100) {
        nodes {
          id title sku barcode price compareAtPrice inventoryPolicy inventoryQuantity taxable
          selectedOptions { name value }
          inventoryItem { requiresShipping tracked }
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

export function instockShopify(client) {
  async function mutate(query, variables) {
    const data = await client.graphql(query, variables);
    const errors = (Object.values(data)[0] || {}).userErrors || [];
    if (errors.length) throw new ShopifyError('Shopify: ' + errors.map((e) => e.message).join('; '));
  }
  const summary = (p) => ({
    id: p.id, title: p.title, vendor: p.vendor || '', status: p.status, tags: p.tags, totalInventory: p.totalInventory,
    image: (p.featuredMedia && p.featuredMedia.preview && p.featuredMedia.preview.image && p.featuredMedia.preview.image.url) || ''
  });
  return {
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
      const { product: p } = await client.graphql(QUERIES.product, { id });
      if (!p) return null;
      const { variants, resourcePublicationsV2: pubs, ...rest } = p;
      return {
        ...rest,
        variants: variants.nodes.map(({ inventoryItem, ...v }) => ({ ...v, requiresShipping: inventoryItem.requiresShipping, tracked: inventoryItem.tracked })),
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
    addTags: client.addTags,
    removeTags: client.removeTags
  };
}
