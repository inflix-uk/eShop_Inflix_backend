const { getCookieOptions } = require('../../config/auth.config');
const { signAuthToken } = require('./jwtAuth');
const { toSafeUser } = require('./safeUser');
const { SHOP, COOKIE_NAMES, getCallerApp } = require('./sessionApp');

function buildJwtPayload(user) {
  return {
    userId: String(user._id),
    role: user.role,
    roleId: user.roleId ? String(user.roleId._id || user.roleId) : null,
  };
}

function setAuthCookie(req, res, user) {
  const app = getCallerApp(req) || SHOP;
  const token = signAuthToken({ ...buildJwtPayload(user), app });
  res.cookie(COOKIE_NAMES[app], token, getCookieOptions());
}

function clearAuthCookie(req, res) {
  const app = getCallerApp(req) || SHOP;
  // With maxAge Express would store an empty cookie instead of deleting it.
  const { maxAge, ...options } = getCookieOptions();
  res.clearCookie(COOKIE_NAMES[app], options);
}

function sendLoginSuccess(req, res, user, message = 'Login successful') {
  setAuthCookie(req, res, user);
  return res.status(200).json({
    success: true,
    message,
    user: toSafeUser(user),
  });
}

module.exports = {
  buildJwtPayload,
  setAuthCookie,
  clearAuthCookie,
  sendLoginSuccess,
};
