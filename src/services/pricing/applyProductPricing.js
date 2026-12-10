const { computeVariantKey } = require('../../utils/pricingVariantKey');
const { normalizeId } = require('./normalizePricingIds');
const { resolveOriginalPrice, variantOriginalUnit } = require('./resolveOriginalPrice');
const {
  resolveVariantUnitPrice,
  resolveSingleProductUnitPrice,
  getWholeProductOverridePrices,
} = require('./resolveUnitPrice');

/**
 * The crossed-out "From" price for listing cards: the product's normal (non-sale) price when it is
 * higher than what the customer pays. resolveOriginalPrice() returns the sale price (it is the
 * catalog unit price used at checkout), so cards on category/search pages showed the sale price
 * struck through next to itself. Trade/user prices keep showing the catalog price as "Was".
 */
function listingOriginalPrice(product, sellingPrice, catalogPrice, hasOverride) {
  const regular = Number(product.minPrice);
  if (!hasOverride && Number.isFinite(regular) && regular > Number(sellingPrice)) return regular;
  return catalogPrice;
}

/**
 * Apply listing-style pricing to a single product document (mutates variant salePrice strings).
 */
function applyPricingToProduct(product, ctx) {
  const pid = normalizeId(product._id);
  const { groupPrice: groupPriceWhole, userPrice: userPriceWhole } =
    getWholeProductOverridePrices(product, ctx);
  const variants = Array.isArray(product.variantValues) ? product.variantValues : [];

  if (variants.length > 0) {
    const nextVariants = variants.map((v, idx) => {
      const { unitPrice: resolved } = resolveVariantUnitPrice(product, v, idx, ctx);
      const out = { ...v };
      if (Number.isFinite(resolved) && resolved > 0) {
        out.salePrice = String(resolved);
      }
      return out;
    });

    const unitPrices = nextVariants.map(variantOriginalUnit).filter((n) => n > 0);
    const minResolved =
      unitPrices.length > 0 ? Math.min(...unitPrices) : resolveOriginalPrice(product);
    const originalPrice = resolveOriginalPrice(product);

    return {
      ...product,
      variantValues: nextVariants,
      price: minResolved,
      originalPrice: listingOriginalPrice(product, minResolved, originalPrice, groupPriceWhole != null || userPriceWhole != null),
      groupPrice: groupPriceWhole,
      userPrice: userPriceWhole,
      minSalePrice: Number(product.minSalePrice) > 0 ? product.minSalePrice : minResolved,
      minPrice: Number(product.minPrice) > 0 ? product.minPrice : originalPrice,
    };
  }

  const { unitPrice: resolvedPrice } = resolveSingleProductUnitPrice(product, ctx);
  const originalPrice = resolveOriginalPrice(product);

  return {
    ...product,
    price: resolvedPrice,
    originalPrice: listingOriginalPrice(product, resolvedPrice, originalPrice, groupPriceWhole != null || userPriceWhole != null),
    groupPrice: groupPriceWhole,
    userPrice: userPriceWhole,
    minSalePrice: Number(product.minSalePrice) > 0 ? product.minSalePrice : resolvedPrice,
    minPrice: Number(product.minPrice) > 0 ? product.minPrice : originalPrice,
  };
}

function applyPricingToProducts(products, ctx) {
  return (products || []).map((product) => applyPricingToProduct(product, ctx));
}

module.exports = {
  applyPricingToProduct,
  applyPricingToProducts,
};
