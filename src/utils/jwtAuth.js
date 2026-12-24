const jwt = require('jsonwebtoken');
const { getJwtSecret, JWT_EXPIRES_IN } = require('../../config/auth.config');
const { SHOP, ADMIN, COOKIE_NAMES, getCallerApp } = require('./sessionApp');

function signAuthToken(payload) {
  return jwt.sign(payload, getJwtSecret(), { expiresIn: JWT_EXPIRES_IN });
}

function verifyAuthToken(token) {
  return jwt.verify(token, getJwtSecret());
}

function extractBearerToken(req) {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

/**
 * Before the shop and admin panel had separate cookies, an admin sign-in was
 * stored in the shop's cookie. Such a token has no `app` and must not act as
 * the shop customer. Can be removed once those tokens have expired.
 */
function isLegacyAdminToken(token) {
  const payload = jwt.decode(token);
  return Boolean(
    payload && !payload.app && ['admin', 'superadmin'].includes(String(payload.role).toLowerCase())
  );
}

function getShopCookieToken(cookies) {
  const token = cookies[COOKIE_NAMES[SHOP]];
  return token && !isLegacyAdminToken(token) ? token : null;
}

function extractTokenFromRequest(req) {
  const cookies = req.cookies || {};
  const adminToken = cookies[COOKIE_NAMES[ADMIN]];
  const app = getCallerApp(req);

  let token;
  if (app === ADMIN) token = adminToken;
  else if (app === SHOP) token = getShopCookieToken(cookies);
  else token = getShopCookieToken(cookies) || adminToken;

  return token || extractBearerToken(req);
}

module.exports = {
  signAuthToken,
  verifyAuthToken,
  extractBearerToken,
  extractTokenFromRequest,
};
