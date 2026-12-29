const { optionKeysFromVariantNames, variantUsesImageGroup } = require("../../utils/variantImageGroups");

/*
 * Rows of the Google Merchant product file. The live feed (merchantFeedService.js) and the
 * "Export All" button both use this one. It started as a copy of buildMerchantFeedRows in the
 * admin panel's allProducts/utils.js, which is no longer what Google gets.
 */

/** Same as MAIN_CATEGORY_SUB_DELIMITER in the admin: product.mainCategory is `parent::sub`. */
const MAIN_CATEGORY_SUB_DELIMITER = "::";

function getProductUrl(origin, slug) {
  return `${origin}/products/${String(slug || "").replace(/^\/+|\/+$/g, "")}`;
}

/** Legacy hardcoded map (fallback when main category has no Google path). */
const LEGACY_CATEGORY_MAPPING = {
  "Mobile-Phones":
    "Electronics / Communications / Telephony / Mobile Phones / Unlocked Mobile Phones",
  "iPads-and-Tablets": "Electronics / Computers / Tablet Computers",
  "Laptops-and-Macbooks": "Electronics / Computers / Laptops",
  "Game-Consoles": "Electronics / Video Game Consoles",
  Accessories:
    "Electronics / Communications / Telephony / Mobile Phone Accessories",
};

/**
 * Google Merchant expects google_product_category as the taxonomy path with
 * " > " between segments (or a numeric taxonomy ID) — no leading slash.
 * Accepts DB paths using " > " and legacy " / " paths (with or without a leading "/").
 */
function formatGoogleCategoryPathForCsv(fullPath) {
  const raw = String(fullPath || "")
    .trim()
    .replace(/^\/+\s*/, "");
  if (!raw) return "";
  const separator = raw.includes(" > ") ? " > " : raw.includes(" / ") ? " / " : null;
  if (!separator) return raw;
  return raw
    .split(separator)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(" > ");
}

/**
 * @param {Array<{ name?: string, slug?: string, googleCategoryFullPath?: string }>} storeCategories
 */
function buildCategoryGooglePathMap(storeCategories) {
  const map = new Map();
  if (!Array.isArray(storeCategories)) return map;

  for (const cat of storeCategories) {
    const formatted = formatGoogleCategoryPathForCsv(cat.googleCategoryFullPath);
    if (!formatted) continue;
    const parentKey = cat.name ? String(cat.name).trim().toLowerCase() : "";
    if (parentKey) map.set(parentKey, formatted);
    if (cat.slug) map.set(String(cat.slug).trim().toLowerCase(), formatted);

    for (const sub of cat.subCategory || []) {
      const subKey = String(sub || "").trim().toLowerCase();
      if (!subKey) continue;
      map.set(subKey, formatted);
      if (parentKey) {
        map.set(`${parentKey}${MAIN_CATEGORY_SUB_DELIMITER}${subKey}`, formatted);
      }
    }
  }
  return map;
}

function legacyGooglePathFromProductCategories(productCategoryString) {
  const haystack = String(productCategoryString || "");
  for (const key of Object.keys(LEGACY_CATEGORY_MAPPING)) {
    if (haystack.includes(key)) {
      return LEGACY_CATEGORY_MAPPING[key];
    }
  }
  return "";
}

/**
 * Resolve google_product_category for CSV export.
 * Priority: product.mainCategory → store category's googleCategoryFullPath → legacy map on multi category string.
 */
function resolveGoogleProductCategoryForExport(product, categoryGooglePathMap) {
  const mainKey = String(product?.mainCategory || "")
    .trim()
    .toLowerCase();
  let path = "";
  if (mainKey && categoryGooglePathMap?.get?.(mainKey)) {
    path = categoryGooglePathMap.get(mainKey);
  } else {
    path = legacyGooglePathFromProductCategories(product?.category);
  }
  return formatGoogleCategoryPathForCsv(path);
}

/**
 * Storefront path for CSV export: /products/{producturl}/{variant.slug}, the same as the live site.
 * (The older {producturl}-{variant} form is a "not found" page.)
 */
function buildExportVariantProductSlug(product, variant) {
  const base = product?.producturl
    ? String(product.producturl).replace(/^\/+|\/+$/g, "")
    : "";

  if (product?.productType?.type === "single") {
    return base;
  }

  let variantSlug = "";
  if (variant?.slug) {
    variantSlug = String(variant.slug).replace(/^\/+|\/+$/g, "");
  } else if (variant?.name) {
    variantSlug = String(variant.name)
      .toLowerCase()
      .replace(/_/g, "-")
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .replace(/-+/g, "-");
  }

  if (!base) return variantSlug;
  if (!variantSlug) return base;
  return `${base}/${variantSlug}`;
}

function normalizeAttrKey(value) {
  return String(value || "")
    .toLowerCase()
    .trim()
    .replace(/[\s_-]+/g, "");
}

function findVariantAttributeValue(variant, matchers) {
  const attrs = Array.isArray(variant?.attributes) ? variant.attributes : [];
  const wanted = matchers.map(normalizeAttrKey);
  const hit = attrs.find((attr) => {
    const slug = normalizeAttrKey(attr?.attributeSlug);
    const name = normalizeAttrKey(attr?.attributeName);
    return wanted.includes(slug) || wanted.includes(name);
  });
  return hit?.value ? String(hit.value).trim() : "";
}

/**
 * Color for merchant feed: prefer variant attribute, then phone-style name parse.
 * Returns "" (not "N/A") when unknown — Google treats blank as optional.
 */
/**
 * The option of one of the product's attributes (e.g. colour) that a variant name has: whole option
 * names, longest first, so "brand-new-32gb-rose-gold" gives "Rose Gold", not "Gold".
 * undefined when the product has no such attribute; "" when it has one but nothing matches.
 */
function optionFromVariantName(variantName, variantNames, wanted) {
  const attrs = Array.isArray(variantNames) ? variantNames : [];
  const attr = attrs.find((a) => {
    const key = normalizeAttrKey(String(a?.attributeSlug || a?.name || "").replace(/^variant[\s_-]*/i, ""));
    return wanted.includes(key);
  });
  if (!attr?.options?.length) return undefined;
  const known = optionKeysFromVariantNames(attrs);
  const best = attr.options
    .map((opt) => ({ opt, slug: opt?.slug || opt?.value || opt?.option || opt?.name || "" }))
    .filter(({ slug }) => slug && variantUsesImageGroup(variantName, slug, [], known))
    .sort((a, b) => String(b.slug).length - String(a.slug).length)[0];
  return best ? String(best.opt.value || best.opt.option || best.opt.name || best.slug).trim() : "";
}

function getExportColor(variant, productType, variantNames) {
  if (!variant) return "";
  if (productType === "single" || variant.name === "single") {
    return findVariantAttributeValue(variant, ["color", "colour"]) || "";
  }

  const fromAttr = findVariantAttributeValue(variant, ["color", "colour"]);
  if (fromAttr) return fromAttr;

  const variantName = String(variant.name || "").trim();
  if (!variantName || variantName === "single") return "";

  // The product's colour options name the colour exactly ("Rose Gold", never "brand-new-rose-gold").
  const fromOptions = optionFromVariantName(variantName, variantNames, ["color", "colour"]);
  if (fromOptions !== undefined) return fromOptions;

  const nameParts = variantName.split("-").map((p) => p.trim()).filter(Boolean);
  const colorParts = nameParts.filter((part) => !/\d+(gb|tb)/i.test(part));
  const colorName = colorParts
    .join("-")
    .split(" (")[0]
    .trim()
    .replace(/\s+/g, "-");
  return colorName || "";
}

/** Capacity / storage for merchant feed. */
function getExportCapacity(variant, productType) {
  if (!variant) return "";
  if (productType === "single" || variant.name === "single") {
    return (
      findVariantAttributeValue(variant, [
        "capacity",
        "storage",
        "size",
        "memory",
      ]) || ""
    );
  }

  const fromAttr = findVariantAttributeValue(variant, [
    "capacity",
    "storage",
    "size",
    "memory",
  ]);
  if (fromAttr) return fromAttr;

  const variantName = String(variant.name || "").trim();
  const storagePart =
    variantName.split("-").find((part) => /\d+(gb|tb)/i.test(part.trim())) ||
    "";
  return storagePart.trim();
}

/** Clothing / shoe size for the feed, e.g. "S/M" or "One Size". Blank when the product has no size. */
function getExportSize(variant, productType, variantNames) {
  if (!variant) return "";
  const fromAttr = findVariantAttributeValue(variant, ["size"]);
  if (fromAttr) return fromAttr;
  if (productType === "single" || variant.name === "single") return "";
  return optionFromVariantName(variant.name, variantNames, ["size"]) || "";
}

/**
 * Google requires gender and age_group for clothing in the UK. They are read from the store
 * category ("Women's-Wear"), and left blank when it doesn't say.
 */
function getExportGenderAndAge(category) {
  const text = String(category || "").toLowerCase();
  if (/\b(kids?|child|children|girls?|boys?|baby|babies|toddlers?|infants?)/.test(text)) {
    return { gender: "", age_group: "" };
  }
  const women = /\b(women|woman|ladies)/.test(text);
  const men = /\b(men|man)\b/.test(text);
  if (!women && !men) return { gender: "", age_group: "" };
  return { gender: women && men ? "unisex" : women ? "female" : "male", age_group: "adult" };
}

/**
 * Tells Google which rows are the same product. Only when the variants differ by just colour
 * and size: Google doesn't group by condition or storage.
 */
function getExportItemGroupId(product, variants) {
  if (variants.length < 2) return "";
  const names = Array.isArray(product.variantNames) && product.variantNames.length > 0
    ? product.variantNames.map((a) => a?.attributeSlug || a?.name)
    : variants.flatMap((v) => (v?.attributes || []).map((a) => a?.attributeSlug || a?.attributeName));
  const keys = names.map((n) => normalizeAttrKey(String(n || "").replace(/^variant[\s_-]*/i, "")));
  const onlyColourAndSize =
    keys.length > 0 && keys.every((k) => ["color", "colour", "size"].includes(k));
  return onlyColourAndSize ? String(product._id || "") : "";
}

/** Product brand for feed — trimmed display name only (never invent a default). */
function getExportBrand(product) {
  return String(product?.brand || "").trim();
}

/**
 * Merchant feed description must be plain text — Product_summary is often
 * rich-text HTML from the admin editor (&lt;p&gt;, spans, entities, etc.).
 */
function stripHtmlForExport(value) {
  if (value == null) return "";
  let text = String(value);

  // Drop script/style blocks entirely
  text = text.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ");
  // Line breaks from block tags
  text = text.replace(/<\/(p|div|h[1-6]|li|tr|br)\s*>/gi, "\n");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  // Strip remaining tags
  text = text.replace(/<[^>]+>/g, " ");

  text = decodeHtmlEntities(text);

  return text
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

const NAMED_ENTITIES = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", mdash: "—", ndash: "–", hellip: "…",
  pound: "£", euro: "€", cent: "¢", copy: "©", reg: "®", trade: "™", deg: "°", times: "×",
  bull: "•", middot: "·", frac12: "½", frac14: "¼", frac34: "¾", laquo: "«", raquo: "»",
  eacute: "é", Eacute: "É", egrave: "è", ecirc: "ê", agrave: "à", aacute: "á", acirc: "â",
  ccedil: "ç", iuml: "ï", ntilde: "ñ", ouml: "ö", uuml: "ü", auml: "ä", oacute: "ó", iacute: "í",
};

/** Decode numeric entities and the named ones the admin editor writes; others stay as typed. */
function decodeHtmlEntities(text) {
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z][a-z0-9]*));/gi, (match, dec, hex, name) => {
    if (name) return NAMED_ENTITIES[name] ?? match;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
  });
}

function getExportDescription(product) {
  const summary = stripHtmlForExport(product?.Product_summary);
  if (summary) return summary;
  // Fallback if summary empty — still strip HTML from long description
  return stripHtmlForExport(product?.Product_description);
}

/**
 * GTIN from variant EIN — plain digits only. Google fetches the CSV directly
 * (not through Excel), so an Excel text-formula wrapper like ="5065025022043"
 * is sent literally and rejected as an invalid GTIN. Also strips spaces/dashes.
 */
function formatExportGtin(ein) {
  return String(ein ?? "").replace(/\D/g, "");
}

function getExportIdentifierExists(ein) {
  return formatExportGtin(ein) ? "yes" : "no";
}

/**
 * Merchant Center item id — must be identical on every export, or Google treats
 * each export as a brand-new set of products. Uses the saved SKU when present,
 * otherwise derives the id from the product's Mongo _id. (Variant subdocument
 * _ids are regenerated whenever a product is saved, so they can't be used.)
 */
function getExportItemId(product, variant, isSingle, repeatedSkus = new Set()) {
  const sku = String(variant?.SKU || "").trim();
  // Google keeps only one row per id, so a SKU used twice can't be the id
  if (sku && !repeatedSkus.has(sku)) return sku;

  const productId = String(product?._id || "");
  if (isSingle) return productId;

  const variantKey = String(variant?.variantId || variant?.slug || variant?.name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const id = `${productId}-${variantKey}`;
  // Merchant ids max out at 50 chars — fall back to a short deterministic hash
  return id.length <= 50 ? id : `${productId}-${stableHash(variantKey)}`;
}

/** FNV-1a 32-bit, base36 — same input always gives the same short key. */
function stableHash(value) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** SKUs used by more than one variant, in stock or not, so ids don't change with stock. */
function findRepeatedSkus(products) {
  const seen = new Set();
  const repeated = new Set();
  for (const product of products) {
    for (const variant of product?.variantValues || []) {
      const sku = String(variant?.SKU || "").trim();
      if (!sku) continue;
      if (seen.has(sku)) repeated.add(sku);
      seen.add(sku);
    }
  }
  return repeated;
}

/**
 * Merchant shipping attribute `country:region:service:price`, comma-separated.
 * A cost saved on the product wins; otherwise the store's delivery options, at the price the
 * checkout charges (above the free delivery threshold only the first option is free).
 * Blank when neither is known: Merchant Center then uses the account's own delivery settings.
 */
function formatExportShipping(shippingCost, shippingOptions = null, itemPrice = null) {
  const raw = String(shippingCost ?? "").trim();
  if (raw.includes(":")) return raw; // already in Merchant composite format
  if (raw) return `GB:::${/[a-z]{3}$/i.test(raw) ? raw : `${raw} GBP`}`;

  const threshold = Number(shippingOptions?.freeShippingThreshold);
  const isFree =
    Boolean(shippingOptions?.freeShippingEnabled) &&
    threshold > 0 &&
    itemPrice !== null &&
    itemPrice >= threshold;

  return [...(shippingOptions?.methods || [])]
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((method, index) => {
      const name = String(method.name || "").replace(/[:,]/g, " ").replace(/\s+/g, " ").trim();
      const price = Number(method.price);
      // Collecting from the shop is not delivery
      if (/collect|pick[\s-]?up/i.test(name)) return "";
      if (method.price == null || !Number.isFinite(price) || price < 0) return "";
      return `GB::${name}:${(isFree && index === 0 ? 0 : price).toFixed(2)} GBP`;
    })
    .filter(Boolean)
    .join(",");
}

/** What the variant costs. sale_price only when it is lower: Google rejects one that isn't. */
function getExportPrices(variant) {
  const toPrice = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const regular = toPrice(variant?.Price);
  const sale = toPrice(variant?.salePrice);
  // As on the shop, the sale price is what the customer pays whenever there is one
  const payable = sale ?? regular;
  if (payable === null) return null;
  const isReduced = regular !== null && sale !== null && sale < regular;
  return {
    payable,
    price: `${(isReduced ? regular : payable).toFixed(2)} GBP`,
    sale_price: isReduced ? `${sale.toFixed(2)} GBP` : null,
  };
}

function resolveImageUrl(img) {
  if (!img) return "";
  if (img.url) return img.url;
  if (img.path) {
    const base = String(process.env.BACKEND_URL || "").replace(
      /\/+$/,
      ""
    );
    const path = String(img.path).startsWith("/")
      ? img.path
      : `/${img.path}`;
    return `${base}${path}`;
  }
  return "";
}

/**
 * Google Merchant `additional_image_link`: up to 10 URLs, comma-separated with
 * NO spaces (e.g. url1,url2). Spaces after commas make Google / browsers treat
 * the cell as one invalid URL. Field max 2000 chars.
 * @see https://support.google.com/merchants/answer/6324370
 */
function formatAdditionalImageLinks(images, { excludeUrl = "" } = {}) {
  const exclude = String(excludeUrl || "").trim();
  const urls = [];
  for (const img of images || []) {
    const url = String(resolveImageUrl(img) || "").trim();
    if (!url || (exclude && url === exclude)) continue;
    urls.push(url);
    if (urls.length >= 10) break;
  }
  let joined = urls.join(",");
  // Keep under Merchant's 2000-char attribute limit
  while (joined.length > 2000 && urls.length > 1) {
    urls.pop();
    joined = urls.join(",");
  }
  return joined.length > 2000 ? "" : joined;
}

/**
 * Build Google Merchant CSV rows.
 * @param {object} options
 * @param {boolean} [options.includeAccessories=false]
 * @param {boolean} [options.includeOutOfStock=false] — when true, emit out_of_stock rows
 * @param {object|null} [options.categoryGooglePathMap]
 * @param {string} options.storefrontOrigin — e.g. https://shop.example, no trailing slash
 * @param {object|null} [options.shippingOptions] — data of GET shipping/methods/active
 */
function buildMerchantFeedRows(
  products,
  {
    includeAccessories = false,
    includeOutOfStock = false,
    categoryGooglePathMap = null,
    shippingOptions = null,
    storefrontOrigin = "",
  } = {}
) {
  if (!Array.isArray(products)) return [];
  const repeatedSkus = findRepeatedSkus(products);

  return products.flatMap((product) => {
    if (product?.isdeleted === true) return [];
    const category = String(product?.category || "");
    if (
      !includeAccessories &&
      (category.includes("Accessories") || category.includes("PAYG-SIM-Card"))
    ) {
      return [];
    }

    const variants = Array.isArray(product?.variantValues)
      ? product.variantValues
      : [];
    if (variants.length === 0) return [];

    const googleProductCategory = resolveGoogleProductCategoryForExport(
      product,
      categoryGooglePathMap
    );
    const condition =
      product.condition === "Brand New" ? "New" : product.condition || "";
    const brand = getExportBrand(product);
    const { gender, age_group } = getExportGenderAndAge(category);
    const productType = product.productType?.type || "single";
    const isRefurbished =
      String(product.condition || "").toLowerCase() === "refurbished";

    if (productType === "single") {
      const variant = variants[0];
      const quantity = Number(variant?.Quantity) || 0;
      if (!includeOutOfStock && quantity <= 0) return [];

      const prices = getExportPrices(variant);
      if (!prices) return [];

      const productNameSlug = product.producturl;
      const ein = variant?.EIN;

      return [
        {
          id: getExportItemId(product, variant, true, repeatedSkus),
          title: product.name || "",
          description: getExportDescription(product),
          availability: quantity > 0 ? "in_stock" : "out_of_stock",
          link: getProductUrl(storefrontOrigin, productNameSlug),
          image_link: resolveImageUrl(product.thumbnail_image),
          additional_image_link: formatAdditionalImageLinks(
            product.Gallery_Images,
            { excludeUrl: resolveImageUrl(product.thumbnail_image) }
          ),
          price: prices.price,
          sale_price: prices.sale_price,
          identifier_exists: getExportIdentifierExists(ein),
          gtin: formatExportGtin(ein),
          mpn: variant?.MPN || "",
          brand,
          condition: condition || "",
          custom_label_0: "",
          color: getExportColor(variant, productType, product.variantNames),
          size: getExportSize(variant, productType, product.variantNames),
          gender,
          age_group,
          item_group_id: "",
          shipping: formatExportShipping(product.shipping_cost, shippingOptions, prices.payable),
          mobile_link: getProductUrl(storefrontOrigin, productNameSlug),
          google_product_category: googleProductCategory,
        },
      ];
    }

    const itemGroupId = getExportItemGroupId(product, variants);
    return variants.flatMap((variant) => {
      const quantity = Number(variant?.Quantity) || 0;
      if (!includeOutOfStock && quantity <= 0) return [];
      const prices = getExportPrices(variant);
      if (!prices) return [];

      const variantName = variant.name || "";
      const fullProductNameSlug = buildExportVariantProductSlug(
        product,
        variant
      );
      const colorName = getExportColor(variant, productType, product.variantNames);
      const storage = getExportCapacity(variant, productType);
      const ein = variant?.EIN;
      const size = getExportSize(variant, productType, product.variantNames);
      // Google rejects a row with no picture, so fall back to the product's own pictures
      const hasOwnImages = Boolean(resolveImageUrl(variant.variantImages?.[0]));
      const images = hasOwnImages
        ? variant.variantImages
        : [product.thumbnail_image, ...(product.Gallery_Images || [])].filter((img) =>
            resolveImageUrl(img)
          );
      const firstImageLink = resolveImageUrl(images[0]);
      const titleParts = [product.name, colorName, storage || size].filter(Boolean);

      return [
        {
          id: getExportItemId(product, variant, false, repeatedSkus),
          title: titleParts.join(" - "),
          description: getExportDescription(product),
          availability: quantity > 0 ? "in_stock" : "out_of_stock",
          link: getProductUrl(storefrontOrigin, fullProductNameSlug),
          image_link: firstImageLink,
          additional_image_link: formatAdditionalImageLinks(
            images,
            { excludeUrl: firstImageLink }
          ),
          price: prices.price,
          sale_price: prices.sale_price,
          identifier_exists: getExportIdentifierExists(ein),
          gtin: formatExportGtin(ein),
          mpn: variant.MPN || "",
          brand,
          condition: condition || "",
          custom_label_0: isRefurbished
            ? variant.slug || variantName || ""
            : "",
          color: colorName,
          size,
          gender,
          age_group,
          item_group_id: itemGroupId,
          shipping: formatExportShipping(product.shipping_cost, shippingOptions, prices.payable),
          mobile_link: getProductUrl(storefrontOrigin, fullProductNameSlug),
          google_product_category: googleProductCategory,
        },
      ];
    });
  });
}

module.exports = { buildMerchantFeedRows, buildCategoryGooglePathMap };
