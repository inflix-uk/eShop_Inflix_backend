const { Parser } = require("json2csv");
const Products = require("../../models/product");
const ProductCategory = require("../../models/productCategories");
const ShippingSettings = require("../../models/shippingSettings");
const { buildMerchantFeedRows, buildCategoryGooglePathMap } = require("./buildMerchantFeedRows");

/** Google's column names → row keys. */
const MERCHANT_FEED_FIELDS = [
  { label: "id", value: "id" },
  { label: "title", value: "title" },
  { label: "description", value: "description" },
  { label: "availability", value: "availability" },
  { label: "link", value: "link" },
  { label: "image link", value: "image_link" },
  { label: "additional image link", value: "additional_image_link" },
  { label: "price", value: "price" },
  { label: "sale_price", value: "sale_price" },
  { label: "identifier exists", value: "identifier_exists" },
  { label: "gtin", value: "gtin" },
  { label: "mpn", value: "mpn" },
  { label: "brand", value: "brand" },
  { label: "condition", value: "condition" },
  { label: "custom_label_0", value: "custom_label_0" },
  { label: "color", value: "color" },
  { label: "size", value: "size" },
  { label: "gender", value: "gender" },
  { label: "age_group", value: "age_group" },
  { label: "item_group_id", value: "item_group_id" },
  { label: "shipping", value: "shipping" },
  { label: "mobile link", value: "mobile_link" },
  { label: "google_product_category", value: "google_product_category" },
];

/** The link is public, so repeated requests within this time share one answer. */
const CACHE_MS = 5 * 60 * 1000;
let cached = null; // { at, feed: Promise<{ csv, count }> }

function getStorefrontOrigin() {
  const raw = String(process.env.FRONTEND_URL || "").trim().replace(/^["']|["']$/g, "");
  if (!raw) throw new Error("FRONTEND_URL is not set, so product links can't be built");
  return new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).origin;
}

async function buildFeed() {
  const storefrontOrigin = getStorefrontOrigin();
  const [products, categories, shippingSettings] = await Promise.all([
    Products.find({ status: true, isdeleted: { $ne: true } })
      .select(
        "name producturl category mainCategory brand condition productType shipping_cost " +
          "variantNames variantValues thumbnail_image Gallery_Images Product_summary Product_description"
      )
      .sort({ createdAt: -1 })
      .lean(),
    ProductCategory.find({}).select("name slug subCategory googleCategoryFullPath").lean(),
    ShippingSettings.getSettings(),
  ]);

  const rows = buildMerchantFeedRows(products, {
    includeOutOfStock: true,
    categoryGooglePathMap: buildCategoryGooglePathMap(categories),
    shippingOptions: {
      methods: shippingSettings.methods.filter((method) => method.isActive),
      freeShippingThreshold: shippingSettings.freeShippingThreshold,
      freeShippingEnabled: shippingSettings.freeShippingEnabled,
    },
    storefrontOrigin,
  });
  // Google removes every listing that is missing from the file, so never serve an empty one
  if (rows.length === 0) throw new Error("No products to put in the Google product file");

  return { csv: new Parser({ fields: MERCHANT_FEED_FIELDS }).parse(rows), count: rows.length };
}

/** The Google Merchant product file, made from the current products, prices and stock. */
function getMerchantFeed({ fresh = false } = {}) {
  if (!fresh && cached && Date.now() - cached.at < CACHE_MS) return cached.feed;
  const entry = { at: Date.now(), feed: buildFeed() };
  cached = entry;
  // A failure must not be remembered
  entry.feed.catch(() => {
    if (cached === entry) cached = null;
  });
  return entry.feed;
}

module.exports = { getMerchantFeed, MERCHANT_FEED_FIELDS };
