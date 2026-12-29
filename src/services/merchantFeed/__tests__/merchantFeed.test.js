const test = require("node:test");
const assert = require("node:assert/strict");

process.env.FRONTEND_URL = "https://shop.example/";
const Products = require("../../../models/product");
const ProductCategory = require("../../../models/productCategories");
const ShippingSettings = require("../../../models/shippingSettings");
const { getMerchantFeed } = require("../merchantFeedService");
const { buildMerchantFeedRows } = require("../buildMerchantFeedRows");

const query = (rows) => {
  const q = { lean: async () => rows };
  q.select = () => q;
  q.sort = () => q;
  return q;
};

const variant = (over) => ({ name: "s-m-red", slug: "s-m-red", SKU: "1", Price: 20, salePrice: "20", Quantity: 1, variantImages: [], ...over });
const product = (over) => ({
  _id: "64b000000000000000000001",
  name: "Set",
  producturl: "set",
  category: "Women’s-Wear",
  brand: "Shop",
  condition: "Brand New",
  productType: { type: "variant" },
  variantNames: [
    { name: "size", options: [{ value: "S/M", slug: "s-m" }] },
    { name: "colour", options: [{ value: "Red", slug: "red" }, { value: "Blue", slug: "blue" }] },
  ],
  thumbnail_image: { url: "https://cdn.example/t.jpg" },
  Gallery_Images: [],
  Product_summary: "<p>Soft &amp; warm, only &pound;20 &#128525;</p>",
  variantValues: [variant(), variant({ name: "s-m-blue", slug: "s-m-blue", SKU: "2", Quantity: 0 })],
  ...over,
});
const options = { includeOutOfStock: true, storefrontOrigin: "https://shop.example" };

function mockData(t, products) {
  const calls = { products: 0 };
  t.mock.method(Products, "find", (filter) => {
    calls.products += 1;
    calls.filter = filter;
    return query(products());
  });
  t.mock.method(ProductCategory, "find", () => query([]));
  t.mock.method(ShippingSettings, "getSettings", async () => ({
    methods: [
      { name: "Standard", price: 3.99, order: 0, isActive: true },
      { name: "Old", price: 1, order: 1, isActive: false },
    ],
    freeShippingThreshold: 50,
    freeShippingEnabled: true,
  }));
  return calls;
}

test("rows: link, picture, size, stock and delivery of each variant", () => {
  const [red, blue] = buildMerchantFeedRows([product()], options);
  assert.equal(red.link, "https://shop.example/products/set/s-m-red");
  assert.equal(red.image_link, "https://cdn.example/t.jpg");
  assert.equal(red.title, "Set - Red - S/M");
  assert.equal(red.description, "Soft & warm, only £20 😍");
  assert.equal(red.price, "20.00 GBP");
  assert.equal(red.sale_price, null);
  assert.equal(red.gender, "female");
  assert.equal(red.item_group_id, "64b000000000000000000001");
  assert.equal(red.availability, "in_stock");
  assert.equal(blue.availability, "out_of_stock");
});

test("rows: a real sale, a barcode and a repeated SKU", () => {
  const other = product({ _id: "64b000000000000000000002", variantValues: [variant({ salePrice: "15", EIN: "5065 025022043" })] });
  const rows = buildMerchantFeedRows([product(), other], options);
  assert.equal(new Set(rows.map((r) => r.id)).size, 3);
  assert.equal(rows[2].price, "20.00 GBP");
  assert.equal(rows[2].sale_price, "15.00 GBP");
  assert.equal(rows[2].gtin, "5065025022043");
});

test("feed: follows stock, is shared for a few minutes, and never empty", async (t) => {
  let products = [product()];
  const calls = mockData(t, () => products);

  const first = await getMerchantFeed({ fresh: true });
  assert.equal(first.count, 2);
  assert.match(first.csv, /GB::Standard:3\.99 GBP/);
  assert.doesNotMatch(first.csv, /Old/);
  assert.deepEqual(calls.filter, { status: true, isdeleted: { $ne: true } });

  products = [product({ variantValues: [variant({ Quantity: 0 })] })];
  assert.equal(await getMerchantFeed(), first);
  assert.equal(calls.products, 1);

  const now = Date.now();
  t.mock.method(Date, "now", () => now + 6 * 60 * 1000);
  const later = await getMerchantFeed();
  assert.doesNotMatch(later.csv, /"in_stock"/);

  products = [];
  await assert.rejects(getMerchantFeed({ fresh: true }), /No products/);
  products = [product()];
  assert.equal((await getMerchantFeed()).count, 2);
});
