const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const express = require('express');
const request = require('supertest');

const env = {
    STORAGE_PROVIDER: 'garage', DO_SPACES_BUCKET: 'b', DO_SPACES_KEY: 'k', DO_SPACES_SECRET: 's',
    DO_SPACES_ENDPOINT: 'http://127.0.0.1:1', DO_SPACES_REGION: 'garage',
};
const savedEnv = {};
const FILE = Buffer.from('0123456789');
let app;
let s3;
let originalSend;

before(() => {
    for (const key of Object.keys(env)) { savedEnv[key] = process.env[key]; process.env[key] = env[key]; }
    s3 = require('../s3').getS3Client();
    originalSend = s3.send;
    s3.send = async ({ input }) => {
        if (!input.Range) return { ContentType: 'video/mp4', ContentLength: 10, Body: Readable.from([FILE]) };
        const [, from, to] = input.Range.match(/^bytes=(\d*)-(\d*)$/);
        if (Number(from) >= 10) throw Object.assign(new Error('range'), { name: 'InvalidRange', $metadata: { httpStatusCode: 416 } });
        const end = to === '' ? 9 : Number(to);
        const body = FILE.subarray(Number(from), end + 1);
        return { ContentType: 'video/mp4', ContentLength: body.length, ContentRange: `bytes ${from}-${end}/10`, Body: Readable.from([body]) };
    };
    app = express();
    app.use('/uploads', require('../../middleware/garageMediaProxy').garageMediaProxy);
});

after(() => {
    s3.send = originalSend;
    for (const key of Object.keys(env)) {
        if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
    }
});

test('a byte range is answered with 206, as Safari needs to play video', async () => {
    const res = await request(app).get('/uploads/videos/a.mp4').set('Range', 'bytes=2-4');
    assert.equal(res.status, 206);
    assert.equal(res.headers['content-range'], 'bytes 2-4/10');
    assert.equal(res.headers['content-length'], '3');
});

test('without a range the whole file is sent and ranges are advertised', async () => {
    const res = await request(app).get('/uploads/videos/a.mp4');
    assert.equal(res.status, 200);
    assert.equal(res.headers['accept-ranges'], 'bytes');
    assert.equal(res.headers['content-length'], '10');
});

test('a range past the end is 416', async () => {
    const res = await request(app).get('/uploads/videos/a.mp4').set('Range', 'bytes=50-');
    assert.equal(res.status, 416);
});
