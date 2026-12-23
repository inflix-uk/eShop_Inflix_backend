const test = require('node:test');
const assert = require('node:assert/strict');
const { locateStock, describeShortages } = require('../stock');

const product = {
  _id: 'p1',
  name: 'Cape',
  variantValues: [
    { _id: 'v1', name: 'Black-S', SKU: 'S1', Quantity: 1 },
    { _id: 'v2', name: 'Black-M', SKU: 'S2', Quantity: 5 },
  ],
};

test('finds the variant by id before SKU, and by SKU when the id is unknown', () => {
  assert.equal(locateStock(product, { _id: 'v2', SKU: 'S1' }).record._id, 'v2');
  assert.equal(locateStock(product, { _id: 'gone', SKU: 'S2' }).record._id, 'v2');
  assert.equal(locateStock(product, { _id: 'gone' }), null);
});

test('a product without variants or a quantity has no stock to track', () => {
  assert.equal(locateStock({ _id: 'p2', name: 'Gift card', variantValues: [] }, {}), null);
  assert.equal(locateStock({ _id: 'p3', name: 'Mug', Quantity: 0 }, {}).path, '');
});

test('tells the customer what is left and that they were not charged', () => {
  assert.equal(
    describeShortages([
      { name: 'Cape - Black-S', requested: 1, available: 0 },
      { name: 'Scarf', requested: 3, available: 2 },
    ]),
    'Sorry, Cape - Black-S is out of stock and only 2 left of Scarf. Please update your cart. You have not been charged.'
  );
});
