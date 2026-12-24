/**
 * The shop and the admin panel call this API on the same host, so the browser
 * keeps one cookie jar for both. Each app therefore has its own session cookie;
 * otherwise the latest sign-in would replace the other app's session and, for
 * example, a customer's message would be saved as the admin's.
 */
const { ADMIN_TOKEN_COOKIE_NAME, TOKEN_COOKIE_NAME } = require('../../config/auth.config');

const SHOP = 'shop';
const ADMIN = 'admin';

const COOKIE_NAMES = {
  [SHOP]: TOKEN_COOKIE_NAME,
  [ADMIN]: ADMIN_TOKEN_COOKIE_NAME,
};

function parseUrl(value) {
  try {
    return new URL(String(value || '').trim());
  } catch {
    return null;
  }
}

/** Page that sent the request. Plain link opens carry a Referer but no Origin. */
function getCallerUrl(req) {
  const headers = req.headers || {};
  return parseUrl(headers.origin) || parseUrl(headers.referer);
}

/** @returns {'shop'|'admin'|null} null when the request does not say where it came from */
function getCallerApp(req) {
  const caller = getCallerUrl(req);
  if (!caller) return null;

  const adminPanel = parseUrl(process.env.ADMINPANEL_URL);
  if (adminPanel && caller.origin === adminPanel.origin) return ADMIN;
  // Stores that list the panel under CORS_EXTRA_ORIGINS instead of ADMINPANEL_URL.
  if (caller.hostname.startsWith('admin.')) return ADMIN;

  return SHOP;
}

module.exports = {
  SHOP,
  ADMIN,
  COOKIE_NAMES,
  getCallerApp,
};
