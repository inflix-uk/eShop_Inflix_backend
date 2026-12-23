const test = require('node:test');
const assert = require('node:assert/strict');
const { pricingFromOrder, isConfirmedByPayment } = require('../createOrder');

const cart = [
  { productId: 'p1', salePrice: 15, qty: 2 },
  { productId: 'trade-in', isTradeIn: true, salePrice: 100, qty: 1 },
];

test('rebuilds the coupon discount from a saved order, ignoring trade-ins', () => {
  const coupon = { code: 'SAVE5' };
  assert.deepEqual(pricingFromOrder({ cart, totalOrderValue: 25, coupon: [coupon] }), {
    productSubtotal: 30,
    discountAmount: 5,
    coupon,
  });
});

test('ignores a coupon left on the order when no discount was given', () => {
  assert.deepEqual(pricingFromOrder({ cart, totalOrderValue: 30, coupon: [{ code: 'OLD' }] }), {
    productSubtotal: 30,
    discountAmount: 0,
    coupon: null,
  });
});

test('a paid order counts as confirmed only for the payment that paid it', () => {
  const order = { status: 'Shipped', paymentDetails: { paymentIntentId: 'pi_1' } };
  assert.equal(isConfirmedByPayment(order, 'pi_1'), true);
  assert.equal(isConfirmedByPayment(order, 'pi_2'), false);
  assert.equal(isConfirmedByPayment({ ...order, status: 'Failed' }, 'pi_1'), false);
  assert.equal(isConfirmedByPayment(null, 'pi_1'), false);
});
