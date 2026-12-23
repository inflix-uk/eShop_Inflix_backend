const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  generateCustomerEmailHTML,
  generateAdminEmailHTML,
} = require('../../services/orderService/createOrder');
const {
  buildOrderDataForStatusEmail,
} = require('../../../email/OrderUpdateEmailToCustomer/OrderUpdateEmailToCustomer');
const { ORDER_CONFIRMATION_DEFAULTS } = require('../../config/orderEmailTemplateDefaults');

const standard = { name: 'Standard Delivery', price: 3.99 };

const params = (over = {}) => ({
  orderNumber: 'P20260001',
  order: { createdAt: new Date(), status: 'Pending' },
  cart: [{ productName: 'The Milano Cape', name: 'black-one-size', qty: 1, salePrice: 15 }],
  totalOrderValue: 15,
  coupon: null,
  discountAmount: 0,
  discountedOrderValue: 15,
  shippingMethod: standard,
  totalItems: 1,
  shippingInformation: { firstName: 'Jane', lastName: 'Doe' },
  contactInformation: { email: 'jane@example.com' },
  branding: { primaryHex: '#5a2d2d', textDark: '#5a2d2d' },
  confirmationCopy: { subject: 'Order Confirmation', fields: ORDER_CONFIRMATION_DEFAULTS },
  ...over,
});

const customerText = async (over) =>
  (await generateCustomerEmailHTML(params(over))).html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const adminText = (over) =>
  generateAdminEmailHTML(params(over)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

describe('order emails include delivery', () => {
  test('customer confirmation lists delivery and adds it to the total', async () => {
    const text = await customerText();
    assert.match(text, /Subtotal £15\.00/);
    assert.match(text, /Delivery \(Standard Delivery\) £3\.99/);
    assert.match(text, /Total Price: £18\.99/);
  });

  test('coupon comes off the products, then delivery is added', async () => {
    const over = { coupon: { code: 'TEN', discount_type: 'percentage', discount: 10 }, discountAmount: 1.5, discountedOrderValue: 13.5 };
    assert.match(await customerText(over), /Total Price: £17\.49/);
    assert.match(adminText(over), /Order Total: £17\.49/);
  });

  test('free delivery says Free', async () => {
    const text = await customerText({ shippingMethod: { ...standard, price: 0 } });
    assert.match(text, /Delivery \(Standard Delivery\) Free/);
    assert.match(text, /Total Price: £15\.00/);
  });

  test('no delivery method: no delivery line', async () => {
    const text = await customerText({ shippingMethod: null });
    assert.doesNotMatch(text, /Delivery \(/);
    assert.match(text, /Total Price: £15\.00/);
  });

  test('new-order email to the shop shows delivery and the full total', () => {
    const text = adminText();
    assert.match(text, /Delivery \(Standard Delivery\): £3\.99/);
    assert.match(text, /Order Total: £18\.99/);
  });

  test('status update email total includes delivery', () => {
    const data = buildOrderDataForStatusEmail({ cart: [], totalOrderValue: 15, shippingMethod: standard });
    assert.equal(data.order.totalOrderValue, 18.99);
  });
});
