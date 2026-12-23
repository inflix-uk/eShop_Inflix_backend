/**
 * Stock checks and stock reduction for shop orders.
 *
 * Same rules as POST /check/stock/availability: a blank quantity counts as 0
 * and a variant that is switched off cannot be bought.
 */

const mongoose = require('mongoose');
const Product = require('../../models/product');

const MAX_REDUCE_ATTEMPTS = 20;

const isTradeIn = (item) => Boolean(item.isTradeIn || item.productId === 'trade-in');

const toQuantity = (value) => {
    const quantity = Number(value);
    return Number.isFinite(quantity) ? quantity : 0;
};

/** Match a cart line to its variant: by id, then SKU, EIN and name. */
function findVariantIndex(variants, item) {
    if (variants.length === 1) return 0;

    const variantId = item.variantId || item._id;
    const matchers = [
        variantId && ((v) => v._id && String(v._id) === String(variantId)),
        item.SKU && ((v) => v.SKU === item.SKU),
        item.EIN && ((v) => v.EIN === item.EIN),
        item.name && ((v) => v.name === item.name),
    ].filter(Boolean);

    for (const matches of matchers) {
        const index = variants.findIndex(matches);
        if (index !== -1) return index;
    }
    return -1;
}

/**
 * Where a cart line's stock is kept, or null when it has none to track
 * (unknown product or variant, or a product without variants or a quantity).
 */
function locateStock(product, item) {
    if (!product) return null;

    const variants = product.variantValues || [];
    if (variants.length === 0) {
        if (product.Quantity === undefined || product.Quantity === null) return null;
        return {
            key: String(product._id),
            path: '',
            record: product,
            label: product.name,
        };
    }

    const index = findVariantIndex(variants, item);
    if (index === -1) return null;
    const variant = variants[index];
    return {
        key: `${product._id}:${index}`,
        path: `variantValues.${index}.`,
        record: variant,
        label: variant.name && variants.length > 1 ? `${product.name} - ${variant.name}` : product.name,
    };
}

/** Drop colour codes such as "(#d70909)" from names shown to customers. */
const cleanLabel = (label) => String(label || 'This item').replace(/\s*\(#[a-f0-9]+\)/gi, '').trim();

/**
 * Cart lines that ask for more than is in stock.
 * @returns {Promise<Array<{ name: string, requested: number, available: number }>>}
 */
async function findStockShortages(cart) {
    const items = (cart || []).filter(
        (item) => !isTradeIn(item) && mongoose.Types.ObjectId.isValid(item.productId)
    );
    const products = await Product.find({ _id: { $in: items.map((item) => item.productId) } })
        .select('name variantValues Quantity')
        .lean();
    const productById = new Map(products.map((product) => [String(product._id), product]));

    // The same variant can be on several lines, so compare their sum
    const wanted = new Map();
    for (const item of items) {
        const stock = locateStock(productById.get(String(item.productId)), item);
        if (!stock) continue;
        const entry = wanted.get(stock.key) || { stock, requested: 0 };
        entry.requested += Number(item.qty) || 1;
        wanted.set(stock.key, entry);
    }

    return [...wanted.values()]
        .map(({ stock, requested }) => ({
            name: cleanLabel(stock.label),
            requested,
            available: stock.path && stock.record.status === false
                ? 0
                : Math.max(0, toQuantity(stock.record.Quantity)),
        }))
        .filter(({ requested, available }) => requested > available);
}

/** Customer-facing explanation for findStockShortages results. */
function describeShortages(shortages) {
    const parts = shortages.map(({ name, available }) =>
        available > 0 ? `only ${available} left of ${name}` : `${name} is out of stock`
    );
    return `Sorry, ${parts.join(' and ')}. Please update your cart. You have not been charged.`;
}

/**
 * Take one cart line out of stock.
 *
 * The write only applies if the quantity is still the one just read, and is
 * retried otherwise, so orders paid at the same moment are all counted. Only
 * this variant is written, leaving changes to other variants alone.
 */
async function reduceItemStock(item, qty) {
    for (let attempt = 0; attempt < MAX_REDUCE_ATTEMPTS; attempt += 1) {
        const product = await Product.findById(item.productId)
            .select('name variantValues Quantity')
            .lean();
        const stock = locateStock(product, item);
        if (!stock) return null;

        const { path, record } = stock;
        const previousQuantity = Math.max(0, toQuantity(record.Quantity));
        const newQuantity = Math.max(0, previousQuantity - qty);

        const filter = { _id: product._id, [`${path}Quantity`]: record.Quantity ?? null };
        if (path) filter[`${path}_id`] = record._id ?? null;
        const update = { [`${path}Quantity`]: newQuantity };
        // Sold out: stop selling it
        if (newQuantity === 0) update[`${path}status`] = false;

        // strict: false because products without variants keep a Quantity that
        // is not part of the schema
        const result = await Product.updateOne(filter, { $set: update }, { strict: false });
        if (result.matchedCount > 0) {
            return {
                productName: product.name,
                variantName: record.name,
                label: cleanLabel(stock.label),
                SKU: record.SKU,
                previousQuantity,
                reducedBy: qty,
                newQuantity,
                shortBy: Math.max(0, qty - previousQuantity),
            };
        }
    }
    throw new Error(`Stock for product ${item.productId} kept changing and could not be reduced`);
}

/**
 * Reduce stock for a paid order. Every line is attempted even if one fails.
 * @returns {Promise<{ results: Array, errors: Error[] }>}
 */
async function reduceStock(cart) {
    const results = [];
    const errors = [];

    for (const item of cart || []) {
        const qty = Number(item.qty);
        if (isTradeIn(item) || !item.productId || !(qty > 0)) continue;
        try {
            const result = await reduceItemStock(item, qty);
            if (result) results.push(result);
            else console.log(`⚠️ No stock to reduce for: ${item.productName || item.name || item.productId}`);
        } catch (error) {
            console.error(`❌ Error reducing stock for ${item.productName || item.productId}:`, error);
            errors.push(error);
        }
    }

    return { results, errors };
}

module.exports = { findStockShortages, describeShortages, reduceStock, locateStock };
