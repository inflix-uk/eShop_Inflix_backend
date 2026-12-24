const { parsePhoneNumberFromString } = require('libphonenumber-js/min');

/** Numbers typed without a country code are read as UK numbers. */
const DEFAULT_COUNTRY = 'GB';

const INVALID_PHONE_MESSAGE = 'Enter a valid phone number, including the country code.';

/**
 * Convert a phone number to international format, e.g. "07911 123456" -> "+447911123456".
 * Returns null when the value is not a valid number.
 */
function normalizePhoneNumber(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = parsePhoneNumberFromString(value.trim(), DEFAULT_COUNTRY);
  return parsed && parsed.isValid() ? parsed.number : null;
}

/**
 * Match every way the same number may already be stored. Accounts created before
 * numbers were normalised hold what the customer typed ("07911 123456", "447911123456").
 */
function buildSamePhoneRegex(internationalNumber) {
  const parsed = parsePhoneNumberFromString(internationalNumber);
  const national = parsed.nationalNumber.split('').join('\\D*');
  const withCode = `(?:\\+|00)?${parsed.countryCallingCode}\\D*0?`;
  const prefix = parsed.countryCallingCode === '44' ? `(?:${withCode}|0)` : withCode;
  return new RegExp(`^\\D*${prefix}\\D*${national}\\D*$`);
}

/**
 * Regex source for searching stored phone numbers, so that "07911", "+44 7911" and
 * "7911" all find the same customer. Returns null when the query is not phone-like.
 */
function buildPhoneSearchPattern(query) {
  const text = String(query || '').trim();
  if (!/^[+\d\s()-]+$/.test(text)) return null;
  const digits = text.replace(/\D/g, '').replace(/^(?:00)?44(?=\d)|^0+(?=\d)/, '').replace(/^0(?=\d)/, '');
  if (digits.length < 3) return null;
  return digits.split('').join('\\D*');
}

module.exports = {
  INVALID_PHONE_MESSAGE,
  normalizePhoneNumber,
  buildSamePhoneRegex,
  buildPhoneSearchPattern,
};
