/**
 * `order.totalOrderValue` holds the products total after discount, WITHOUT delivery
 * (see createOrder.js); the delivery price lives on `order.shippingMethod`.
 * Anything that tells a customer or the shop what was paid must add the two together.
 */

function roundMoney(n) {
  return Math.round(Number(n) * 100) / 100;
}

/** Delivery price saved on the order, or null when no delivery method was saved. */
function getDeliveryPrice(order) {
  const price = order?.shippingMethod?.price;
  if (price == null || !Number.isFinite(Number(price))) return null;
  return Number(price);
}

/** Products total after discount plus delivery. */
function addDelivery(productsTotal, order) {
  return roundMoney((Number(productsTotal) || 0) + (getDeliveryPrice(order) || 0));
}

function formatDeliveryPrice(price) {
  return Number(price) === 0 ? 'Free' : `£${Number(price).toFixed(2)}`;
}

module.exports = { getDeliveryPrice, addDelivery, formatDeliveryPrice };
