const test = require('node:test');
const assert = require('node:assert/strict');
const {
    variantNameHasOption,
    optionKeysFromVariantNames,
    findImageGroupForVariant,
    variantUsesImageGroup,
} = require('../variantImageGroups');

const img = (name) => ({ url: `https://cdn.test/${name}.png`, path: `${name}.png` });
const groups = [
    { name: 'gold', varImg: [img('gold')] },
    { name: 'rose-gold', varImg: [img('rose-gold')] },
    { name: 'black', varImg: [img('black')] },
    { name: 'jet-black', varImg: [img('jet-black')] },
    { name: 'red', varImg: [img('red')] },
];
const variantNames = [
    { name: 'Condition', options: [{ value: 'Brand New', slug: 'brand-new' }] },
    { name: 'Storage', options: [{ value: '32GB', slug: '32gb' }, { value: '256GB', slug: '256gb' }] },
    {
        name: 'Colour',
        options: ['Gold', 'Rose Gold', 'Black', 'Jet Black', 'Space Grey', 'Grey', 'Sky Blue', 'Blue']
            .map((value) => ({ value, slug: value.toLowerCase().replace(/\s+/g, '-') })),
    },
];
const optionKeys = optionKeysFromVariantNames(variantNames);

test('variantNameHasOption matches whole parts only', () => {
    assert.equal(variantNameHasOption('brand-new-32gb-rose-gold', 'rose-gold'), true);
    assert.equal(variantNameHasOption('brand-new-32gb-rose-gold', 'gold'), true);
    assert.equal(variantNameHasOption('brand-new-32gb-rose-gold', 'old'), false);
    assert.equal(variantNameHasOption('Brand New-Rose Gold-32GB', 'rose_gold'), true);
});

test('optionKeysFromVariantNames reads slugs and values', () => {
    assert.ok(optionKeys.includes('rose-gold'));
    assert.ok(optionKeys.includes('space-grey'));
    assert.ok(optionKeys.includes('32gb'));
});

test('rose gold variants get rose gold images, gold gets gold (all storages)', () => {
    for (const size of ['32gb', '128gb', '256gb']) {
        assert.equal(findImageGroupForVariant(`brand-new-${size}-rose-gold`, groups, optionKeys).name, 'rose-gold');
        assert.equal(findImageGroupForVariant(`brand-new-${size}-gold`, groups, optionKeys).name, 'gold');
    }
});

test('jet black gets jet black images, black gets black', () => {
    assert.equal(findImageGroupForVariant('brand-new-32gb-jet-black', groups, optionKeys).name, 'jet-black');
    assert.equal(findImageGroupForVariant('brand-new-32gb-black', groups, optionKeys).name, 'black');
});

test('other overlapping colours: space grey / grey, sky blue / blue', () => {
    const g = [
        { name: 'grey', varImg: [img('grey')] },
        { name: 'space-grey', varImg: [img('space-grey')] },
        { name: 'blue', varImg: [img('blue')] },
        { name: 'sky-blue', varImg: [img('sky-blue')] },
    ];
    assert.equal(findImageGroupForVariant('brand-new-64gb-space-grey', g, optionKeys).name, 'space-grey');
    assert.equal(findImageGroupForVariant('brand-new-64gb-grey', g, optionKeys).name, 'grey');
    assert.equal(findImageGroupForVariant('Brand New-Sky Blue-64GB', g, optionKeys).name, 'sky-blue');
    assert.equal(findImageGroupForVariant('Brand New-Blue-64GB', g, optionKeys).name, 'blue');
});

test('gold images never go on rose gold, even before a rose gold set exists', () => {
    const goldOnly = [{ name: 'gold', varImg: [img('gold')] }];
    assert.equal(findImageGroupForVariant('brand-new-32gb-rose-gold', goldOnly, optionKeys), null);
    assert.equal(variantUsesImageGroup('brand-new-32gb-rose-gold', 'gold', goldOnly, optionKeys), false);
    assert.equal(variantUsesImageGroup('brand-new-32gb-gold', 'gold', goldOnly, optionKeys), true);
});

test('a colour whose own set is empty does not borrow a shorter one', () => {
    const noRose = groups.map((g) => (g.name === 'rose-gold' ? { ...g, varImg: [] } : g));
    assert.equal(findImageGroupForVariant('brand-new-32gb-rose-gold', noRose, optionKeys), null);
});

test('no matching group returns null', () => {
    assert.equal(findImageGroupForVariant('brand-new-32gb-silver', groups, optionKeys), null);
});

test('deleting a gold image only affects gold variants', () => {
    assert.equal(variantUsesImageGroup('brand-new-32gb-gold', 'gold', groups, optionKeys), true);
    assert.equal(variantUsesImageGroup('brand-new-32gb-rose-gold', 'gold', groups, optionKeys), false);
    assert.equal(variantUsesImageGroup('brand-new-32gb-rose-gold', 'rose-gold', groups, optionKeys), true);
});
