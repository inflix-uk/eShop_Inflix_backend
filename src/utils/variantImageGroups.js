const { toSeoSlug } = require('./slugUtils');

/*
 * Variant names join option values with "-" ("brand-new-32gb-rose-gold"), and option values can
 * themselves contain "-" ("rose-gold", "jet-black", "space-grey"). Splitting the name on "-" and
 * matching each part gave "rose-gold" variants the "gold" images. These helpers match whole option
 * names instead, longest first, and also know the product's option names so a "gold" image set is
 * never applied to a "rose-gold" variant even before a "rose-gold" set exists.
 * Mirror: eShop_Inflix_adminpanle/src/utils/variantImageGroups.js
 */

/** Slug for a variant name, option or image-group name: "Variant Rose Gold" / "rose_gold" → "rose-gold". */
function variantOptionKey(text) {
    if (!text) return '';
    return toSeoSlug(String(text).trim().replace(/^variant\s+/i, '').replace(/_/g, '-'));
}

/** Whether a variant name contains an option as whole parts: "brand-new-32gb-rose-gold" has "rose-gold" and "gold", not "old". */
function variantNameHasOption(variantName, optionKey) {
    const name = variantOptionKey(variantName);
    const key = variantOptionKey(optionKey);
    if (!name || !key) return false;
    return `-${name}-`.includes(`-${key}-`);
}

/** Option names (slugs and values) from a product's variantNames, as keys. */
function optionKeysFromVariantNames(variantNames) {
    const keys = new Set();
    for (const attr of Array.isArray(variantNames) ? variantNames : []) {
        for (const opt of attr?.options || []) {
            const values = typeof opt === 'string' ? [opt] : [opt?.slug, opt?.value, opt?.name, opt?.option];
            for (const v of values) {
                const key = variantOptionKey(v);
                if (key) keys.add(key);
            }
        }
    }
    return [...keys];
}

function knownKeysFor(groups, optionKeys) {
    const keys = new Set((optionKeys || []).map(variantOptionKey).filter(Boolean));
    for (const group of groups || []) {
        const key = variantOptionKey(group?.name);
        if (key) keys.add(key);
    }
    return [...keys];
}

/**
 * Whether `groupName` is an option of this variant and no longer known option overlaps it
 * ("gold" is not an option of "brand-new-32gb-rose-gold" when "rose-gold" is an option or group).
 */
function variantUsesImageGroup(variantName, groupName, groups, optionKeys = []) {
    const key = variantOptionKey(groupName);
    if (!variantNameHasOption(variantName, key)) return false;
    const known = knownKeysFor(groups, optionKeys);
    return !known.some(
        (other) => other.length > key.length && variantNameHasOption(other, key) && variantNameHasOption(variantName, other)
    );
}

/**
 * The image group whose images a variant should show: the longest group name that is one of the
 * variant's options (see variantUsesImageGroup). Null when none, or the group has no images.
 */
function findImageGroupForVariant(variantName, groups, optionKeys = []) {
    let best = null;
    for (const group of groups || []) {
        const key = variantOptionKey(group?.name);
        if (!key || !group?.varImg?.length) continue;
        if (best && key.length <= variantOptionKey(best.name).length) continue;
        if (variantUsesImageGroup(variantName, key, groups, optionKeys)) best = group;
    }
    return best;
}

module.exports = {
    variantOptionKey,
    variantNameHasOption,
    optionKeysFromVariantNames,
    variantUsesImageGroup,
    findImageGroupForVariant,
};
