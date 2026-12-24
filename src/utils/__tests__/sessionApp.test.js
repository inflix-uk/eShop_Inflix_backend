const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { sendLoginSuccess, clearAuthCookie } = require('../authCookies');
const { signAuthToken, extractTokenFromRequest, verifyAuthToken } = require('../jwtAuth');

const SHOP_ORIGIN = 'https://shop.test';
const PANEL_ORIGIN = 'https://panel.test';
const admin = { _id: '507f1f77bcf86cd799439011', role: 'superadmin' };
const customer = { _id: '507f1f77bcf86cd799439012', role: 'user' };

/** One browser: both apps read and write the same cookie jar. */
function createBrowser() {
  const cookies = {};
  const res = {
    cookie: (name, value) => { cookies[name] = value; },
    clearCookie: (name) => { delete cookies[name]; },
    status: () => res,
    json: () => res,
  };
  const request = (headers) => ({ headers, cookies });
  return {
    cookies,
    login: (origin, user) => sendLoginSuccess(request({ origin }), res, user),
    logout: (origin) => clearAuthCookie(request({ origin }), res),
    userId: (headers) => {
      const token = extractTokenFromRequest(request(headers));
      return token ? verifyAuthToken(token).userId : null;
    },
  };
}

describe('shop and admin sessions in one browser', () => {
  const originalPanelUrl = process.env.ADMINPANEL_URL;
  beforeEach(() => { process.env.ADMINPANEL_URL = `${PANEL_ORIGIN}/`; });
  afterEach(() => {
    if (originalPanelUrl === undefined) delete process.env.ADMINPANEL_URL;
    else process.env.ADMINPANEL_URL = originalPanelUrl;
  });

  for (const order of ['customer first', 'admin first']) {
    test(`each app keeps its own user (${order})`, () => {
      const browser = createBrowser();
      const logins = [[SHOP_ORIGIN, customer], [PANEL_ORIGIN, admin]];
      if (order === 'admin first') logins.reverse();
      logins.forEach(([origin, user]) => browser.login(origin, user));

      assert.equal(browser.userId({ origin: SHOP_ORIGIN }), customer._id);
      assert.equal(browser.userId({ origin: PANEL_ORIGIN }), admin._id);
    });
  }

  test('signing out of one app keeps the other signed in', () => {
    const browser = createBrowser();
    browser.login(SHOP_ORIGIN, customer);
    browser.login(PANEL_ORIGIN, admin);
    browser.logout(PANEL_ORIGIN);

    assert.equal(browser.userId({ origin: PANEL_ORIGIN }), null);
    assert.equal(browser.userId({ origin: SHOP_ORIGIN }), customer._id);
  });

  test('an admin session is never used for the shop', () => {
    const browser = createBrowser();
    browser.login(PANEL_ORIGIN, admin);
    assert.equal(browser.userId({ origin: SHOP_ORIGIN }), null);
  });

  test('an admin.* host is the admin panel even when ADMINPANEL_URL is not set', () => {
    delete process.env.ADMINPANEL_URL;
    const browser = createBrowser();
    browser.login('https://admin.shop.test', admin);
    browser.login(SHOP_ORIGIN, customer);
    assert.equal(browser.userId({ origin: 'https://admin.shop.test' }), admin._id);
  });

  test('links opened from the panel are recognised by Referer', () => {
    const browser = createBrowser();
    browser.login(SHOP_ORIGIN, customer);
    browser.login(PANEL_ORIGIN, admin);
    assert.equal(browser.userId({ referer: `${PANEL_ORIGIN}/` }), admin._id);
  });

  test('an old shared cookie keeps customers signed in but not an admin', () => {
    const browser = createBrowser();
    browser.cookies.token = signAuthToken({ userId: customer._id, role: 'user' });
    assert.equal(browser.userId({ origin: SHOP_ORIGIN }), customer._id);

    browser.cookies.token = signAuthToken({ userId: admin._id, role: 'superadmin' });
    assert.equal(browser.userId({ origin: SHOP_ORIGIN }), null);
  });
});
