'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createServer } = require('../src/server');

let server;
let baseUrl;

test.before(async () => {
  server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

async function call(method, path, { body, apiKey, headers = {} } = {}) {
  const h = body !== undefined ? { 'Content-Type': 'application/json', ...headers } : { ...headers };
  if (apiKey) h.Authorization = 'Bearer ' + apiKey;
  const res = await fetch(baseUrl + path, {
    method,
    headers: h,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers };
}

test('health check and checkout page', async () => {
  assert.deepEqual((await call('GET', '/health')).data, { status: 'ok' });
  const page = await call('GET', '/');
  assert.equal(page.status, 200);
  assert.match(page.data, /Open-Card/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(page.headers.get('strict-transport-security'), /max-age=\d+/);
});

test('full payment flow over HTTP', async () => {
  const merchant = await call('POST', '/v1/merchants', { body: { name: 'HTTP Shop' } });
  assert.equal(merchant.status, 201);
  const { apiKey } = merchant.data;
  assert.match(apiKey, /^sk_test_[0-9a-f]{48}$/);

  const issued = await call('POST', '/v1/cards', { body: { holderName: 'John Doe', creditLimit: 50000, currency: 'KES' } });
  assert.equal(issued.status, 201);

  const token = await call('POST', '/v1/tokens', {
    body: { number: issued.data.number, expMonth: issued.data.expMonth, expYear: issued.data.expYear, cvc: issued.data.cvc },
  });
  assert.equal(token.status, 201);
  assert.equal(token.data.card.brand, 'opencard');

  const unauth = await call('POST', '/v1/payments', { body: { amount: 1000, currency: 'KES', token: token.data.id } });
  assert.equal(unauth.status, 401);

  const payment = await call('POST', '/v1/payments', {
    apiKey,
    body: { amount: 1000, currency: 'KES', token: token.data.id, capture: false },
    headers: { 'Idempotency-Key': 'abc' },
  });
  assert.equal(payment.status, 201);
  assert.equal(payment.data.status, 'authorized');

  const replay = await call('POST', '/v1/payments', {
    apiKey,
    body: { amount: 1000, currency: 'KES', token: token.data.id, capture: false },
    headers: { 'Idempotency-Key': 'abc' },
  });
  assert.equal(replay.data.id, payment.data.id);

  const captured = await call('POST', `/v1/payments/${payment.data.id}/capture`, { apiKey });
  assert.equal(captured.status, 200);
  assert.equal(captured.data.status, 'captured');

  const refunded = await call('POST', `/v1/payments/${payment.data.id}/refunds`, { apiKey, body: { amount: 400 } });
  assert.equal(refunded.data.status, 'partially_refunded');

  const fetched = await call('GET', `/v1/payments/${payment.data.id}`, { apiKey });
  assert.equal(fetched.data.amountRefunded, 400);

  const list = await call('GET', '/v1/payments', { apiKey });
  assert.equal(list.data.data.length, 1);

  const balance = await call('GET', '/v1/balance', { apiKey });
  assert.deepEqual(balance.data.balances, [{ currency: 'KES', captured: 1000, refunded: 400, net: 600 }]);

  const card = await call('GET', `/v1/cards/${issued.data.id}`);
  assert.equal(card.data.balance, 600);
  assert.equal(card.data.number, undefined);
  assert.equal(card.data.cvc, undefined);
});

test('declined payments return 402', async () => {
  const { apiKey } = (await call('POST', '/v1/merchants', { body: { name: 'Shop' } })).data;
  const res = await call('POST', '/v1/payments', {
    apiKey,
    body: { amount: 100, currency: 'USD', card: { number: '4000000000000002', expMonth: 12, expYear: 2099, cvc: '123' } },
  });
  assert.equal(res.status, 402);
  assert.equal(res.data.failureCode, 'card_declined');
});

test('error handling', async () => {
  assert.equal((await call('GET', '/nope')).status, 404);
  assert.equal((await call('DELETE', '/v1/merchants')).status, 405);
  const bad = await call('POST', '/v1/merchants', { body: '{not json' });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.error.code, 'invalid_json');
  const arr = await call('POST', '/v1/merchants', { body: '[]' });
  assert.equal(arr.status, 400);
  const wrongType = await call('POST', '/v1/merchants', { body: 'name=x', headers: { 'Content-Type': 'text/plain' } });
  assert.equal(wrongType.status, 415);
  const big = await call('POST', '/v1/merchants', { body: JSON.stringify({ name: 'x'.repeat(70 * 1024) }) });
  assert.equal(big.status, 413);
});

test('JSON content type matches the media type case-insensitively', async () => {
  for (const type of ['application/json', 'Application/JSON', 'application/json; charset=utf-8']) {
    const res = await call('POST', '/v1/merchants', { body: { name: 'Shop' }, headers: { 'Content-Type': type } });
    assert.equal(res.status, 201);
  }
  for (const type of ['application/jsonp', 'application/json-patch+json', 'text/application/json']) {
    const res = await call('POST', '/v1/merchants', { body: { name: 'Shop' }, headers: { 'Content-Type': type } });
    assert.equal(res.status, 415);
  }
});
