/**
 * Repair variant images that were copied from the wrong colour image set.
 *
 * Saving a product used to match image sets by splitting the variant name on "-", so
 * "brand-new-32gb-rose-gold" got the "gold" photos (and "jet-black" the "black" ones, "space-grey"
 * the "grey" ones...). The save code is fixed; this script corrects products saved before the fix.
 *
 * For each variant it works out the right image set (src/utils/variantImageGroups.js) and changes
 * the variant's images only when they are a copy of a colour set:
 *   - a copy of the wrong set and the right set has images → replaced with the right set
 *   - a copy of the wrong set and no right set exists      → cleared (the site then shows the
 *     colour set or gallery instead of the wrong colour)
 * Variants with their own photos (not a copy of any set) are left alone and listed.
 *
 * Usage (run with the store's MONGO_URI, e.g. in the backend container):
 *   node src/scripts/fixVariantImagesOverlappingColours.js            # dry run: report only
 *   node src/scripts/fixVariantImagesOverlappingColours.js --apply    # write the changes
 *   add --product=<producturl> to limit to one product
 */

const mongoose = require('mongoose');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '../../.env') });

const Product = require('../models/product');
const {
    findImageGroupForVariant,
    optionKeysFromVariantNames,
    variantOptionKey,
} = require('../utils/variantImageGroups');

const APPLY = process.argv.includes('--apply');
const productArg = process.argv.find((a) => a.startsWith('--product='));
const ONLY_PRODUCT = productArg ? productArg.slice('--product='.length) : null;

const imageId = (img) => String(img?.url || img?.path || img?.key || '');
const sameImages = (a, b) => {
    const x = (a || []).map(imageId);
    const y = (b || []).map(imageId);
    return x.length === y.length && x.every((id, i) => id === y[i]);
};

/** Plan the change for one variant: { action: 'replace' | 'clear' | 'custom' | 'ok', ... } */
function planVariant(variant, groups, optionKeys) {
    const current = variant.variantImages || [];
    const right = findImageGroupForVariant(variant.name, groups, optionKeys);
    if (right && sameImages(current, right.varImg)) return { action: 'ok' };
    if (!right && current.length === 0) return { action: 'ok' };

    const copiedFrom = current.length > 0 ? groups.find((g) => g.varImg?.length && sameImages(current, g.varImg)) : null;
    if (current.length > 0 && !copiedFrom) return { action: 'custom' };

    if (right) {
        return { action: 'replace', from: copiedFrom ? copiedFrom.name : '(none)', to: right.name, images: right.varImg };
    }
    return { action: 'clear', from: copiedFrom.name };
}

async function main() {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI || process.env.DATABASE_URL || '';
    if (!/^mongodb(\+srv)?:\/\//.test(uri)) {
        console.error('Set MONGO_URI (mongodb:// or mongodb+srv://) first.');
        process.exit(1);
    }
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
    console.log(`Connected to ${mongoose.connection.name} — ${APPLY ? 'APPLYING changes' : 'DRY RUN (no changes)'}\n`);

    const query = { 'varImgGroup.0': { $exists: true }, 'variantValues.0': { $exists: true } };
    if (ONLY_PRODUCT) query.producturl = ONLY_PRODUCT;

    const stats = { products: 0, productsChanged: 0, replaced: 0, cleared: 0, custom: 0 };
    const cursor = Product.find(query).select('name producturl variantNames variantValues varImgGroup').lean().cursor();

    for await (const product of cursor) {
        stats.products += 1;
        const groups = (product.varImgGroup || []).map((g) => ({ ...g, name: variantOptionKey(g.name) }));
        const optionKeys = optionKeysFromVariantNames(product.variantNames);
        const updates = [];

        for (const variant of product.variantValues || []) {
            const plan = planVariant(variant, groups, optionKeys);
            if (plan.action === 'custom') {
                stats.custom += 1;
                continue;
            }
            if (plan.action === 'replace') {
                stats.replaced += 1;
                updates.push({ variant, images: plan.images });
                console.log(`  ${product.producturl} · ${variant.name}: ${plan.from} → ${plan.to}`);
            } else if (plan.action === 'clear') {
                stats.cleared += 1;
                updates.push({ variant, images: [] });
                console.log(`  ${product.producturl} · ${variant.name}: ${plan.from} photos removed (no own set)`);
            }
        }

        if (updates.length === 0) continue;
        stats.productsChanged += 1;
        if (APPLY) {
            await Product.bulkWrite(
                updates.map(({ variant, images }) => ({
                    updateOne: {
                        filter: { _id: product._id, 'variantValues._id': variant._id },
                        update: { $set: { 'variantValues.$.variantImages': images } },
                    },
                }))
            );
        }
    }

    console.log('\nProducts checked:      ', stats.products);
    console.log('Products to change:    ', stats.productsChanged);
    console.log('Variants given right set:', stats.replaced);
    console.log('Variants cleared:      ', stats.cleared);
    console.log('Variants with own photos (left alone):', stats.custom);
    if (!APPLY && stats.productsChanged > 0) console.log('\nRun again with --apply to write these changes.');
    await mongoose.disconnect();
}

if (require.main === module) {
    main().catch(async (err) => {
        console.error(err);
        await mongoose.disconnect().catch(() => {});
        process.exit(1);
    });
}

module.exports = { planVariant };
