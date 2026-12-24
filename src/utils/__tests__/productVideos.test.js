const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const Product = require('../../models/product');
const updateProductService = require('../../services/productService/updateProduct');
const { parseProductVideos, shiftVideosAfterImageRemoval } = require('../productVideos');

const video = (over = {}) => ({ url: 'https://cdn.example.com/v.mp4', duration: 12, position: 1, ...over });

describe('parseProductVideos', () => {
    test('a form without the field changes nothing', () => {
        assert.deepEqual(parseProductVideos(undefined), {});
    });

    test('fills in defaults and drops unknown values', () => {
        const { videos } = parseProductVideos(JSON.stringify([video({ orientation: 'diagonal', position: -3, extra: 1 })]));
        assert.deepEqual(videos, [{
            filename: null, url: 'https://cdn.example.com/v.mp4', posterUrl: null, altText: '',
            position: 0, muted: true, orientation: 'original', duration: 12, width: null, height: null,
        }]);
    });

    test('30 seconds is allowed with encoder padding; longer is refused', () => {
        assert.equal(parseProductVideos([video({ duration: 30.04 })]).videos.length, 1);
        assert.match(parseProductVideos([video({ duration: 31 })]).error, /30 seconds/);
        assert.match(parseProductVideos([video({ duration: undefined })]).error, /length/);
    });

    test('refuses unusable input', () => {
        assert.ok(parseProductVideos('{oops').error);
        assert.ok(parseProductVideos([video({ url: 'javascript:alert(1)' })]).error);
        assert.ok(parseProductVideos(Array.from({ length: 6 }, () => video())).error);
    });
});

test('removing a picture keeps videos between the same pictures', () => {
    const at = (list) => list.map((v) => v.position);
    const videos = [video({ position: 0 }), video({ position: 2 }), video({ position: 3 })];
    assert.deepEqual(at(shiftVideosAfterImageRemoval(videos, 2)), [0, 2, 2]);
    assert.deepEqual(at(shiftVideosAfterImageRemoval(videos, 0)), [0, 1, 2]);
});

test('new pictures are saved where the form showed them', () => {
    const order = (o) => updateProductService.orderGalleryImages(['a', 'b'], ['new'], o);
    assert.deepEqual(order('["upload","stored","stored"]'), ['new', 'a', 'b']);
    assert.deepEqual(order(undefined), ['a', 'b', 'new']);
    assert.deepEqual(order('["upload","stored"]'), ['a', 'b', 'new']);
});

describe('saving a product with videos', () => {
    const original = Product.findById;
    let product;
    let saves;
    beforeEach(() => {
        saves = 0;
        product = new Product({ name: 'Cape', producturl: 'cape', Gallery_Videos: [video()] });
        product.save = async () => { saves += 1; return product; };
        Product.findById = async () => product;
    });
    afterEach(() => { Product.findById = original; });

    const save = (body) => updateProductService.updateProduct('id', {
        name: 'Cape', producturl: 'cape', productType: '{"type":"single"}', req: { body, files: [] },
    });

    test('stores the videos sent', async () => {
        const result = await save({ Gallery_Videos: JSON.stringify([video({ position: 2, muted: false, orientation: 'portrait' })]) });
        assert.equal(result.success, true);
        assert.equal(product.Gallery_Videos.length, 1);
        assert.equal(product.Gallery_Videos[0].position, 2);
        assert.equal(product.Gallery_Videos[0].muted, false);
        assert.equal(product.validateSync(), undefined);
    });

    test('keeps stored videos when the field is missing, clears them on an empty list', async () => {
        await save({});
        assert.equal(product.Gallery_Videos.length, 1);
        await save({ Gallery_Videos: '[]' });
        assert.equal(product.Gallery_Videos.length, 0);
    });

    test('refuses a long video without saving', async () => {
        const result = await save({ Gallery_Videos: JSON.stringify([video({ duration: 45 })]) });
        assert.equal(result.success, false);
        assert.equal(saves, 0);
    });
});
