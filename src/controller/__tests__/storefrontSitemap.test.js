const test = require("node:test");
const assert = require("node:assert/strict");

const Store = require("../../models/store");
const Products = require("../../models/product");
const ProductCategory = require("../../models/productCategories");
const Blog = require("../../models/blog");
const { Blog: NewBlog } = require("../../models/newblog/newBlog");
const FooterPage = require("../../models/footerPage");
const resolveStoreByDomain = require("../../middleware/resolveStoreByDomain");
const controller = require("../storefrontSitemapController");

/** Mongoose-like chain that ends in lean(). */
const query = (rows) => {
  const q = { lean: async () => rows };
  for (const m of ["select", "populate", "sort", "limit"]) q[m] = () => q;
  return q;
};

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    send(b) { this.body = b; return this; },
  };
}

const oldDomainStore = {
  _id: "64b000000000000000000001",
  primaryDomain: "old.example",
  sitemapExcludePaths: ["/booking"],
};

async function run(t, stores, handler = controller.sitemapXml) {
  const product = {
    producturl: "velvet-set",
    productType: { type: "variant" },
    variantValues: [{ slug: "one-size-green" }],
  };
  const env = process.env.FRONTEND_URL;
  process.env.FRONTEND_URL = "https://new.example";
  t.after(() => {
    if (env === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = env;
  });
  t.mock.method(Store, "findOne", () => query(null));
  t.mock.method(Store, "find", () => query(stores));
  t.mock.method(Store, "countDocuments", async () => stores.length);
  let filter;
  t.mock.method(Products, "find", (f) => {
    filter = f;
    const unassigned = f.storeId && Array.isArray(f.storeId.$in) && f.storeId.$in.includes(null);
    return query(unassigned ? [product] : []);
  });
  for (const M of [ProductCategory, Blog, NewBlog, FooterPage]) t.mock.method(M, "find", () => query([]));

  const req = { headers: { "x-store-domain": "new.example", host: "api.new.example" } };
  const res = mockRes();
  let passed = false;
  await resolveStoreByDomain(req, res, () => { passed = true; });
  if (passed) await handler(req, res);
  return { res, filter, req };
}

test("single store on a new domain: sitemap works and lists products without a storeId", async (t) => {
  const { res, filter } = await run(t, [oldDomainStore]);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /<loc>https:\/\/new\.example\/products\/velvet-set\/<\/loc>/);
  assert.match(res.body, /products\/velvet-set\/one-size-green\/<\/loc>/);
  assert.equal(filter.status, true);
  assert.equal(filter.isdeleted, false);
});

test("several stores: an unknown domain is still refused", async (t) => {
  const { res } = await run(t, [oldDomainStore, { ...oldDomainStore, _id: "64b000000000000000000002" }]);
  assert.equal(res.statusCode, 404);
});

test("several stores: products without a storeId stay out", async (t) => {
  const { req } = await run(t, [oldDomainStore, { ...oldDomainStore, _id: "64b000000000000000000002" }]);
  req.store = oldDomainStore;
  const res = mockRes();
  await controller.sitemapXml(req, res);
  assert.equal(res.statusCode, 200);
  assert.doesNotMatch(res.body, /velvet-set/);
});
