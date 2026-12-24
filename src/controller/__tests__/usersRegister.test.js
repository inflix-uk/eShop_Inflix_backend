const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const User = require('../../models/user');
const { REGISTRATION_REJECTED_MESSAGE } = require('../../utils/registrationResponses');
const { INVALID_PHONE_MESSAGE } = require('../../utils/phoneNumber');

function createMockRes() {
  const res = {
    statusCode: 200,
    body: undefined,
  };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
}

describe('registerUser security responses', () => {
  let originalFindOne;

  afterEach(() => {
    if (originalFindOne) {
      User.findOne = originalFindOne;
      originalFindOne = undefined;
    }
    delete require.cache[require.resolve('../users')];
  });

  test('duplicate email returns generic 400 without enumeration', async () => {
    originalFindOne = User.findOne;
    User.findOne = async (query) => {
      if (query.email) {
        return { _id: '507f1f77bcf86cd799439011', email: query.email };
      }
      return null;
    };

    const usersController = require('../users');
    const res = createMockRes();

    await usersController.registerUser(
      {
        body: {
          firstName: 'Test',
          lastName: 'User',
          email: 'exists@test.com',
          password: 'secret',
        },
      },
      res,
      () => {}
    );

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, {
      success: false,
      message: REGISTRATION_REJECTED_MESSAGE,
    });
  });

  test('duplicate phone returns the same generic 400 message', async () => {
    originalFindOne = User.findOne;
    User.findOne = async (query) => {
      if (query.email) return null;
      if (query.phoneNumber) {
        return { _id: '507f1f77bcf86cd799439012', phoneNumber: query.phoneNumber };
      }
      return null;
    };

    const usersController = require('../users');
    const res = createMockRes();

    await usersController.registerUser(
      {
        body: {
          firstName: 'Test',
          lastName: 'User',
          email: 'new@test.com',
          password: 'secret',
          phoneNumber: '07123456789',
        },
      },
      res,
      () => {}
    );

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.message, REGISTRATION_REJECTED_MESSAGE);
  });

  const register = async (phoneNumber, findOne) => {
    originalFindOne = User.findOne;
    User.findOne = findOne;
    const usersController = require('../users');
    const res = createMockRes();
    await usersController.registerUser(
      { body: { firstName: 'Test', lastName: 'User', email: 'new@test.com', password: 'secret', phoneNumber } },
      res,
      () => {}
    );
    return res;
  };

  test('invalid phone is refused with a message the customer can act on', async () => {
    const res = await register('+92 12', async () => {
      throw new Error('should not query the database');
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.message, INVALID_PHONE_MESSAGE);
  });

  test('phone already stored in an older format still counts as taken', async () => {
    const res = await register('+447911123456', async (query) =>
      query.phoneNumber && query.phoneNumber.test('07911 123456') ? { _id: '507f1f77bcf86cd799439012' } : null
    );
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.message, REGISTRATION_REJECTED_MESSAGE);
  });

  test('international phone is saved in international format', async () => {
    const originalSave = User.prototype.save;
    let saved;
    User.prototype.save = async function save() {
      saved = this;
      return this;
    };
    try {
      const res = await register('+92 300 1234567', async () => null);
      assert.equal(res.statusCode, 201);
      assert.equal(saved.phoneNumber, '+923001234567');
    } finally {
      User.prototype.save = originalSave;
    }
  });
});
