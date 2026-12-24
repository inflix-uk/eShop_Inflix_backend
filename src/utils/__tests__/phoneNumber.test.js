const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizePhoneNumber,
  buildSamePhoneRegex,
  buildPhoneSearchPattern,
} = require('../phoneNumber');

describe('normalizePhoneNumber', () => {
  test('reads numbers without a country code as UK numbers', () => {
    for (const typed of ['07911 123456', '447911123456', '+44 (0)7911 123456', '00447911123456']) {
      assert.equal(normalizePhoneNumber(typed), '+447911123456', typed);
    }
  });

  test('accepts international numbers', () => {
    assert.equal(normalizePhoneNumber('+92 300 1234567'), '+923001234567');
    assert.equal(normalizePhoneNumber('+1 201 555 0123'), '+12015550123');
    assert.equal(normalizePhoneNumber('+39 333 123 4567'), '+393331234567');
  });

  test('rejects invalid values', () => {
    for (const bad of ['', '   ', '0791112345', '+92 12', 'abc', null, undefined, { $ne: null }, 7911123456]) {
      assert.equal(normalizePhoneNumber(bad), null);
    }
  });
});

describe('buildSamePhoneRegex', () => {
  test('matches the older formats of a UK number', () => {
    const regex = buildSamePhoneRegex('+447911123456');
    for (const stored of ['+447911123456', '07911123456', '07911 123456', '447911123456', '+44 (0)7911 123456']) {
      assert.match(stored, regex);
    }
    assert.doesNotMatch('+617911123456', regex);
    assert.doesNotMatch('07911123457', regex);
  });

  test('does not confuse a foreign number with a UK one', () => {
    const regex = buildSamePhoneRegex('+923001234567');
    assert.match('+92 300 1234567', regex);
    assert.doesNotMatch('03001234567', regex);
  });
});

describe('buildPhoneSearchPattern', () => {
  test('finds a number however it is typed or stored', () => {
    for (const query of ['07911', '+447911', '+44 7911', '7911 123', '00447911']) {
      const regex = new RegExp(buildPhoneSearchPattern(query));
      assert.match('+447911123456', regex, query);
      assert.match('07911 123456', regex, query);
    }
  });

  test('ignores text that is not a phone number', () => {
    assert.equal(buildPhoneSearchPattern('Ali'), null);
    assert.equal(buildPhoneSearchPattern('07'), null);
    assert.equal(buildPhoneSearchPattern(''), null);
  });
});
