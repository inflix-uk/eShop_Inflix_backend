const { test, describe, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const nodemailer = require('nodemailer');

// The controller loads this for its side effect, and it exits without a database URL.
const mongoPath = require.resolve('../../../connections/mongo');
require.cache[mongoPath] = { id: mongoPath, filename: mongoPath, loaded: true, exports: {} };

const Message = require('../../models/message');
const User = require('../../models/user');
const Order = require('../../models/order');
const SmtpSettings = require('../../models/smtpSettings');
const SiteTheme = require('../../models/siteTheme');
const Logo = require('../../models/logo');
const messageController = require('../messageController');

const CUSTOMER_ID = '65f000000000000000000001';
const ORDER_ID = '65f0000000000000000000aa';

describe('customer account message emails the admin', () => {
  let server;
  let sent;
  let smtp;
  let customer;
  let requester;
  let sendResult;
  const env = { ...process.env };

  beforeEach(async () => {
    sent = [];
    sendResult = async () => ({ messageId: '1' });
    requester = { id: CUSTOMER_ID, role: 'customer', email: 'jane@example.com' };
    customer = { firstname: 'Jane', lastname: 'Doe', email: 'jane@example.com', phoneNumber: '07700900000' };
    smtp = {
      host: 'smtp.test', port: 465, username: 'u', password: 'p',
      fromEmail: 'shop@example.com', orderNotifyEmail: 'orders@example.com',
    };
    process.env.VERCEL = '1'; // response waits for the email, so tests can assert on it
    process.env.ADMINPANEL_URL = 'https://admin.example.com/';
    delete process.env.ORDER_NOTIFY_EMAIL;

    mock.method(nodemailer, 'createTransport', () => ({
      sendMail: (m) => { sent.push(m); return sendResult(); },
    }));
    mock.method(SmtpSettings, 'getSettings', async () => smtp);
    mock.method(SiteTheme, 'getTheme', async () => null);
    mock.method(Logo, 'getLogo', async () => null);
    mock.method(Message.prototype, 'save', async function save() { return this; });
    mock.method(User, 'findById', async () => customer);
    mock.method(Order, 'findById', async () => ({
      orderNumber: 'P20260001', contactDetails: { userId: CUSTOMER_ID },
    }));

    const app = express();
    app.use((req, res, next) => { req.user = requester; next(); });
    app.post('/my/messages', messageController.sendMyMessage);
    app.post('/for/:senderId', messageController.sendMessage);
    await new Promise((done) => { server = app.listen(0, done); });
  });

  afterEach(async () => {
    mock.restoreAll();
    process.env = { ...env };
    await new Promise((done) => server.close(done));
  });

  const post = (path, fields) => {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.append(k, v);
    return fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', body });
  };

  test('goes to the new-order address with the message and order number', async () => {
    const res = await post('/my/messages', { message: 'Where is it?\n<b>hi</b>', orderId: ORDER_ID });
    assert.equal(res.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'orders@example.com');
    assert.equal(sent[0].subject, 'New customer message from Jane Doe (order P20260001)');
    assert.match(sent[0].html, /Where is it\?<br>&lt;b&gt;hi&lt;\/b&gt;/);
    assert.match(sent[0].html, /https:\/\/admin\.example\.com\/admin\/order-messages/);
  });

  test('falls back to the store From address when no alert address is set', async () => {
    smtp.orderNotifyEmail = '';
    await post('/my/messages', { message: 'Hello' });
    assert.equal(sent[0].to, 'shop@example.com');
    assert.match(sent[0].html, /General enquiry/);
  });

  test('still alerts for a customer who has only a mobile number', async () => {
    customer = { phoneNumber: '+447700900000' };
    await post('/my/messages', { message: 'Hello' });
    assert.equal(sent[0].subject, 'New customer message from +447700900000');
  });

  test('a mail failure does not fail the message', async () => {
    sendResult = async () => { throw new Error('smtp down'); };
    const res = await post('/my/messages', { message: 'Hello' });
    assert.equal(res.status, 200);
  });

  test('a slow mail server does not hold up the customer', async () => {
    delete process.env.VERCEL;
    sendResult = () => new Promise(() => {});
    const res = await post('/my/messages', { message: 'Hello' });
    assert.equal(res.status, 200);
  });

  test('no alert when an admin posts on behalf of a customer', async () => {
    requester = { id: '65f000000000000000000099', role: 'admin' };
    const res = await post(`/for/${CUSTOMER_ID}`, { message: 'Hello' });
    assert.equal(res.status, 200);
    assert.equal(sent.length, 0);
  });
});
